/**
 * DDL 解析与静态检查（无需数据库即可验证迁移文件的自洽性）
 * 这是 S0-4 在没有可用 PostgreSQL 时的替代验证手段；有库时 migrate.mjs 才是最终判据。
 */
export interface TableDef {
  name: string;
  body: string;
  columns: string[];
  primaryKey?: string;
  checks: Array<{ name: string; expression: string; values?: string[] }>;
  uniques: string[][];
  references: Array<{ column: string; table: string }>;
  timestamptz: string[];
  timestampWithoutTz: string[];
}

export interface IndexDef {
  name: string;
  table: string;
  columns: string[];
  unique: boolean;
  where?: string;
}

export function stripComments(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
}

export function parseTables(sql: string): TableDef[] {
  const clean = stripComments(sql);
  const tables: TableDef[] = [];
  const tableRe = /CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*?)\n\);/g;
  let m: RegExpExecArray | null;
  while ((m = tableRe.exec(clean)) !== null) {
    const name = m[1];
    const body = m[2];
    const columns: string[] = [];
    const checks: TableDef['checks'] = [];
    const uniques: string[][] = [];
    const references: TableDef['references'] = [];
    const timestamptz: string[] = [];
    const timestampWithoutTz: string[] = [];
    let primaryKey: string | undefined;

    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim().replace(/,$/, '');
      if (!line) continue;

      const pk = /^PRIMARY KEY \((.+)\)$/.exec(line);
      if (pk) {
        primaryKey = pk[1];
        continue;
      }
      const unique = /^CONSTRAINT \w+ UNIQUE \((.+)\)$/.exec(line);
      if (unique) {
        uniques.push(unique[1].split(',').map((s) => s.trim()));
        continue;
      }
      const check = /^CONSTRAINT (\w+) CHECK \(([\s\S]*)\)$/.exec(line);
      if (check) {
        const expression = check[2];
        const inMatch = /(\w+)\s+IN\s*\(([^)]*)\)/.exec(expression);
        checks.push({
          name: check[1],
          expression,
          ...(inMatch
            ? {
                values: inMatch[2]
                  .split(',')
                  .map((v) => v.trim().replace(/^'|'$/g, ''))
                  .filter(Boolean),
              }
            : {}),
        });
        continue;
      }

      const col = /^(\w+)\s+([A-Z]+(?:\([^)]*\))?)(.*)$/.exec(line);
      if (col) {
        const [, colName, colType, rest] = col;
        columns.push(colName);
        if (colType.startsWith('TIMESTAMPTZ')) timestamptz.push(colName);
        if (/^TIMESTAMP(?!TZ)/.test(colType)) timestampWithoutTz.push(colName);
        if (/PRIMARY KEY/.test(rest)) primaryKey = colName;
        const ref = /REFERENCES (\w+)/.exec(rest);
        if (ref) references.push({ column: colName, table: ref[1] });
        const inlineUnique = /UNIQUE/.test(rest);
        if (inlineUnique) uniques.push([colName]);
      }
    }

    tables.push({
      name,
      body,
      columns,
      ...(primaryKey ? { primaryKey } : {}),
      checks,
      uniques,
      references,
      timestamptz,
      timestampWithoutTz,
    });
  }
  return tables;
}

export function parseIndexes(sql: string): IndexDef[] {
  const clean = stripComments(sql);
  const out: IndexDef[] = [];
  const re = /CREATE (UNIQUE )?INDEX (\w+) ON (\w+) \(([^)]*)\)(?:\s+WHERE\s+([^;]+))?;/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    out.push({
      name: m[2],
      table: m[3],
      columns: m[4].split(',').map((s) => s.trim()),
      unique: Boolean(m[1]),
      ...(m[5] ? { where: m[5].trim() } : {}),
    });
  }
  return out;
}

export interface DdlIssue {
  severity: 'error' | 'warn';
  table?: string;
  message: string;
}

export function lintDdl(sql: string): DdlIssue[] {
  const issues: DdlIssue[] = [];
  const tables = parseTables(sql);
  const indexes = parseIndexes(sql);
  const names = new Set(tables.map((t) => t.name));

  for (const t of tables) {
    if (!t.primaryKey) {
      issues.push({ severity: 'error', table: t.name, message: '缺少主键' });
    }
    for (const ref of t.references) {
      if (!names.has(ref.table)) {
        issues.push({
          severity: 'error',
          table: t.name,
          message: `外键引用不存在的表 ${ref.table}`,
        });
      }
    }
    if (t.timestampWithoutTz.length > 0) {
      issues.push({
        severity: 'error',
        table: t.name,
        message: `时间列必须使用 TIMESTAMPTZ: ${t.timestampWithoutTz.join(',')}`,
      });
    }
    for (const chk of t.checks) {
      if (chk.values && chk.values.length === 0) {
        issues.push({ severity: 'error', table: t.name, message: `CHECK ${chk.name} 枚举为空` });
      }
    }
    const checkNames = t.checks.map((c) => c.name);
    if (new Set(checkNames).size !== checkNames.length) {
      issues.push({ severity: 'error', table: t.name, message: '同一表内 CHECK 约束重名' });
    }
  }

  const indexNames = new Set<string>();
  for (const idx of indexes) {
    if (indexNames.has(idx.name)) {
      issues.push({ severity: 'error', table: idx.table, message: `索引重名: ${idx.name}` });
    }
    indexNames.add(idx.name);
    if (!names.has(idx.table)) {
      issues.push({ severity: 'error', table: idx.table, message: `索引 ${idx.name} 指向不存在的表` });
    }
  }

  // 业务表必须带 tenant_id（平台表与从属表除外）
  const tenantExempt = new Set([
    'schema_migrations',
    'inbox_consumption',
    'resource_version',
    'workspace_member',
    'device_cursor',
    'input_arbitration',
    'task_attempt',
    'task_deadline',
    'interaction_decision',
  ]);
  for (const t of tables) {
    if (tenantExempt.has(t.name)) continue;
    if (!t.columns.includes('tenant_id')) {
      issues.push({ severity: 'error', table: t.name, message: '业务表缺少 tenant_id' });
    }
  }

  return issues;
}

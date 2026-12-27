import { RoamError } from '../../kernel/src/index.ts';
import { currentPg } from '../../kernel/src/index.ts';
import {
  clampLimit,
  decodeCursor,
  encodeCursor,
  type Document,
  type DocumentStore,
  type ListOptions,
  type ListResult,
  type PutInput,
} from './types.ts';

export interface PgLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

/**
 * PostgreSQL 文档存储。表结构见 db/migrations/0003_document_store.sql：
 * 主键 (tenant_id, collection, id)，version 做乐观并发，data 为 jsonb。
 */
export class PgDocumentStore implements DocumentStore {
  private readonly pool: PgLike;

  constructor(pool: PgLike) {
    this.pool = pool;
  }

  private rowToDoc(row: any): Document {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      collection: row.collection,
      version: Number(row.version),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      data: row.data,
    };
  }

  async get(tenantId: string, collection: string, id: string): Promise<Document | null> {
    const { rows } = await currentPg(this.pool).query(
      'SELECT * FROM roam_document WHERE tenant_id = $1 AND collection = $2 AND id = $3',
      [tenantId, collection, id],
    );
    return rows[0] ? this.rowToDoc(rows[0]) : null;
  }

  async put(input: PutInput): Promise<Document> {
    const { rows } = await currentPg(this.pool).query(
      `INSERT INTO roam_document (tenant_id, collection, id, data, version)
       VALUES ($1, $2, $3, $4::jsonb, 1)
       ON CONFLICT (tenant_id, collection, id) DO UPDATE
         SET data = EXCLUDED.data,
             version = roam_document.version + 1,
             updated_at = now()
         WHERE $5::bigint IS NULL OR roam_document.version = $5::bigint
       RETURNING *`,
      [input.tenantId, input.collection, input.id, JSON.stringify(input.data), input.expectedVersion ?? null],
    );
    if (!rows[0]) {
      const current = await this.get(input.tenantId, input.collection, input.id);
      throw new RoamError('VERSION_CONFLICT', '资源版本已变化', {
        expectedVersion: input.expectedVersion,
        currentVersion: current?.version ?? null,
      });
    }
    return this.rowToDoc(rows[0]);
  }

  async list(tenantId: string, collection: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = clampLimit(options.limit);
    const cursor = decodeCursor(options.cursor);
    const field = options.orderBy ?? 'updatedAt';
    const direction = options.direction ?? 'desc';
    const column = field === 'createdAt' ? 'created_at' : 'updated_at';
    const op = direction === 'desc' ? '<' : '>';
    const order = direction === 'desc' ? 'DESC' : 'ASC';

    const params: unknown[] = [tenantId, collection];
    let where = 'tenant_id = $1 AND collection = $2';
    if (cursor) {
      params.push(cursor.t, cursor.id);
      where += ` AND (${column} ${op} $3::timestamptz OR (${column} = $3::timestamptz AND id ${op} $4))`;
    }
    if (options.filter) {
      for (const [key, value] of Object.entries(options.filter)) {
        if (value === undefined) continue;
        params.push(JSON.stringify({ [key]: value }));
        where += ` AND data @> $${params.length}::jsonb`;
      }
    }
    params.push(limit + 1);
    const { rows } = await currentPg(this.pool).query(
      `SELECT * FROM roam_document WHERE ${where} ORDER BY ${column} ${order}, id ${order} LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).map((r) => this.rowToDoc(r));
    return {
      items: page,
      ...(hasMore && page.length > 0 ? { nextCursor: encodeCursor(page[page.length - 1]) } : {}),
    };
  }

  async delete(tenantId: string, collection: string, id: string): Promise<boolean> {
    const { rowCount } = await currentPg(this.pool).query(
      'DELETE FROM roam_document WHERE tenant_id = $1 AND collection = $2 AND id = $3',
      [tenantId, collection, id],
    );
    return (rowCount ?? 0) > 0;
  }

  async count(tenantId: string, collection: string, filter?: Record<string, unknown>): Promise<number> {
    const params: unknown[] = [tenantId, collection];
    let where = 'tenant_id = $1 AND collection = $2';
    if (filter && Object.keys(filter).length > 0) {
      params.push(JSON.stringify(filter));
      where += ` AND data @> $${params.length}::jsonb`;
    }
    const { rows } = await currentPg(this.pool).query(`SELECT count(*)::int AS n FROM roam_document WHERE ${where}`, params);
    return Number(rows[0]?.n ?? 0);
  }
}

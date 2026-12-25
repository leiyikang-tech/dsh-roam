/**
 * DSH 源码核验表校验（S0-5）
 *
 * 规则来自说明书 2.3「源码证据六要素」与 11.3 G2 门禁：
 *  - 一个 seam 只有六要素齐备且可验证，才允许标记 VERIFIED；
 *  - 任何 PENDING/BLOCKED 的 seam，其阻塞的契约不许进入实现（只能写端口 + Fake）；
 *  - commitSha 必须是 40 位十六进制；capturedAt 必须是 ISO 时间；reviewer 不能为空。
 */
export type SeamStatus = 'PENDING' | 'VERIFIED' | 'BLOCKED';

export interface Evidence {
  repoUrl: string;
  branch: string;
  commitSha: string;
  filePath: string;
  symbol: string;
  testFile: string;
  runCommand: string;
  result: string;
  capturedAt: string;
  reviewer: string;
  status: SeamStatus;
  notes?: string;
}

export interface Seam {
  id: string;
  name: string;
  blocksContracts: string[];
  blocksRequirements: string[];
  questions: string[];
  owner: string;
  evidence: Evidence;
}

export interface SeamFile {
  generatedFor: string;
  reference: string;
  seams: Seam[];
}

export interface SeamIssue {
  seamId: string;
  field: string;
  message: string;
}

const REQUIRED_FIELDS: Array<keyof Evidence> = [
  'repoUrl',
  'branch',
  'commitSha',
  'filePath',
  'symbol',
  'testFile',
  'runCommand',
  'result',
  'capturedAt',
  'reviewer',
];

export function validateSeams(file: SeamFile): SeamIssue[] {
  const issues: SeamIssue[] = [];
  const ids = new Set<string>();
  for (const seam of file.seams) {
    if (ids.has(seam.id)) issues.push({ seamId: seam.id, field: 'id', message: 'seam id 重复' });
    ids.add(seam.id);

    const e = seam.evidence;
    if (e.status === 'VERIFIED') {
      for (const field of REQUIRED_FIELDS) {
        const value = String(e[field] ?? '').trim();
        if (!value) {
          issues.push({ seamId: seam.id, field, message: `VERIFIED 但缺少 ${field}` });
        }
      }
      if (e.commitSha && !/^[0-9a-f]{40}$/.test(e.commitSha)) {
        issues.push({ seamId: seam.id, field: 'commitSha', message: 'commitSha 必须是 40 位小写十六进制' });
      }
      if (e.capturedAt && Number.isNaN(Date.parse(e.capturedAt))) {
        issues.push({ seamId: seam.id, field: 'capturedAt', message: 'capturedAt 不是可解析的 ISO 时间' });
      }
      if (e.repoUrl && !/^https?:\/\//.test(e.repoUrl) && !/^git@/.test(e.repoUrl)) {
        issues.push({ seamId: seam.id, field: 'repoUrl', message: 'repoUrl 必须是 URL 或 git@ 形式' });
      }
      if (e.filePath && !/[/\\]/.test(e.filePath)) {
        issues.push({ seamId: seam.id, field: 'filePath', message: 'filePath 应包含路径分隔符（文件路径而非模块名）' });
      }
      if (e.result && !/(pass|通过|ok|PASS|成功)/i.test(e.result)) {
        issues.push({ seamId: seam.id, field: 'result', message: 'result 需包含可判定的测试结论（pass/通过）' });
      }
    } else if (e.status !== 'PENDING' && e.status !== 'BLOCKED') {
      issues.push({ seamId: seam.id, field: 'status', message: `未知状态 ${String(e.status)}` });
    }
  }
  return issues;
}

export interface SeamReport {
  total: number;
  verified: number;
  pending: number;
  blocked: number;
  ready: boolean;
  issues: SeamIssue[];
  blockedContracts: string[];
}

export function summarize(file: SeamFile): SeamReport {
  const issues = validateSeams(file);
  const verified = file.seams.filter((s) => s.evidence.status === 'VERIFIED').length;
  const blocked = file.seams.filter((s) => s.evidence.status === 'BLOCKED').length;
  const pending = file.seams.length - verified - blocked;
  const blockedContracts = [
    ...new Set(file.seams.filter((s) => s.evidence.status !== 'VERIFIED').flatMap((s) => s.blocksContracts)),
  ].sort();
  return {
    total: file.seams.length,
    verified,
    pending,
    blocked,
    ready: verified === file.seams.length && issues.length === 0,
    issues,
    blockedContracts,
  };
}

export function toMarkdown(file: SeamFile): string {
  const report = summarize(file);
  const lines: string[] = [];
  lines.push('# DSH 源码核验表（G2 门禁）');
  lines.push('');
  lines.push(`> 由 \`tools/dsh-verify\` 生成。参考：${file.reference}`);
  lines.push('');
  lines.push(
    `**状态**：${report.verified}/${report.total} 已核验，${report.pending} 待核验，${report.blocked} 阻塞。` +
      (report.ready ? ' 允许进入实现阶段。' : ' **未通过 G2，相关契约只能写端口与 Fake。**'),
  );
  lines.push('');
  lines.push('| # | Seam | 状态 | 阻塞契约 | 责任人 | Commit | 符号 | 结论 |');
  lines.push('|---:|---|---|---|---|---|---|---|');
  file.seams.forEach((s, i) => {
    const e = s.evidence;
    lines.push(
      `| ${i + 1} | ${s.name} | ${e.status} | ${s.blocksContracts.join('、')} | ${s.owner} | ${
        e.commitSha ? e.commitSha.slice(0, 8) : '—'
      } | ${e.symbol || '—'} | ${e.result || '—'} |`,
    );
  });
  lines.push('');
  for (const seam of file.seams) {
    lines.push(`## ${seam.id} ${seam.name}`);
    lines.push('');
    lines.push(`- 责任人：${seam.owner}`);
    lines.push(`- 阻塞契约：${seam.blocksContracts.join('、')}`);
    lines.push(`- 阻塞需求：${seam.blocksRequirements.join('、')}`);
    lines.push('- 必须回答的问题：');
    for (const q of seam.questions) lines.push(`  - ${q}`);
    const e = seam.evidence;
    lines.push('- 证据：');
    lines.push(`  - 仓库：${e.repoUrl || '（待填）'}`);
    lines.push(`  - 分支：${e.branch || '（待填）'}`);
    lines.push(`  - Commit：${e.commitSha || '（待填）'}`);
    lines.push(`  - 文件：${e.filePath || '（待填）'}`);
    lines.push(`  - 符号：${e.symbol || '（待填）'}`);
    lines.push(`  - 测试文件：${e.testFile || '（待填）'}`);
    lines.push(`  - 运行命令：${e.runCommand || '（待填）'}`);
    lines.push(`  - 结论：${e.result || '（待填）'}`);
    lines.push(`  - 采集时间：${e.capturedAt || '（待填）'}`);
    lines.push(`  - 复核人：${e.reviewer || '（待填）'}`);
    lines.push('');
  }
  if (report.issues.length > 0) {
    lines.push('## 表单校验问题');
    lines.push('');
    for (const issue of report.issues) {
      lines.push(`- \`${issue.seamId}\` / ${issue.field}：${issue.message}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

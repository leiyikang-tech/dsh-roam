/**
 * DSH 源码核验表校验（S0-5 / G2 门禁）
 *
 * 规则来自说明书 2.3「源码证据六要素」与 11.3 G2 门禁：
 *  - 一个 seam 只有证据齐备且可复核，才允许标记 VERIFIED；
 *  - 任何未 VERIFIED 的 seam，其阻塞的契约不许进入实现（只能写端口 + Fake）；
 *  - 证据分两种来源：
 *      git  → commitSha 必须是 40 位十六进制；
 *      asar → 必须给出安装包 sha256（64 位十六进制）与版本，用于复核"读的是哪份安装包"。
 *  - 核验结论（verdict）与核验状态（status）是两件事：
 *      VERIFIED 表示"已查清"，verdict 表示"DSH 到底支不支持"。
 *      查清但结论是 PARTIAL/MISSING 的，也要如实记在 gaps 里，不许含糊过去。
 */
export type SeamStatus = 'PENDING' | 'VERIFIED' | 'BLOCKED';

/** DSH 对某 seam 的支持程度——与"是否已核验"分开，避免把"查清了不支持"写成"没查" */
export type SeamVerdict = 'SUPPORTED' | 'PARTIAL' | 'MISSING';

export interface Evidence {
  sourceKind?: 'git' | 'asar';
  repoUrl: string;
  branch: string;
  /** git 来源必填：40 位小写十六进制 */
  commitSha?: string;
  /** asar 来源必填：安装包 sha256，64 位小写十六进制 */
  asarSha256?: string;
  filePath: string;
  symbol: string;
  testFile: string;
  runCommand: string;
  result: string;
  capturedAt: string;
  reviewer: string;
  status: SeamStatus;
  verdict?: SeamVerdict;
  notes?: string;
}

export interface Seam {
  id: string;
  name: string;
  blocksContracts: string[];
  blocksRequirements: string[];
  questions: string[];
  /** 逐个回答 questions；核验过就必须回答，不能只填一句"已确认" */
  answers?: string[];
  owner: string;
  evidence: Evidence;
}

export interface SeamFile {
  generatedFor: string;
  reference: string;
  sourceKind?: 'git' | 'asar';
  asarPath?: string;
  asarVersion?: string;
  asarSha256?: string;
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
  'filePath',
  'symbol',
  'testFile',
  'runCommand',
  'result',
  'capturedAt',
  'reviewer',
];

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;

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

      const kind = e.sourceKind ?? file.sourceKind ?? 'git';
      if (kind === 'asar') {
        const digest = String(e.asarSha256 ?? file.asarSha256 ?? '').trim();
        if (!digest) {
          issues.push({ seamId: seam.id, field: 'asarSha256', message: 'asar 来源必须给出安装包 sha256' });
        } else if (!HEX64.test(digest)) {
          issues.push({ seamId: seam.id, field: 'asarSha256', message: 'asarSha256 必须是 64 位小写十六进制' });
        }
      } else if (!HEX40.test(String(e.commitSha ?? '').trim())) {
        issues.push({ seamId: seam.id, field: 'commitSha', message: 'commitSha 必须是 40 位小写十六进制' });
      }

      if (e.capturedAt && Number.isNaN(Date.parse(e.capturedAt))) {
        issues.push({ seamId: seam.id, field: 'capturedAt', message: 'capturedAt 不是可解析的 ISO 时间' });
      }
      if (e.repoUrl && !/^https?:\/\//.test(e.repoUrl) && !/^git@/.test(e.repoUrl) && !/^file:\/\//.test(e.repoUrl)) {
        issues.push({ seamId: seam.id, field: 'repoUrl', message: 'repoUrl 必须是 URL / git@ / file:// 形式' });
      }
      if (e.filePath && !/[/\\]/.test(e.filePath)) {
        issues.push({ seamId: seam.id, field: 'filePath', message: 'filePath 应包含路径分隔符（文件路径而非模块名）' });
      }
      if (e.result && !/(pass|通过|ok|PASS|成功)/i.test(e.result)) {
        issues.push({ seamId: seam.id, field: 'result', message: 'result 需包含可判定的测试结论（pass/通过）' });
      }
      if (!e.verdict) {
        issues.push({ seamId: seam.id, field: 'verdict', message: 'VERIFIED 但缺少 verdict（DSH 到底支不支持）' });
      } else if (!['SUPPORTED', 'PARTIAL', 'MISSING'].includes(e.verdict)) {
        issues.push({ seamId: seam.id, field: 'verdict', message: `未知 verdict ${String(e.verdict)}` });
      }
      // 核验过就必须逐条回答问题：问题数 = 答案数，且答案不能是空串
      const answers = seam.answers ?? [];
      if (answers.length !== seam.questions.length) {
        issues.push({
          seamId: seam.id,
          field: 'answers',
          message: `已核验但只回答了 ${answers.length}/${seam.questions.length} 个问题`,
        });
      } else if (answers.some((answer) => String(answer).trim().length < 20)) {
        issues.push({ seamId: seam.id, field: 'answers', message: '答案过短，不足以复核（至少 20 字）' });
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
  /** 未核验 seam 阻塞的契约：这些不许进入实现（只能写端口 + Fake） */
  blockedContracts: string[];
  /** 已核验但 DSH 只部分支持/不支持时，需要 Roam 自建的契约 */
  gaps: Array<{ seamId: string; verdict: SeamVerdict; contracts: string[] }>;
}

export function summarize(file: SeamFile): SeamReport {
  const issues = validateSeams(file);
  const verified = file.seams.filter((s) => s.evidence.status === 'VERIFIED').length;
  const blocked = file.seams.filter((s) => s.evidence.status === 'BLOCKED').length;
  const pending = file.seams.length - verified - blocked;
  const blockedContracts = [
    ...new Set(file.seams.filter((s) => s.evidence.status !== 'VERIFIED').flatMap((s) => s.blocksContracts)),
  ].sort();
  const gaps = file.seams
    .filter((s) => s.evidence.status === 'VERIFIED' && s.evidence.verdict && s.evidence.verdict !== 'SUPPORTED')
    .map((s) => ({ seamId: s.id, verdict: s.evidence.verdict as SeamVerdict, contracts: s.blocksContracts }));
  return {
    total: file.seams.length,
    verified,
    pending,
    blocked,
    ready: verified === file.seams.length && issues.length === 0,
    issues,
    blockedContracts,
    gaps,
  };
}

export function toMarkdown(file: SeamFile): string {
  const report = summarize(file);
  const lines: string[] = [];
  lines.push('# DSH 源码核验表（G2 门禁）');
  lines.push('');
  lines.push(`> 由 \`tools/dsh-verify\` 生成。参考：${file.reference}`);
  lines.push('');
  if (file.asarPath) {
    lines.push(`> 证据来源：\`${file.asarPath}\`（版本 ${file.asarVersion ?? '未知'}，sha256 \`${(file.asarSha256 ?? '').slice(0, 16)}…\`）`);
    lines.push('');
  }
  lines.push(
    `**状态**：${report.verified}/${report.total} 已核验，${report.pending} 待核验，${report.blocked} 阻塞。` +
      (report.ready ? ' G2 通过。' : ' **未通过 G2，相关契约只能写端口与 Fake。**'),
  );
  lines.push('');
  lines.push('| # | Seam | 状态 | DSH 支持度 | 阻塞契约 | Commit | 符号 | 结论 |');
  lines.push('|---:|---|---|---|---|---|---|---|');
  file.seams.forEach((s, i) => {
    const e = s.evidence;
    const commit = e.commitSha ? e.commitSha.slice(0, 8) : e.asarSha256 ? `asar ${e.asarSha256.slice(0, 8)}` : '—';
    lines.push(
      `| ${i + 1} | ${s.name} | ${e.status} | ${e.verdict ?? '—'} | ${s.blocksContracts.join('、')} | ${commit} | ${
        e.symbol || '—'
      } | ${e.result || '—'} |`,
    );
  });
  lines.push('');

  if (report.gaps.length > 0) {
    lines.push('## DSH 支持度缺口（已核验，但需要 Roam 自建）');
    lines.push('');
    lines.push('| Seam | DSH 支持度 | 需自建的契约 |');
    lines.push('|---|---|---|');
    for (const gap of report.gaps) {
      lines.push(`| ${gap.seamId} | ${gap.verdict} | ${gap.contracts.join('、')} |`);
    }
    lines.push('');
  }

  for (const seam of file.seams) {
    lines.push(`## ${seam.id} ${seam.name}`);
    lines.push('');
    lines.push(`- 责任人：${seam.owner}`);
    lines.push(`- 阻塞契约：${seam.blocksContracts.join('、')}`);
    lines.push(`- 阻塞需求：${seam.blocksRequirements.join('、')}`);
    lines.push('- 必须回答的问题：');
    seam.questions.forEach((q, i) => {
      const answer = seam.answers?.[i];
      lines.push(`  - ${q}`);
      if (answer) lines.push(`    - **答**：${answer}`);
    });
    const e = seam.evidence;
    lines.push('- 证据：');
    lines.push(`  - 来源：${e.sourceKind ?? file.sourceKind ?? 'git'}`);
    lines.push(`  - 仓库：${e.repoUrl || '（待填）'}`);
    lines.push(`  - 分支：${e.branch || '（待填）'}`);
    if (e.commitSha) lines.push(`  - Commit：${e.commitSha}`);
    if (e.asarSha256) lines.push(`  - 安装包 sha256：${e.asarSha256}`);
    lines.push(`  - 文件：${e.filePath || '（待填）'}`);
    lines.push(`  - 符号：${e.symbol || '（待填）'}`);
    lines.push(`  - 证据文件：${e.testFile || '（待填）'}`);
    lines.push(`  - 运行命令：${e.runCommand || '（待填）'}`);
    lines.push(`  - 结论：${e.result || '（待填）'}`);
    lines.push(`  - DSH 支持度：${e.verdict ?? '（待填）'}`);
    lines.push(`  - 采集时间：${e.capturedAt || '（待填）'}`);
    lines.push(`  - 复核人：${e.reviewer || '（待填）'}`);
    if (e.notes) lines.push(`  - 备注：${e.notes}`);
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

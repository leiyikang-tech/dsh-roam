/**
 * 生成 G2 证据文档：把 .g2/ 里从安装包切出的原文片段，整理成 docs/g2/*.md。
 *
 * 这些文件是"证据"，不是"结论"——结论写在 tools/dsh-verify/src/seams.json 里，
 * 每条结论都要能指回这里的原文行。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

mkdirSync('docs/g2', { recursive: true });

const linesOf = (file) => readFileSync(`.g2/${file}`, 'utf8').split(/\r?\n/);
const pick = (file, from, to) => linesOf(file).slice(from - 1, to).join('\n');
const fence = (text) => `\n\`\`\`\n${text}\n\`\`\`\n`;

const header = (title, provenance) => [
  `# ${title}`,
  '',
  `> 证据来源：${provenance}`,
  '> 采集方式：`node tools/g2-extract.mjs <锚点>`（只读安装包，不修改任何文件）',
  '> 说明：以下为安装包内官方文档/类型声明的**原文摘录**，未经改写。',
  '',
].join('\n');

writeFileSync(
  'docs/g2/01-session-store.md',
  header(
    'Seam 1 证据：Session 存储与 Host API',
    'DSH 安装包 app.asar → `packages/core/session/src/index.ts`、`packages/api/session-controller/src/index.ts` 的生成文档段',
  ) +
    fence(pick('session-store.txt', 176, 255)) +
    fence(pick('session-store.txt', 404, 470)),
  'utf8',
);

writeFileSync(
  'docs/g2/02-session-events.md',
  header(
    'Seam 1/2 证据：SessionEvent 与 Session 公共 API',
    'DSH 安装包 app.asar → `packages/core/session` 子系统文档（subsystems/session.md）',
  ) +
    fence(pick('session-doc.txt', 17, 45)) +
    fence(pick('session-doc.txt', 237, 300)),
  'utf8',
);

writeFileSync(
  'docs/g2/03-tools-policy.md',
  header(
    'Seam 3 证据：工具执行策略与 Approval',
    'DSH 安装包 app.asar → `packages/core/tools/src/index.ts` 子系统文档（subsystems/tools.md）',
  ) + fence(pick('tools-doc.txt', 246, 272)),
  'utf8',
);

const approvalRow =
  '| `ctx.approval` | `seam` | [`user-approval`](../packages/interaction/user-approval) | - | ' +
  '[`tools`](../packages/core/tools), [`tool-bash`](../packages/shell/tool-bash), [`acp`](../packages/acp/acp) | - | ' +
  'One-shot permission decisions dispatched over the `approval/request` waterfall; answerers are listeners ' +
  '(the ACP bridge for its own agents), absence fails closed to `unavailable`. |';

writeFileSync(
  'docs/g2/04-approval-sandbox-pty.md',
  header(
    'Seam 3/5 证据：Approval、Sandbox、PTY、FS 的 seam 目录',
    'DSH 安装包 app.asar → 子系统 seam 目录（`ctx.sandbox` / `ctx.terminals` / `ctx.approval` / `ctx.fs`）',
  ) +
    fence(pick('sandbox-seam.txt', 40, 140)) +
    '\n补充（同一目录表里的 approval 行原文）：\n' +
    fence(approvalRow),
  'utf8',
);

console.log('docs/g2 已生成 4 份证据');

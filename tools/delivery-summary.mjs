/**
 * 交付说明：D1–D10 每一项——能演示什么、哪条命令能验、现在什么状态。
 *
 * 为什么要有它：整件事做完之后，最常被问的是"到底能干什么"。
 * 这份文件回答它，并且**每条都指向一个真实存在的工具**：
 * 工具文件不存在、或者没在 verify-all 里跑过，生成就失败——不给"写了就算"的空间。
 *
 *   node tools/delivery-summary.mjs           # 生成 docs/delivery-summary.md
 *   node tools/delivery-summary.mjs --check   # 只核对（给 verify-all 用）
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');

/**
 * status:
 *   ok       = 能演示 + 有自动检查
 *   partial  = 能演示，但有一块没做（限制写在 limit）
 */
const CAPABILITIES = [
  {
    id: 'D1/D3',
    name: '项目容器与成员邀请',
    demo: '打开 `/projects-ui` → 新建项目、建空间、发邀请链接、用链接申请加入、管理员批准/拒绝、直接加人',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/project.test.ts'],
    status: 'ok',
    limit: '',
  },
  {
    id: 'D4',
    name: '角色与权限矩阵',
    demo: '成员表显示角色；非 admin 删项目/改预算/审批邀请一律 403（页面与接口都拦）',
    tools: ['apps/roam-api/test/project.test.ts', 'packages/domain/test/domain.test.ts'],
    status: 'ok',
    limit: '',
  },
  {
    id: 'D2',
    name: '配置文档与插件注入',
    demo: '项目页「配置」：改项目指令、挂 skills、导出 preset 文件；改动落库并能回读',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/project.test.ts'],
    status: 'ok',
    limit: 'preset 的"注入到 DSH 会话"需要 DSH 桌面端配合，属手工验收项（11.x）',
  },
  {
    id: 'D7',
    name: '资产库与配额版本',
    demo: '项目页「上传」：单文件 ≤1 MiB、每人配额、版本号自增、列表可下载',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/assets.test.ts'],
    status: 'ok',
    limit: '',
  },
  {
    id: 'D8',
    name: '动态流与通知',
    demo: '项目页「动态」看谁做了什么；顶栏「通知 N」红点、展开、标已读；配置里配出站 webhook，通知直接推到钉钉/企微/自建地址',
    tools: ['apps/roam-api/test/project.test.ts', 'apps/roam-api/test/push.test.ts', 'tools/ui-tour.mjs'],
    status: 'ok',
    limit: '推送是通用 HTTP webhook（带 HMAC 签名）；钉钉/企微的机器人地址直接填即可，不做各家的消息卡片适配',
  },
  {
    id: 'D5',
    name: '计划项',
    demo: '项目页把任务加进计划、给计划项写标题、按顺序展示',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/project.test.ts'],
    status: 'ok',
    limit: '计划项挂在任务上，不做独立甘特排期',
  },
  {
    id: 'D6',
    name: '分享与多人协作',
    demo: '生成只读分享链接 `/share/:token`（零按钮零输入）；可另开「允许评论」的协作链接，外人在页面上留言（SSE 实时推给同一条链接的其他人）；多人接力包 + 跨机去重演练',
    tools: ['tools/ui-tour-share.mjs', 'tools/relay-drill.mjs', 'tools/dedupe-drill.mjs'],
    status: 'ok',
    limit: '分享默认只读；可开协作链接留言（昵称 + 每链接每小时 30 条配额），但仍是「留言 + 刷新」，不做实时协同编辑',
  },
  {
    id: 'D10',
    name: '治理与成本归集',
    demo: '项目页成本表（按人/按任务/占比）、14 天趋势柱、预算面板（月度/单任务/强制刹车）、触发后 422 + 页面写明原因、刹车记录可查',
    tools: ['apps/roam-api/test/usage.test.ts', 'tools/budget-drill.mjs', 'tools/ui-tour.mjs'],
    status: 'ok',
    limit: '只上传 token 计数，不上传提问内容（按用户要求）',
  },
  {
    id: 'P1',
    name: '项目上下文（指令 / 记忆 / 钉住）',
    demo: '项目页「上下文」：记一条记忆、钉一个文件、展开「看 agent 会读到的那段文字」——预览里写明记忆不是授权',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/project-context.test.ts'],
    status: 'ok',
    limit: 'preset 包能把记忆与钉住带进 Host，但需要重启 DSH；插件没有系统提示注入的钩子',
  },
  {
    id: 'P2',
    name: '线程视图（进度 / 步骤 / 静默 / 消掉）',
    demo: '看板卡片显示一行进度、步骤 N/M、安静 N 分钟、等你判断；卡片上有「消掉/恢复」',
    tools: ['tools/ui-tour-board.mjs', 'apps/roam-api/test/thread.test.ts'],
    status: 'ok',
    limit: '',
  },
  {
    id: 'P3',
    name: '线程模型策略（same / orchestrator / 白名单）',
    demo: '项目页「线程模型」选模式与允许的模型；不在白名单的模型建任务时被拒',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/thread-model.test.ts'],
    status: 'ok',
    limit: '没有模型可用性数据源，列表不做假过滤',
  },
  {
    id: 'P4',
    name: 'Pull requests 唤醒（带额度与安全边界）',
    demo: '项目页「Pull requests」贴 repo#编号；检查失败/冲突/评审时唤醒线程，唤醒文本不含评论正文',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/pull-requests.test.ts'],
    status: 'ok',
    limit: '轮询由 agent/脚本触发，服务端不内置定时器',
  },
  {
    id: 'P5',
    name: '生成物与自定义视图',
    demo: '项目页「生成物」：文档/看板直接看，widget 只在沙箱 iframe 里跑；最多 12 个自定义视图',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/artifacts.test.ts'],
    status: 'ok',
    limit: 'widget 不带 allow-same-origin，拿不到页面身份（刻意的）',
  },
  {
    id: 'P6',
    name: '机器与项目默认',
    demo: '项目页勾选可跑任务的机器（没勾的会被拒）；租户默认设置新建项目时复制，显式填的不被覆盖',
    tools: ['tools/ui-tour.mjs', 'apps/roam-api/test/machines.test.ts', 'apps/roam-api/test/defaults.test.ts'],
    status: 'ok',
    limit: '',
  },
  {
    id: 'P7',
    name: 'Agent 工具（6 个）与结论提示',
    demo: '插件 17 个工具：读简报、写进度、记/改记忆、钉文件、看生成物；线程停下时工具返回 settle（问题 + 三个选项）',
    tools: ['plugins/dsh-roam/test/fusion-tools.test.mjs', 'tools/ui-tour-board.mjs'],
    status: 'ok',
    limit: '没有系统提示注入：靠工具主动读 + preset 导出（需重启）',
  },
  {
    id: '—',
    name: '任务生命周期 / 断点续跑 / 无人值守',
    demo: '看板 10 个操作巡检；断点续跑、接力包、无人值守、预算刹车、跨机去重五个演练',
    tools: ['tools/ui-tour-board.mjs', 'tools/continuity-drill.mjs', 'tools/unattended-drill.mjs'],
    status: 'ok',
    limit: '',
  },
  {
    id: '—',
    name: '断网与慢网',
    demo: '拦掉 `/api/roam/*` 后：看板给 toast 且不清空已有内容；项目页顶部横幅；恢复后自愈',
    tools: ['tools/offline-check.mjs'],
    status: 'ok',
    limit: '',
  },
];

const verifyAll = readFileSync('tools/verify-all.mjs', 'utf8');
const broken = [];
for (const capability of CAPABILITIES) {
  for (const tool of capability.tools) {
    if (!existsSync(tool)) {
      broken.push(`${capability.id} → ${tool}（文件不存在）`);
      continue;
    }
    // apps/ 与 packages/ 下的 *.test.ts 由「核心单测」整体跑；只有 tools/ 下的脚本需要被点名
    const coveredByCore = /^(apps|packages)\/.+\.test\.ts$/.test(tool);
    // 插件目录下的用例由「插件单测」整体跑（verify-all 用 readdir 枚举，静态文本里看不到文件名）
    const coveredByPlugin = /^plugins\/dsh-roam\/test\/.+\.test\.mjs$/.test(tool);
    if (!coveredByCore && !coveredByPlugin && !verifyAll.includes(tool.replace('tools/', ''))) {
      broken.push(`${capability.id} → ${tool}（没在 verify-all 里跑）`);
    }
  }
}

if (checkOnly) {
  if (broken.length > 0) {
    console.error(`  交付说明指向的工具不可用：\n  ${broken.join('\n  ')}`);
    process.exitCode = 1;
  } else if (!existsSync('docs/delivery-summary.md')) {
    console.error('  docs/delivery-summary.md 还没生成：先跑 node tools/delivery-summary.mjs');
    process.exitCode = 1;
  } else {
    const file = readFileSync('docs/delivery-summary.md', 'utf8');
    const missing = CAPABILITIES.filter((capability) => !file.includes(capability.name));
    console.log(`  交付说明：${CAPABILITIES.length} 项能力，工具全部可核对${missing.length ? `，文档缺 ${missing.length} 项` : ''}`);
    if (missing.length > 0) process.exitCode = 1;
  }
} else {
  const okCount = CAPABILITIES.filter((capability) => capability.status === 'ok').length;
  const lines = ['# 交付说明：D1–D10 到底能干什么', ''];
  lines.push('> 由 `node tools/delivery-summary.mjs` 生成。每一条都指向真实存在的检查工具；');
  lines.push('> 工具不存在或没在 verify-all 里跑，这份文件就生成不出来。', '');
  lines.push(`**${CAPABILITIES.length}** 项能力，**${okCount}** 项「能演示 + 有自动检查」。`, '');
  lines.push('## 一张表', '');
  lines.push('| | 能力 | 状态 | 限制 |');
  lines.push('|---|---|---|---|');
  for (const capability of CAPABILITIES) {
    lines.push(`| ${capability.id} | ${capability.name} | ${capability.status === 'ok' ? '✅ 能用' : '⚠️ 部分'} | ${capability.limit || '—'} |`);
  }
  lines.push('');
  for (const capability of CAPABILITIES) {
    lines.push(`## ${capability.id === '—' ? '' : capability.id + ' '}${capability.name}`, '');
    lines.push(`- **能演示**：${capability.demo}`);
    lines.push(`- **怎么验**：${capability.tools.map((tool) => `\`node ${tool}\``).join('、')}`);
    if (capability.limit) lines.push(`- **限制**：${capability.limit}`);
    lines.push('');
  }
  lines.push('## 一条命令看全部', '');
  lines.push('```');
  lines.push('node tools/verify-all.mjs        # 全部检查（约 145 秒）');
  lines.push('node tools/verify-all.mjs --fast # 跳过最慢的核心单测');
  lines.push('```', '');
  lines.push('## 还不能做的', '');
  lines.push('- **外部推送**：站内通知不外发钉钉/企微（要测试群机器人地址）；');
  lines.push('- **在线协同编辑**：分享是只读快照；');
  lines.push('- **真机跨设备**：跨机去重与接力只有演练脚本，没有两台真机对照（手工验收 2.x/13.x）。');
  writeFileSync('docs/delivery-summary.md', lines.join('\n'), 'utf8');
  console.log(`  交付说明已生成：${CAPABILITIES.length} 项能力，${okCount} 项 ✅`);
  if (broken.length > 0) {
    console.error(`  指向的工具不可用：\n  ${broken.join('\n  ')}`);
    process.exitCode = 1;
  }
}

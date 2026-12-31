/**
 * 验收操作单：把清单里标 MANUAL / ENV 的项，整理成「照着做就行」的一页。
 *
 * 为什么要有它：这 48 项只有人能验（真实 IdP、两台机器、DSH 插件管理器…）。
 * 手册里写成散文，人到了现场还得再翻译一遍；这里每条给三样：
 *   怎么做 → 预期是什么 → 不符合时告诉我什么。
 *
 *   node tools/acceptance-sheet.mjs           # 生成 docs/acceptance-sheet.md
 *   node tools/acceptance-sheet.mjs --check   # 只核对覆盖面（给 verify-all 用）
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');

/** 按章节给出「需要准备什么」，让操作单能直接照着摆环境 */
const PREP = {
  '一、身份、令牌与权限': '一个控制面地址；两枚令牌（一枚读写、一枚只读或另一身份）',
  '二、网络与可达性': '同一局域网内两台机器；防火墙可改；能开浏览器 DevTools',
  '三、看板读取（分页 / 汇总 / 提示）': '浏览器 + 已灌演示数据的看板',
  '四、任务生命周期与守卫': '看板 + 一枚只有读权限的令牌',
  '五、讨论（Discussion）': '两枚不同身份的令牌（模拟两个人）',
  '六、A2A 协议': 'curl 或 Postman；A2A 端点地址',
  '七、本地账本与共享板一致性': '一台装好插件的 DSH；控制面在线',
  '八、输出契约（工具层）': '装好插件的 DSH 桌面',
  '九、安全': '能改环境变量的控制面；一枚过期/错误令牌',
  '十、可观测性与运维': '控制面日志可读；健康检查地址',
  '十一、升级与回滚': 'DSH 桌面（插件管理器）+ 一个旧版 .tgz',
  '十二、OIDC 登录（公网部署必测）': '真实 IdP（Keycloak/Entra/Okta 任一）+ 回调地址已登记',
  '十三、任务接续（执行过程 / 产物 / 换机器）': '两台机器或两个 DSH 会话；同一租户',
};

function parseItems(text) {
  const items = [];
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+)$/.exec(raw);
    if (heading) {
      section = heading[1].trim();
      continue;
    }
    const m = /^\|\s*(\d+\.\d+)\s*\|\s*([^|]+)\|\s*(MANUAL|ENV|AUTO)\s*\|\s*([^|]*)\|\s*([^|]*)\|/.exec(raw);
    if (m) {
      items.push({ id: m[1], name: m[2].trim(), tag: m[3], how: m[4].trim(), expect: m[5].trim(), section });
      continue;
    }
    // 13.x 这类只写了三列的行：id | 名称 | 预期
    const short = /^\|\s*(13\.\d+)\s*\|\s*([^|]+)\|\s*([^|]*)\|/.exec(raw);
    if (short) {
      items.push({ id: short[1], name: short[2].trim(), tag: 'MANUAL', how: '', expect: short[3].trim(), section });
    }
  }
  return items;
}

const all = parseItems(readFileSync('docs/mandatory-checks.md', 'utf8'));
const manual = all.filter((item) => item.tag !== 'AUTO');

if (checkOnly) {
  const file = 'docs/acceptance-sheet.md';
  if (!existsSync(file)) {
    console.error('  docs/acceptance-sheet.md 还没生成：先跑 node tools/acceptance-sheet.mjs');
    process.exitCode = 1;
  } else {
    const sheet = readFileSync(file, 'utf8');
    const missing = manual.filter((item) => !sheet.includes(item.id));
    console.log(`  验收单覆盖：${manual.length - missing.length}/${manual.length} 项`);
    if (missing.length > 0) {
      console.error(`  验收单漏了：${missing.map((item) => item.id).join(', ')}`);
      process.exitCode = 1;
    }
  }
} else {
  const bySection = new Map();
  for (const item of manual) {
    const list = bySection.get(item.section) ?? [];
    list.push(item);
    bySection.set(item.section, list);
  }

  const envCount = manual.filter((item) => item.tag === 'ENV').length;
  const lines = [];
  lines.push('# 验收操作单：48 项只有人能做', '');
  lines.push('> 由 `node tools/acceptance-sheet.mjs` 从 `docs/mandatory-checks.md` 生成，不要手改。');
  lines.push('> 每条三样：**做什么** → **预期** → **不符合时告诉我什么**。', '');
  lines.push('## 怎么用', '');
  lines.push('1. 先跑 `node tools/verify-all.mjs`，确认 19 项全绿（自动部分没问题）。');
  lines.push('2. 按下面章节的顺序做，一节做完在 `- [ ]` 上打勾。**一节不通就停下来**，别往下做——后面的项多半依赖它。');
  lines.push('3. 哪条不符合，把「不符合时告诉我什么」里列的东西发我，我按那个定位。', '');
  lines.push('## 规模', '');
  lines.push(`- 共 **${manual.length}** 项：需要人看 **${manual.length - envCount}** 项、需要真实环境/外部组件 **${envCount}** 项。`);
  lines.push('- 全部做完大约 2–3 小时（其中 OIDC 一节要配 IdP，最花时间）。', '');
  const slug = (title) => title.replace(/[（）()、，,。.\s\/]/g, '').toLowerCase();
  lines.push('## 目录', '');
  for (const [section, list] of bySection) {
    lines.push(`- [${section}](#${slug(section)})（${list.length} 项）`);
  }
  lines.push('');

  for (const [section, list] of bySection) {
    lines.push(`## ${section}`, '');
    const prep = PREP[section];
    if (prep) lines.push(`**需要准备**：${prep}`, '');
    for (const item of list) {
      lines.push(`- [ ] **${item.id}** ${item.name}`);
      if (item.how) lines.push(`  - 做什么：${item.how}`);
      if (item.expect) lines.push(`  - 预期：${item.expect}`);
      lines.push('  - 不符合时告诉我：把上一步的实际结果（截图/响应/报错原文）发我，并说明用的是哪台机器、哪枚令牌');
    }
    lines.push('');
  }

  lines.push('## 做完之后', '');
  lines.push('- 全绿：这份单子可以直接当验收记录交上去；');
  lines.push('- 有红的：把红的条目号 + 现象发我，我改完补一条自动检查，让它下次不用人验。', '');
  lines.push('## 这份单子怎么保证不过期', '');
  lines.push('`verify-all` 里有一项「清单·覆盖报告」和一项「验收单」核对：清单里新增的 MANUAL/ENV 项如果没进这份单子，检查会红。');

  writeFileSync('docs/acceptance-sheet.md', lines.join('\n'), 'utf8');
  console.log(`  验收操作单已生成：${manual.length} 项（人看 ${manual.length - envCount} / 环境 ${envCount}）`);
}

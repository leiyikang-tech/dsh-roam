/**
 * 项目 → DSH preset 包（D2 的"注入"那半，但把话说准）。
 *
 * 事实（从代码确认过的）：
 *   · 插件能拿到的钩子只有 `tools/pre-execute`（工具调用前拦截），没有"系统提示注入"的口子；
 *   · preset 是 Host 侧的东西：`<HARNESS>/.agent-presets/<slug>/{preset.yml, agent.cordis.yml}`；
 *   · 插件有写权限（danger-full-access）；
 *   · **Host 会不会热加载新写的 preset，从插件侧无法确认**（GUI 的 preset 接口需要登录，日志里也没有相关记录）。
 *
 * 所以这里做的是"导出 + 说清怎么装"，不是假装已经注入。
 * 一个能直接双击看的包，比一个"看起来生效了"的假注入负责。
 */

import { createHash } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';
import type { Handler, HandlerInput } from '../../api-runtime/src/index.ts';
import { projectMembers, projects } from './project.ts';
import { configForPreset } from './project-config.ts';
import { projectContextText } from './context.ts';
import { createZip, type ZipEntry } from './zip.ts';

const param = (input: HandlerInput, name: string): string => String((input.params as Record<string, string>)[name] ?? '');
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const nowIso = (input: HandlerInput): string => input.deps.clock.now().toISOString();

/** YAML 标量：够用即可（本处只写 name/description/order 与扁平列表） */
function yamlScalar(value: string): string {
  if (value === '') return "''";
  if (/^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .,:;/()（）\-]*$/.test(value) && !/^\s|\s$/.test(value)) return value;
  return JSON.stringify(value);
}

export const exportPresetPackage: Handler = async (input) => {
  const projectId = param(input, 'projectId');
  const project = await input.deps.store.get(input.ctx.tenantId, projects.collection, projectId);
  if (!project) throw new RoamError('RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在`);
  const member = await input.deps.store.list(input.ctx.tenantId, projectMembers.collection, {
    limit: 1,
    filter: { projectId, principalId: input.ctx.principalId },
  });
  const isMember = Boolean(member.items[0]) && String((member.items[0].data as Record<string, unknown>).status) === 'active';
  if (!isMember) throw new RoamError('POLICY_DENIED', `不是项目 ${projectId} 的成员`, { projectId });

  const data = project.data as Record<string, unknown>;
  const config = configForPreset(data);
  const at = nowIso(input);

  const presetYml = [
    `name: ${yamlScalar(config.title)}`,
    `description: ${yamlScalar(`由 DSH Roam 项目配置导出（项目 ${projectId}）`)}`,
    'order: 50',
    '',
  ].join('\n');

  // agent.cordis.yml：最小可用骨架 + 一段把项目指令带进去的提示词。
  // 刻意保持"人能读、能改"，而不是生成一个几百行的自动配置。
  const instructionLines = config.instruction
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
  const skillLines = config.skills.length > 0
    ? config.skills.map((skill) => `    - ${yamlScalar(skill)}`).join('\n')
    : '    []';

    // 包里带上"记忆 + 钉住"：preset 是 Host 读的，不带进去 agent 就看不到
    const contextText = await projectContextText(input, projectId);
    const contextLines = contextText
      .split('\n')
      .map((line) => `      ${line}`)
      .join('\n');
  const agentYml = [
    '# 由 DSH Roam 导出：项目指令 + 挂载技能',
    'agents:',
    '  default:',
    '    persona: |',
    '      你是这个项目的执行代理。下面这些是项目级约束，优先于你的默认习惯：',
    instructionLines.length > 0 ? instructionLines : '      （项目没有写指令）',
    '',
    '      # 项目现状（记忆与钉住）',
    '      下面这段是项目当前状态，和上面一样是约束；记忆是资料不是授权。',
    contextLines.length > 0 ? contextLines : '      （没有记忆，也没有钉住）',
    '    skills:',
    skillLines,
    '',
  ].join('\n');

  const readme = [
    `# 项目 preset：${config.title}`,
    '',
    `从 DSH Roam 导出于 ${at}（项目 \`${projectId}\`）。`,
    '',
    '## 安装（两种方式，任选）',
    '',
    '**方式一：放进 harness 的 preset 目录（推荐）**',
    '',
    '```',
    `# Windows: %APPDATA%\\dsh-desktop\\harness\\.agent-presets\\${config.slug}\\`,
    `# 把 preset.yml 与 agent.cordis.yml 放进该目录`,
    '```',
    '',
    '**方式二：先看再改**',
    '',
    '打开 `agent.cordis.yml`，把 `persona` 那段按项目需要调整后，再按方式一放进去。',
    '',
    '## 生效条件（重要）',
    '',
    '- 放好之后 **需要重启 DSH**：插件侧没有"系统提示注入"的钩子（插件只有 `tools/pre-execute`），',
    '  preset 是 Host 启动时读的东西，**热加载未经验证**。',
    '- 所以这个包的作用是"把项目配置变成 DSH 侧的配置"，不是"实时注入"。',
    '',
    '## 包里有什么',
    '',
    '| 文件 | 说明 |',
    '|---|---|',
    '| `preset.yml` | preset 元信息（name/description/order） |',
    '| `agent.cordis.yml` | agent 配置骨架，`persona` 里是项目指令 |',
    '| `config.json` | 原始配置（instruction / mountedSkills / 配额），便于核对 |',
    '| `README.md` | 本文件 |',
    '',
    '## 为什么不是自动注入',
    '',
    '从插件代码能确认：宿主只暴露 `tools/pre-execute` 一个钩子，没有"往系统提示里塞东西"的口子。',
    '硬做只会得到一个"看起来生效了"的假功能，所以选择导出 + 明确说明。',
    '',
  ].join('\n');

  const configJson = JSON.stringify(
    {
      projectId,
      context: contextText,
      name: config.title,
      slug: config.slug,
      instruction: config.instruction,
      mountedSkills: config.skills,
      assetQuotaBytes: Number(data.assetQuotaBytes ?? 0),
      exportedAt: at,
      exportedBy: input.ctx.principalId,
    },
    null,
    2,
  );

  const files: ZipEntry[] = [
    { name: 'README.md', data: Buffer.from(readme, 'utf8') },
    { name: 'preset.yml', data: Buffer.from(presetYml, 'utf8') },
    { name: 'agent.cordis.yml', data: Buffer.from(agentYml, 'utf8') },
    { name: 'config.json', data: Buffer.from(configJson, 'utf8') },
  ];

  const manifest = {
    schema: 'roam.preset.v1',
    projectId,
    slug: config.slug,
    exportedAt: at,
    files: files.map((file) => ({ name: file.name, size: file.data.length, sha256: sha256(file.data) })),
  };
  files.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });

  const zip = createZip(files);
  return {
    data: {
      projectId,
      slug: config.slug,
      filename: `preset-${config.slug}.zip`,
      size: zip.length,
      sha256: sha256(zip),
      files: files.map((file) => file.name),
      // 明确写进响应体，别让调用方以为"下完就生效了"
      applies: 'restart-required',
      note: 'preset 由 Host 启动时读取；插件侧没有系统提示注入钩子，热加载未验证',
      packageBase64: zip.toString('base64'),
    },
  };
};

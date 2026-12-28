#!/usr/bin/env node
/**
 * DSH 多版本验证矩阵：真的装上、真的启动，而不是"看文档猜"。
 *
 * 为什么需要这个：插件不是只活在一个 DSH 上。Desktop 走 1.x 版本线，
 * npm 发行线走 0.x（0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.1 …）。两条线的插件宿主契约
 * 如果分叉，`engines.dsh` 写宽了就是"装得上、一启动就被拒"。
 *
 * 每个版本跑四步：
 *   1. 装 CLI：`npm i @deepseek-ai/dsh@<v>`（已装则跳过）
 *   2. 读版本：`dsh --version` —— 这个值就是宿主用来比对 engines.dsh 的 runtimeVersion
 *   3. 装插件：`dsh plugin add <tgz> --profile matrix`
 *   4. 真启动：`dsh --profile matrix --dump-config`，看组合是否成功、插件行是否在里面、
 *      有没有 unmet requirement
 *
 *   node tools/dsh-matrix.mjs                      # 跑全书矩阵
 *   node tools/dsh-matrix.mjs --only 0.4.0-rc.1    # 只跑一个
 *   node tools/dsh-matrix.mjs --write              # 结果写进 docs/dsh-compat-matrix.md
 *   node tools/dsh-matrix.mjs --install            # 顺带把没装的 CLI 装上（几分钟）
 *
 * 默认不联网装包：装包很慢，矩阵是发布前的检查，不是每次提交的检查。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_VERSIONS = ['0.2.2-rc.5', '0.3.0-rc.5', '0.4.0-rc.1'];
const MATRIX_DIR = process.env.ROAM_MATRIX_DIR
  ? resolve(process.env.ROAM_MATRIX_DIR)
  : join(root, 'dist', 'dsh-matrix');

const args = process.argv.slice(2);
const write = args.includes('--write');
const install = args.includes('--install');
const onlyIndex = args.indexOf('--only');
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : null;
const tgzArg = args.includes('--tgz') ? args[args.indexOf('--tgz') + 1] : null;

const versions = only ? [only] : DEFAULT_VERSIONS;

const pluginPkg = JSON.parse(readFileSync(join(root, 'plugins', 'dsh-roam', 'package.json'), 'utf8'));
const tgzPath = tgzArg
  ? resolve(tgzArg)
  : join(root, 'dist', `local-dsh-roam-${pluginPkg.version}.tgz`);

if (!existsSync(tgzPath)) {
  console.error(`找不到插件包：${tgzPath}\n先执行：cd plugins/dsh-roam && npm pack --pack-destination ../../dist`);
  process.exit(1);
}

const run = (command, commandArgs, cwd, env = {}) => {
  // Windows 上 npm 是 .cmd，spawn 不经过 shell 跑不起来（会静默失败），
  // 而 npm 失败会让矩阵"看起来没过"而不是"命令没执行"。
  const needsShell = process.platform === 'win32' && /^npm(\.cmd)?$/.test(command);
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 180_000,
    shell: needsShell,
  });
  return {
    status: result.status ?? -1,
    stdout: `${result.stdout ?? ''}`.trim(),
    stderr: `${result.stderr ?? ''}`.trim(),
  };
};

const dshBin = (dir) => join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

async function runVersion(version) {
  const dir = join(MATRIX_DIR, version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"matrix-probe","private":true,"version":"0.0.0"}\n');
  const home = join(dir, 'home');
  const env = { DSH_HOME: home };
  const record = { version, steps: [] };

  const hasCli = existsSync(dshBin(dir));
  if (!hasCli) {
    if (!install) {
      record.steps.push({ name: '安装 CLI', ok: false, note: '未安装（加 --install 才会联网装）' });
      record.skipped = true;
      return record;
    }
    const started = Date.now();
    const res = run('npm', ['install', `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund', '--loglevel=error'], dir);
    record.steps.push({
      name: '安装 CLI',
      ok: res.status === 0,
      note: res.status === 0 ? `${Math.round((Date.now() - started) / 1000)}s` : res.stderr.slice(-400),
    });
    if (res.status !== 0) return record;
  } else {
    record.steps.push({ name: '安装 CLI', ok: true, note: '复用已有安装' });
  }

  const ver = run(process.execPath, [dshBin(dir), '--version'], dir, env);
  record.runtimeVersion = ver.stdout.split('\n')[0].trim();
  record.steps.push({
    name: '读取运行时版本',
    ok: ver.status === 0 && record.runtimeVersion.length > 0,
    note: record.runtimeVersion || ver.stderr.slice(-200),
  });

  const add = run(
    process.execPath,
    [dshBin(dir), 'plugin', '--profile', 'matrix', 'add', tgzPath],
    dir,
    env,
  );
  const refusal = /incompatible|Requires DSH|engines\.dsh/i.test(`${add.stdout}${add.stderr}`);
  record.steps.push({
    name: '安装插件',
    ok: add.status === 0 && !refusal,
    note: refusal ? '被 engines.dsh 拒绝' : add.status === 0 ? 'pnpm 安装完成' : add.stderr.slice(-400),
  });

  const dump = run(process.execPath, [dshBin(dir), '--profile', 'matrix', '--dump-config'], dir, env);
  const text = `${dump.stdout}${dump.stderr}`;
  const listed = new RegExp(`# == ${pluginPkg.name.replace(/[/\\]/g, '\\$&')}`).test(text);
  const unmet = /unmet|不满足|incompatible/i.test(text);
  record.steps.push({
    name: '组合配置（dump-config）',
    ok: dump.status === 0 && listed && !unmet,
    note:
      dump.status !== 0
        ? text.slice(-400)
        : !listed
          ? '组合成功，但配置里没有本插件的层'
          : unmet
            ? '组合成功但报 unmet requirement'
            : '插件层已进入组合树',
  });

  const schema = run(
    process.execPath,
    [dshBin(dir), '--profile', 'matrix', '--dump-config-schema'],
    dir,
    env,
  );
  const schemaText = `${schema.stdout}${schema.stderr}`;
  const recognised = schemaText.includes(`"const": "${pluginPkg.name}"`);
  // 该子命令会用非零退出码报告无关警告（如 config/skillsUrls 的 transform 提示），
  // 所以这里按内容判定，退出码只作为附注。
  record.steps.push({
    name: '宿主认得这个清单',
    ok: recognised,
    note: recognised
      ? `schema 里有该包的条目${schema.status === 0 ? '' : `（退出码 ${schema.status}，仅无关警告）`}`
      : 'schema 里找不到该包（清单可能没被当作 bundle）',
  });
  record.dumpSnippet = text.split('\n').filter((line) => /roam|unmet|error/i.test(line)).slice(0, 6);
  return record;
}

const results = [];
for (const version of versions) {
  console.log(`\n=== DSH ${version}`);
  const record = await runVersion(version);
  for (const step of record.steps) {
    console.log(`  ${step.ok ? '✔' : '✖'} ${step.name}${step.note ? ` — ${step.note}` : ''}`);
  }
  results.push(record);
}

/**
 * 阴性对照：故意用一个 `engines.dsh` 写窄的包去装。
 *
 * 没有这一步，矩阵只能证明"装上了"，不能证明"该拒的会被拒"——
 * 万一把范围写到 `*`，矩阵照样全绿。对照失败（也就是宿主居然放行）才是问题。
 */
async function runControl() {
  const version = versions[versions.length - 1];
  const dir = join(MATRIX_DIR, version);
  const bin = dshBin(dir);
  if (!existsSync(bin)) return null;

  const probeDir = join(MATRIX_DIR, 'probe-narrow');
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(
    join(probeDir, 'package.json'),
    `${JSON.stringify(
      {
        name: '@local/dsh-roam-narrow',
        version: '0.0.0',
        type: 'module',
        engines: { dsh: '>=1.2.41 <2.0.0-0' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(probeDir, 'cordis.patch.yml'), "- id: dsh-roam-narrow\n  name: '@local/dsh-roam-narrow'\n");
  writeFileSync(join(probeDir, 'index.js'), "export const name = 'dsh-roam-narrow';\nexport function apply() {}\n");

  if (!existsSync(join(probeDir, 'local-dsh-roam-narrow-0.0.0.tgz'))) {
    const pack = run('npm', ['pack', '--pack-destination', probeDir], probeDir);
    if (pack.status !== 0) return { version, rejected: false, note: pack.stderr.slice(-300) };
  }
  const tgz = join(probeDir, 'local-dsh-roam-narrow-0.0.0.tgz');
  const res = run(
    process.execPath,
    [bin, 'plugin', '--profile', 'control', 'add', tgz],
    dir,
    { DSH_HOME: join(dir, 'home') },
  );
  const text = `${res.stdout}${res.stderr}`;
  const rejected = res.status !== 0 && /incompatible|installation rejected/i.test(text);
  const reason = (text.match(/installation rejected:.*/i)?.[0] ?? '').slice(0, 240);
  return { version, rejected, note: rejected ? reason : `宿主放行了窄范围包（不该发生）：${text.slice(-200)}` };
}

let control = null;
if (args.includes('--control')) {
  console.log('\n=== 阴性对照（窄范围包应当被拒）');
  control = await runControl();
  if (control) {
    console.log(`  ${control.rejected ? '✔' : '✖'} DSH ${control.version} — ${control.note}`);
  }
}

const passed = results.filter((r) => !r.skipped && r.steps.every((s) => s.ok)).length;
const controlOk = !control || control.rejected;
console.log(
  `\n矩阵结果：${passed}/${results.length} 个版本通过（插件 ${pluginPkg.name}@${pluginPkg.version}，声明 ${pluginPkg.engines.dsh}）` +
    (control ? `；阴性对照 ${controlOk ? '如期被拒' : '未生效'}` : ''),
);

if (write) {
  const lines = [
    '# DSH 版本适配矩阵（实测）',
    '',
    '> 由 `node tools/dsh-matrix.mjs --write` 生成，别手改。每次改 `engines.dsh` 或宿主契约都要重跑。',
    '',
    `插件：\`${pluginPkg.name}@${pluginPkg.version}\`，声明范围 \`${pluginPkg.engines.dsh}\``,
    '',
    '| DSH 版本 | 运行时自报 | 装 CLI | 装插件 | 组合配置 | 清单被识别 | 结论 |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const cell = (name) => {
      const step = r.steps.find((s) => s.name === name);
      return step ? (step.ok ? '✅' : '❌') : '—';
    };
    const verdict = r.skipped ? '未跑（CLI 未安装）' : r.steps.every((s) => s.ok) ? '可用' : '不可用';
    lines.push(
      `| ${r.version} | ${r.runtimeVersion ?? '—'} | ${cell('安装 CLI')} | ${cell('安装插件')} | ${cell('组合配置（dump-config）')} | ${cell('宿主认得这个清单')} | ${verdict} |`,
    );
  }
  lines.push('');
  lines.push('## 阴性对照');
  lines.push('');
  if (!control) {
    lines.push('未跑（加 `--control`）。');
  } else {
    lines.push(
      `用一个 \`engines.dsh\` 写窄成 \`>=1.2.41 <2.0.0-0\` 的探针包去装 DSH ${control.version}：` +
        `${control.rejected ? '**被拒**，说明这道门是真的会拦。' : '**居然放行**，说明门禁没生效，矩阵结果不可信。'}`,
    );
    if (control.rejected && control.note) {
      lines.push('', '```', control.note, '```');
    }
  }
  lines.push('');
  lines.push('## 逐步证据');
  for (const r of results) {
    lines.push('', `### ${r.version}`, '');
    for (const step of r.steps) lines.push(`- ${step.ok ? '✔' : '✖'} **${step.name}**：${step.note || '—'}`);
    if (r.dumpSnippet?.length) {
      lines.push('', '```');
      for (const line of r.dumpSnippet) lines.push(line);
      lines.push('```');
    }
  }
  const out = join(root, 'docs', 'dsh-compat-matrix.md');
  writeFileSync(out, `${lines.join('\n')}\n`);
  console.log(`已写入 ${out}`);
}

process.exit(passed === results.length ? 0 : 1);

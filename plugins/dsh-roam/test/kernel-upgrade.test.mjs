/**
 * 包升级能不能被内核发现。
 *
 * 真实故障（对方机器）：插件管理器装了 0.1.15，进程里跑的还是 0.1.5，同一 pid，
 * 表现是英文输出 + 8 个工具 + 老 bug。根因是 pnpm 每个版本一个真实目录，
 * 进程启动时 import 解析到 v1 的绝对路径，升级只改软链；只盯旧目录的 sha1 永远发现不了。
 *
 * 这个测试造出同样的目录结构（软链 + 两个版本目录），验证 resolvePackageDir()
 * 在软链切换后会指到新目录——这是"装完不用重启"的前提。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KERNEL_SOURCE = join(import.meta.dirname, '..', 'kernel', 'k1.js');

// 这些用例自己造 profile 布局，必须屏蔽宿主塞进来的真实路径——
// 否则 resolvePackageDir 会解析到本机真实安装的包（0.1.18），断言全乱。
delete process.env.DSH_PROFILE_DIR;
process.env.DSH_HOME = process.env.DSH_HOME_TEST_ISOLATED ?? process.env.DSH_HOME;
delete process.env.ROAM_PLUGIN_DIR;
delete process.env.ROAM_BOOT_DIR;

async function makeVersionDir(root, version) {
  // 按 pnpm 真实布局：真实目录在 <profile>/node_modules/.pnpm/<ver>/node_modules/@local/dsh-roam
  const dir = join(
    root,
    'profiles',
    'demo',
    'node_modules',
    '.pnpm',
    `@local+dsh-roam@${version}`,
    'node_modules',
    '@local',
    'dsh-roam',
  );
  await mkdir(join(dir, 'kernel'), { recursive: true });
  await mkdir(join(dir, 'boot'), { recursive: true });
  await copyFile(KERNEL_SOURCE, join(dir, 'kernel', 'k1.js'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@local/dsh-roam', version }), 'utf8');
  await writeFile(join(dir, 'boot', 'v1.js'), `export const BOOTSTRAP_VERSION = '${version}';\nexport function apply() { return () => {}; }\n`, 'utf8');
  return dir;
}

async function link(nodeModules, target) {
  const linkPath = join(nodeModules, '@local', 'dsh-roam');
  await mkdir(join(nodeModules, '@local'), { recursive: true });
  await rm(linkPath, { recursive: true, force: true });
  await symlink(target, linkPath, 'junction');
}

test('软链切到新版本目录后，resolvePackageDir 指到新目录、info 报 stale', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-kernel-'));
  const profile = join(root, 'profiles', 'demo');
  const nodeModules = join(profile, 'node_modules');
  await mkdir(nodeModules, { recursive: true });
  // 单一约定：解析只看 DSH_PROFILE_DIR 的 node_modules，所以这里显式给它
  process.env.DSH_PROFILE_DIR = profile;
  process.env.DSH_HOME = root;

  const v1 = await makeVersionDir(root, '0.1.5');
  const v2 = await makeVersionDir(root, '0.1.15');
  await link(nodeModules, v1);

  // 从"已安装"的位置加载内核：模拟进程启动时解析到的真实路径
  const installedKernel = join(nodeModules, '@local', 'dsh-roam', 'kernel', 'k1.js');
  const kernel = await import(pathToFileURL(installedKernel).href + `?t=${Date.now()}`);

  const before = kernel.info();
  assert.equal(before.running, '0.1.5', `启动时跑的应是 0.1.5，实际 ${before.running}`);
  assert.equal(before.installed, '0.1.5');
  assert.equal(before.stale, false);

  // 插件管理器升级：只改软链，进程里的 import.meta.url 不会变
  await link(nodeModules, v2);

  const after = kernel.info();
  assert.equal(after.installed, '0.1.15', `软链切换后应看到 0.1.15，实际 ${after.installed}`);
  assert.equal(after.stale, true, '装的是 0.1.15、跑的是 0.1.5，必须报 stale');
  assert.ok(String(after.installedDir).includes('0.1.15'), `解析出的目录应指向新版，实际 ${after.installedDir}`);
});

test('roam_diagnostics 的渲染里，版本漂移必须用中文明确说出来', async () => {
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?r=${Date.now()}`);
  const tools = new Map();
  impl.apply({
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  });
  const diagnostics = tools.get('roam_diagnostics');
  const blocks = diagnostics.output.render({}, {
    pid: 1,
    http: { status: 'registered', host: '127.0.0.1', port: 1, selfRequestStatus: 200 },
    guard: { status: 'registered', tools: ['pwsh'] },
    bundle: {
      tools: 8,
      version: { running: '0.1.5', installed: '0.1.15', stale: true },
      bootstrap: { bootstrap: '0.1.5', implVersion: '0.1.5', live: true },
    },
    ledger: { tasks: 0, bindings: 0, states: {} },
    board: { mode: 'local' },
  });
  // 渲染返回的是内容块数组，拼成文本再断言
  const text = (Array.isArray(blocks) ? blocks : [blocks])
    .map((block) => (typeof block === 'string' ? block : block?.text ?? ''))
    .join('\n');
  assert.match(text, /版本不一致/, `应明确提示版本不一致，实际：\n${text}`);
  assert.match(text, /0\.1\.15/);
  assert.match(text, /重启/);
});

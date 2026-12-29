/**
 * 事件优先还是轮询：这条要能看到"事件真的触发了重挂"，而不是只声明 watch 成功。
 *
 * 造出 pnpm 的目录结构，启动内核（run），然后只改软链——不再等 2 秒轮询，
 * 期望 1 秒内就从新目录挂上 boot。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, symlink, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KERNEL_SOURCE = join(import.meta.dirname, '..', 'kernel', 'k1.js');

// 自己造 profile 布局时要屏蔽宿主的真实路径（DSH_PROFILE_DIR 会指向本机真实安装）
delete process.env.DSH_PROFILE_DIR;
delete process.env.ROAM_PLUGIN_DIR;
delete process.env.ROAM_BOOT_DIR;

async function makeVersion(root, version) {
  const dir = join(root, 'profiles', 'demo', 'node_modules', '.pnpm', `@local+dsh-roam@${version}`, 'node_modules', '@local', 'dsh-roam');
  await mkdir(join(dir, 'kernel'), { recursive: true });
  await mkdir(join(dir, 'boot'), { recursive: true });
  await copyFile(KERNEL_SOURCE, join(dir, 'kernel', 'k1.js'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@local/dsh-roam', version }), 'utf8');
  await writeFile(
    join(dir, 'boot', 'v1.js'),
    `export const BOOTSTRAP_VERSION = '${version}';\nexport function apply() { return () => {}; }\n`,
    'utf8',
  );
  return dir;
}

async function switchLink(linkPath, target) {
  await rm(linkPath, { recursive: true, force: true });
  await symlink(target, linkPath, 'junction');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('软链一换，watch 立刻触发重挂（不靠 2 秒轮询）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-watch-'));
  const profile = join(root, 'profiles', 'demo');
  const nm = join(profile, 'node_modules');
  const ledger = join(root, 'roam-ledger');
  await mkdir(join(nm, '@local'), { recursive: true });
  await mkdir(ledger, { recursive: true });
  process.env.DSH_HOME = root;
  process.env.DSH_PROFILE_DIR = profile;
  delete process.env.ROAM_BOOT_DIR;

  const v1 = await makeVersion(root, '0.1.16');
  const v2 = await makeVersion(root, '0.1.17');
  const linkPath = join(nm, '@local', 'dsh-roam');
  await switchLink(linkPath, v1);

  const kernel = await import(pathToFileURL(join(linkPath, 'kernel', 'k1.js')).href + `?w=${Date.now()}`);

  const applied = [];
  const ctx = {
    tools: { register: () => () => {} },
    on: () => () => {},
    inject: () => {},
    plugin: (mod) => {
      applied.push(mod.BOOTSTRAP_VERSION);
      // 模拟真实挂载：记录版本，返回一个可卸载的 fiber
      return { dispose: () => {} };
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  const dispose = await kernel.run(ctx);
  try {
    assert.equal(kernel.info().bootVersion, '0.1.16');
    assert.equal(kernel.info().watch, 'on', `watch 应建立成功，实际 ${kernel.info().watch}`);

    const start = Date.now();
    await switchLink(linkPath, v2);

    // 最多等 3 秒：事件路径应该在几百毫秒内完成；2 秒轮询在修复前根本不会触发
    let switched = false;
    while (Date.now() - start < 3000) {
      if (kernel.info().bootVersion === '0.1.17') {
        switched = true;
        break;
      }
      await sleep(50);
    }
    assert.ok(switched, `3 秒内没切到 0.1.17（实际 ${kernel.info().bootVersion}）`);
    assert.equal(kernel.info().installed, '0.1.17');
    assert.equal(kernel.info().stale, false);
    assert.ok(applied.includes('0.1.17'), `新 boot 应被挂载，实际挂载序列 ${applied.join(' → ')}`);
  } finally {
    dispose();
  }
});

test('外部写 reload.request 能让进程立刻重挂', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-reload-'));
  const profile = join(root, 'profiles', 'demo');
  const nm = join(profile, 'node_modules');
  const ledger = join(root, 'roam-ledger');
  await mkdir(join(nm, '@local'), { recursive: true });
  await mkdir(ledger, { recursive: true });
  process.env.DSH_HOME = root;
  process.env.DSH_PROFILE_DIR = profile;
  delete process.env.ROAM_BOOT_DIR;

  const v1 = await makeVersion(root, '0.1.16');
  const linkPath = join(nm, '@local', 'dsh-roam');
  await switchLink(linkPath, v1);

  const kernel = await import(pathToFileURL(join(linkPath, 'kernel', 'k1.js')).href + `?r=${Date.now()}`);
  const applied = [];
  const ctx = {
    tools: { register: () => () => {} },
    on: () => () => {},
    inject: () => {},
    plugin: (mod) => {
      applied.push(mod.BOOTSTRAP_VERSION);
      return { dispose: () => {} };
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  const dispose = await kernel.run(ctx);
  try {
    const before = applied.length;
    await writeFile(join(ledger, 'reload.request'), `manual-${Date.now()}`, 'utf8');

    const start = Date.now();
    while (Date.now() - start < 3000 && applied.length === before) await sleep(50);
    assert.ok(applied.length > before, '写 reload.request 后应发生一次重挂');
  } finally {
    dispose();
    const rest = await readdir(ledger);
    assert.ok(rest.includes('reload.request'));
  }
});

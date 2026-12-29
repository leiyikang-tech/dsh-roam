/**
 * 新引导层必须从**自己的包**里找实现，而不是问内核启动时那个旧包。
 *
 * 真实故障（2026-12-29，运行时探针抓到）：
 *   引导层 0.1.22 已挂上（bootDir 在 0.1.22），impl.dir 却还是 0.1.21 ——
 *   因为 PLUGIN_DIR 取了 globalThis.__dshRoamStub.dir（内核启动时的包），
 *   于是"装了新版、跑的还是旧代码"，而且看起来一切正常。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BOOT_SOURCE = join(import.meta.dirname, '..', 'boot', 'v1.js');

async function makePackage(root, name, implVersion) {
  const dir = join(root, name, 'node_modules', '@local', 'dsh-roam');
  await mkdir(join(dir, 'boot'), { recursive: true });
  await mkdir(join(dir, 'impl'), { recursive: true });
  await copyFile(BOOT_SOURCE, join(dir, 'boot', 'v1.js'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@local/dsh-roam', version: implVersion }), 'utf8');
  await writeFile(
    join(dir, 'impl', 'v1.js'),
    `export const IMPL_VERSION = '${implVersion}';\nexport function apply() { return () => {}; }\n`,
    'utf8',
  );
  return dir;
}

const fakeCtx = () => ({
  tools: { register: () => () => {} },
  on: () => () => {},
  effect: (fn) => fn(),
  inject: () => {},
  logger: { info() {}, warn() {}, error() {} },
});

test('新引导层按自己所在的包找 impl，而不是 stub 里那个旧包', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-bootself-'));
  const oldPkg = await makePackage(root, 'old', '0.1.21');
  const newPkg = await makePackage(root, 'new', '0.1.22');

  // 内核启动时装的是 old 包，stub 里记着它
  globalThis.__dshRoamStub = { dir: oldPkg, info: () => ({}) };
  // 但热挂上来的是 new 包的引导层
  const boot = await import(pathToFileURL(join(newPkg, 'boot', 'v1.js')).href + `?b=${Date.now()}`);
  await boot.apply(fakeCtx());

  const info = boot.implInfo();
  assert.equal(info.implVersion, '0.1.22', `应挂 new 包的实现，实际 ${info.implVersion}`);
  assert.ok(
    info.dir.toLowerCase().includes(join('new', 'node_modules').toLowerCase()),
    `impl 目录应在 new 包里，实际 ${info.dir}`,
  );
  delete globalThis.__dshRoamStub;
});

test('引导层被搬到包外时（ROAM_BOOT_DIR 那种），才回落到 stub 的包目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'roam-bootout-'));
  const pkg = await makePackage(root, 'pkg', '0.1.22');
  const outside = join(root, 'outside-boot');
  await mkdir(outside, { recursive: true });
  await copyFile(BOOT_SOURCE, join(outside, 'v1.js'));

  globalThis.__dshRoamStub = { dir: pkg, info: () => ({}) };
  const boot = await import(pathToFileURL(join(outside, 'v1.js')).href + `?o=${Date.now()}`);
  await boot.apply(fakeCtx());

  const info = boot.implInfo();
  assert.equal(info.implVersion, '0.1.22');
  assert.ok(info.dir.toLowerCase().includes(join('pkg', 'node_modules').toLowerCase()), `应回落到 stub 的包，实际 ${info.dir}`);
  delete globalThis.__dshRoamStub;
});

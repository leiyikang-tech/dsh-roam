/**
 * DSH Desktop 的布局：`profiles/<name>/node_modules/@local/dsh-roam` 是个 junction，
 * 指向 `profiles/.generations/live/local+dsh-roam+<ver>+<hash>/node_modules/@local/dsh-roam`。
 *
 * 这条用例是 0.1.18 在本机实测时发现的真问题：generations 目录的祖先里没有 profile 的
 * node_modules，所以"往上找 node_modules/@local"永远解析不到 profile 那一层 →
 * 升级装上了、进程里还是旧的。修法是直接问 DSH_PROFILE_DIR。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, copyFile, symlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const KERNEL_SOURCE = join(import.meta.dirname, '..', 'kernel', 'k1.js');

async function makeGeneration(home, version) {
  const gen = `local+dsh-roam+${version}+deadbeef${version.replaceAll('.', '')}`;
  const dir = join(home, 'profiles', '.generations', 'live', gen, 'node_modules', '@local', 'dsh-roam');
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

async function pointProfile(home, profile, target) {
  const linkPath = join(home, 'profiles', profile, 'node_modules', '@local', 'dsh-roam');
  await mkdir(join(home, 'profiles', profile, 'node_modules', '@local'), { recursive: true });
  await rm(linkPath, { recursive: true, force: true });
  await symlink(target, linkPath, 'junction');
  return linkPath;
}

test('Desktop 生成目录布局：升级后能解析到新版本，并判定为 stale', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-gen-'));
  const profileDir = join(home, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });

  const v1 = await makeGeneration(home, '0.1.18');
  const v2 = await makeGeneration(home, '0.1.19');
  const linkPath = await pointProfile(home, 'desktop', v1);

  process.env.DSH_HOME = home;
  process.env.DSH_PROFILE_DIR = profileDir;
  delete process.env.ROAM_BOOT_DIR;
  delete process.env.ROAM_PLUGIN_DIR;

  const kernel = await import(pathToFileURL(join(linkPath, 'kernel', 'k1.js')).href + `?g=${Date.now()}`);

  const before = kernel.info();
  assert.equal(before.running, '0.1.18', `running 应为 0.1.18，实际 ${before.running}`);
  assert.equal(before.installed, '0.1.18');
  assert.equal(before.stale, false);

  await pointProfile(home, 'desktop', v2);

  const after = kernel.info();
  assert.equal(after.installed, '0.1.19', `升级后 installed 应为 0.1.19，实际 ${after.installed}`);
  assert.equal(after.running, '0.1.18');
  assert.equal(after.stale, true);
  assert.equal(await realpath(after.installedDir), await realpath(v2));
});

test('没有 DSH_PROFILE_DIR 时也能兜底扫 DSH_HOME/profiles', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-gen2-'));
  const profileDir = join(home, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  const v1 = await makeGeneration(home, '0.1.18');
  const linkPath = await pointProfile(home, 'desktop', v1);

  process.env.DSH_HOME = home;
  delete process.env.DSH_PROFILE_DIR;
  delete process.env.ROAM_BOOT_DIR;
  delete process.env.ROAM_PLUGIN_DIR;

  const kernel = await import(pathToFileURL(join(linkPath, 'kernel', 'k1.js')).href + `?g2=${Date.now()}`);
  const info = kernel.info();
  assert.equal(info.installed, '0.1.18', `兜底扫描应找到 0.1.18，实际 ${info.installed}`);
});

test('没见过的布局：locator.json 写一行就能指路（不用改内核、不用重启）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-gen3-'));
  const profileDir = join(home, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  const v1 = await makeGeneration(home, '0.1.18');
  const linkPath = await pointProfile(home, 'desktop', v1);

  // 一个"内核猜不到"的位置：假装插件被放在别处
  const weird = join(home, 'weird-layout', 'dsh-roam-0.1.20');
  await mkdir(join(weird, 'boot'), { recursive: true });
  await writeFile(join(weird, 'package.json'), JSON.stringify({ name: '@local/dsh-roam', version: '0.1.20' }), 'utf8');

  process.env.DSH_HOME = home;
  delete process.env.DSH_PROFILE_DIR;
  delete process.env.ROAM_BOOT_DIR;
  delete process.env.ROAM_PLUGIN_DIR;

  const kernel = await import(pathToFileURL(join(linkPath, 'kernel', 'k1.js')).href + `?g3=${Date.now()}`);
  assert.equal(kernel.info().installed, '0.1.18');

  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(
    join(home, 'roam-ledger', 'locator.json'),
    JSON.stringify({ packageDirs: [weird.replaceAll('\\', '/')] }),
    'utf8',
  );

  assert.equal(kernel.info().installed, '0.1.20', 'locator.json 指路后应立即生效（每次解析都读）');
  assert.equal(kernel.info().stale, true);
});

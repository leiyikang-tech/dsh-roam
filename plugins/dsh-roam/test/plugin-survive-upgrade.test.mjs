/**
 * 「插件活过一次 DSH 升级」这件事，要能查、能恢复，不能靠嘴上保证。
 *
 * 真实翻车：我删了宿主仍挂着的旧代际 → 激活失败 → 重启后登记被丢、代际被回收 → 插件没了。
 * 所以这里用假 harness 把四种坏情况都造出来，钉住工具的判断：
 *   1) 代际目录不在（没装/被回收）
 *   2) desired.json 里没登记（重启不会加载）
 *   3) 引擎版本不兼容（装了也会被拒）
 *   4) 包版本与 impl 常量不一致（挂半截）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const tool = join(repo, 'tools', 'plugin-survive-upgrade.mjs');

function fakeHarness({ registered = true, dirExists = true, pluginVersion = '0.1.56', implVersion = '0.1.56', tgz = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'roam-survive-'));
  const genName = 'local+dsh-roam+0.1.56+abcd';
  const genDir = join(home, 'profiles', '.generations', 'live', genName);
  const pkgDir = join(genDir, 'node_modules', '@local', 'dsh-roam');
  mkdirSync(join(home, 'roam-ledger'), { recursive: true });
  mkdirSync(join(home, 'dsh-runtimes', 'dsh-primary-runtime'), { recursive: true });
  // 即使代际目录不造，.generations 这一层也要存在（desired.json 要写进去）
  mkdirSync(join(home, 'profiles', '.generations'), { recursive: true });
  writeFileSync(join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'runtime.json'), JSON.stringify({ desktopVersion: '0.14.1' }));
  if (dirExists) {
    mkdirSync(join(pkgDir, 'impl'), { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@local/dsh-roam', version: pluginVersion, engines: { dsh: '>=0.2.2-0 <2.0.0-0' } }));
    writeFileSync(join(pkgDir, 'impl', 'v1.js'), `export const IMPL_VERSION = '${implVersion}';`);
  }
  writeFileSync(join(home, 'roam-ledger', 'locator.json'), JSON.stringify({ packageDir: pkgDir.replace(/\\/g, '/') }));
  writeFileSync(join(home, 'profiles', '.generations', 'desired.json'), JSON.stringify(registered ? { plugins: [genName] } : { plugins: [] }));

  const distRoot = mkdtempSync(join(tmpdir(), 'roam-survive-dist-'));
  mkdirSync(join(distRoot, 'dist'), { recursive: true });
  if (tgz) writeFileSync(join(distRoot, 'dist', 'local-dsh-roam-0.1.56.tgz'), 'tgz');
  return { home, distRoot, pkgDir, genName };
}

const run = (env, args = []) => {
  try {
    const stdout = execFileSync(process.execPath, [tool, ...args], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HARNESS_HOME: env.home, ROAM_REPO: env.distRoot },
    });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? '') };
  }
};

const cleanup = (env) => {
  rmSync(env.home, { recursive: true, force: true });
  rmSync(env.distRoot, { recursive: true, force: true });
};

test('一切正常：退出码 0，并且说清"插件在、登记在"', () => {
  const env = fakeHarness();
  try {
    const result = run(env, ['--dsh-version', '0.2.2-rc.5']);
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /插件在，版本对，登记在/);
  } finally {
    cleanup(env);
  }
});

test('代际目录不在：退出码 2，明确指出被回收/没装上', () => {
  const env = fakeHarness({ dirExists: false });
  try {
    const result = run(env, ['--dsh-version', '0.2.2-rc.5']);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, /代际目录不存在/);
    assert.match(result.stdout, /install_bundle/);
  } finally {
    cleanup(env);
  }
});

test('没登记：退出码 2，提示"重启也不会加载"', () => {
  const env = fakeHarness({ registered: false });
  try {
    const result = run(env, ['--dsh-version', '0.2.2-rc.5']);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, /没登记/);
  } finally {
    cleanup(env);
  }
});

test('引擎不兼容：退出码 2，把版本号和范围都打出来', () => {
  const env = fakeHarness();
  try {
    const result = run(env, ['--dsh-version', '9.9.9']);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, /版本不兼容|已达到上限/);
  } finally {
    cleanup(env);
  }
});

test('版本挂半截：包 0.1.56 但 impl 是 0.1.55，要报出来', () => {
  const env = fakeHarness({ pluginVersion: '0.1.56', implVersion: '0.1.55' });
  try {
    const result = run(env, ['--dsh-version', '0.2.2-rc.5']);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stdout, /版本不一致/);
  } finally {
    cleanup(env);
  }
});

test('--snapshot 会落一份可核对的记录（含安装包与 SHA256）', () => {
  const env = fakeHarness();
  try {
    const snapshot = run(env, ['--snapshot']);
    assert.equal(snapshot.code, 0, snapshot.stdout);
    const saved = JSON.parse(readFileSync(join(env.home, 'roam-ledger', 'plugin-state.json'), 'utf8'));
    assert.equal(saved.pluginVersion, '0.1.56');
    assert.ok(saved.tgz?.path, '要记下安装包路径');
    assert.match(String(saved.tgz?.sha256), /^[0-9A-F]{64}$/, '要记下 SHA256');
    // 记完之后核对，应当能对上升级前的版本
    const verify = run(env, ['--dsh-version', '0.2.2-rc.5']);
    assert.match(verify.stdout, /升级前记录/);
  } finally {
    cleanup(env);
  }
});

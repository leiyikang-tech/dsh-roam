/**
 * 清理工具的安全线：删代际这事出过一次事（删掉正在用的那个，挂载断了、安装回滚）。
 *
 * 所以这里只钉三件事：
 *   1) 默认 dry-run，什么都不删
 *   2) 活动代际（locator 指向的）永远不在待删名单里
 *   3) 读不出活动代际时，宁可一个都不删
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const tool = join(repo, 'tools', 'prune-generations.mjs');

/** 造一个假 harness：一个活动代际 + 若干旧代际 + 一个旧安装包 */
function fakeHarness({ withLocator = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'roam-prune-'));
  const genRoot = join(home, 'profiles', '.generations', 'live');
  const active = 'local+dsh-roam+0.1.55+aaaa';
  const old = 'local+dsh-roam+0.1.54+bbbb';
  for (const name of [active, old]) mkdirSync(join(genRoot, name), { recursive: true });
  mkdirSync(join(home, 'roam-ledger'), { recursive: true });
  if (withLocator) {
    writeFileSync(
      join(home, 'roam-ledger', 'locator.json'),
      JSON.stringify({ packageDir: `${join(genRoot, active, 'node_modules', '@local', 'dsh-roam').replace(/\\/g, '/')}` }),
      'utf8',
    );
  }
  const dist = mkdtempSync(join(tmpdir(), 'roam-dist-'));
  mkdirSync(join(dist, 'dist'), { recursive: true });
  writeFileSync(join(dist, 'dist', 'local-dsh-roam-0.1.55.tgz'), 'new', 'utf8');
  writeFileSync(join(dist, 'dist', 'local-dsh-roam-0.1.40.tgz'), 'old', 'utf8');
  return { home, genRoot, dist, active, old };
}

const run = (env, args = []) =>
  execFileSync(process.execPath, [tool, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HARNESS_HOME: env.home, ROAM_DIST_DIR: env.dist },
  });

test('dry-run：一个都不删，但把活动代际排除在名单外', () => {
  const env = fakeHarness();
  try {
    const output = run(env, ['--keep', '0', '--fresh-hours', '0']);
    assert.match(output, /dry-run/);
    const candidateBlock = output.split('待清理')[1] ?? ''; // 只看名单，不看开头的“活动代际：…”那行
    assert.ok(!candidateBlock.includes(env.active), `活动代际不该出现在待删名单：\n${output}`);
    assert.ok(output.includes(env.old), `旧代际应当被列出：\n${output}`);
    assert.ok(existsSync(join(env.genRoot, env.old)), 'dry-run 不许真删');
    assert.ok(existsSync(join(env.genRoot, env.active)), '活动代际必须还在');
  } finally {
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.dist, { recursive: true, force: true });
  }
});

test('--apply：删旧代际与旧包，活动代际与最新包留着', () => {
  const env = fakeHarness();
  try {
    run(env, ['--apply', '--keep', '0', '--fresh-hours', '0']);
    assert.ok(!existsSync(join(env.genRoot, env.old)), '旧代际应当被删');
    assert.ok(existsSync(join(env.genRoot, env.active)), '活动代际不许被删');
    assert.ok(existsSync(join(env.dist, 'dist', 'local-dsh-roam-0.1.55.tgz')), '最新包要留着');
    assert.ok(!existsSync(join(env.dist, 'dist', 'local-dsh-roam-0.1.40.tgz')), '旧包应当被删');
  } finally {
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.dist, { recursive: true, force: true });
  }
});

test('读不出活动代际时：一个都不删（宁可留着也不冒险）', () => {
  const env = fakeHarness({ withLocator: false });
  try {
    const output = run(env, ['--apply', '--keep', '0', '--fresh-hours', '0']);
    assert.match(output, /没读出来|没有可清理/);
    assert.equal(readdirSync(env.genRoot).length, 2, '两个代际都该还在');
  } finally {
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.dist, { recursive: true, force: true });
  }
});

test('默认策略保守：刚建的代际不动（宿主可能还挂着它）', () => {
  const env = fakeHarness();
  try {
    const output = run(env); // 默认 --keep 3 --fresh-hours 24
    assert.match(output, /保留：活动代际/);
    assert.match(output, /没有可清理/);
    assert.ok(existsSync(join(env.genRoot, env.old)), '24 小时内建的代际不许删');
  } finally {
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.dist, { recursive: true, force: true });
  }
});

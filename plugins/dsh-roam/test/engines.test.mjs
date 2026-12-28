/**
 * 适配范围自检：把"哪些 DSH 版本能装"变成可执行断言，而不是文档里的一句话。
 *
 * 判定逻辑**照抄 DSH 宿主**（app.asar 里的 `inferPluginRuntimeCompatibility`
 * + `satisfiesRange` / `satisfiesComparator`）。抄它的意义在于：
 * 我们声明的范围必须按宿主的算法解释，而不是按 npm 的完整 semver 语义解释——
 * 两者不一致的地方正是"以为能装、实际被拒"的来源。
 *
 * 宿主算法要点（1.2.41 实测代码）：
 *   - 有 engines.dsh 时**只用它**判定，peerDependencies 被忽略；
 *   - 没有 engines.dsh 才回退到 @deepseek-ai/dsh* 的 peer 范围；
 *   - `workspace:` 出现在 engines.dsh 里 = 不兼容；
 *   - engines 不是对象、或 engines.dsh 不是字符串 → 整个包被拒；
 *   - 范围只支持 `||` 分隔、空格 AND、`^ ~ >= > <= < =` 和裸版本，
 *     **不支持** `1.2.x` 这类通配（`*`/`x`/`X` 单独出现除外）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, '..');
const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));

// ---- DSH 宿主算法的等价实现（改这里等于改契约，注释里标了出处）----

function parseSemver(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(text ?? '').trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? '' };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return NaN;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

function satisfiesComparator(versionStr, comparator) {
  const comp = comparator.trim();
  if (!comp || comp === '*' || comp === 'x' || comp === 'X') return true;
  const v = parseSemver(versionStr);
  if (!v) return false;

  if (comp.startsWith('^')) {
    const target = comp.slice(1).trim();
    const t = parseSemver(target);
    if (!t) return false;
    if (v.prerelease) {
      if (!t.prerelease || v.major !== t.major || v.minor !== t.minor || v.patch !== t.patch) return false;
    }
    if (compareSemver(versionStr, target) < 0) return false;
    if (t.major > 0) return v.major === t.major;
    if (t.minor > 0) return v.major === 0 && v.minor === t.minor;
    return v.major === 0 && v.minor === 0 && v.patch === t.patch;
  }
  if (comp.startsWith('~')) {
    const target = comp.slice(1).trim();
    const t = parseSemver(target);
    if (!t) return false;
    if (v.prerelease) {
      if (!t.prerelease || v.major !== t.major || v.minor !== t.minor || v.patch !== t.patch) return false;
    }
    if (compareSemver(versionStr, target) < 0) return false;
    return v.major === t.major && v.minor === t.minor;
  }
  if (comp.startsWith('>=')) return compareSemver(versionStr, comp.slice(2).trim()) >= 0;
  if (comp.startsWith('<=')) return compareSemver(versionStr, comp.slice(2).trim()) <= 0;
  if (comp.startsWith('>')) return compareSemver(versionStr, comp.slice(1).trim()) > 0;
  if (comp.startsWith('<')) return compareSemver(versionStr, comp.slice(1).trim()) < 0;
  if (comp.startsWith('=')) return compareSemver(versionStr, comp.slice(1).trim()) === 0;
  return compareSemver(versionStr, comp) === 0;
}

function satisfiesRange(versionStr, range) {
  if (!range || String(range).trim() === '*' || String(range).trim() === '') return true;
  const alternatives = String(range).split('||').map((alt) => alt.trim()).filter(Boolean);
  if (alternatives.length === 0) return true;
  return alternatives.some((alt) => alt.split(/\s+/).filter(Boolean).every((part) => satisfiesComparator(versionStr, part)));
}

/** 宿主如何判定一个清单能否装在这个运行时版本上 */
function inferPluginRuntimeCompatibility(manifest, runtimeVersion) {
  const engines = manifest.engines;
  if (engines !== undefined && (engines === null || typeof engines !== 'object' || Array.isArray(engines))) {
    return { isCompatible: false, reason: 'engines 不是对象，清单不可读' };
  }
  const engineRange = engines?.dsh;
  if (engineRange !== undefined) {
    if (typeof engineRange !== 'string') {
      return { isCompatible: false, reason: 'engines.dsh 不是字符串，清单不可读' };
    }
    if (engineRange.includes('workspace:')) {
      return { isCompatible: false, reason: 'digest: workspace: 在 engines.dsh 中不兼容' };
    }
    if (!satisfiesRange(runtimeVersion, engineRange)) {
      return { isCompatible: false, reason: `Requires DSH (${engineRange}), incompatible with runtime ${runtimeVersion}` };
    }
    return { isCompatible: true, rule: 'engines.dsh' };
  }

  // 没有 engines.dsh 才看 peer
  for (const [peerPkg, peerRange] of Object.entries(manifest.peerDependencies ?? {})) {
    if (peerPkg.startsWith('@deepseek-ai/') && peerPkg !== '@deepseek-ai/cordis') {
      if (peerRange && !satisfiesRange(runtimeVersion, peerRange)) {
        return { isCompatible: false, reason: `Declares peer ${peerPkg} (${peerRange})` };
      }
    }
  }
  return { isCompatible: true, rule: 'peerDependencies' };
}

// ---- 对插件自身清单的断言 ----

test('清单结构：engines 是对象，engines.dsh 是字符串且不是 workspace:', () => {
  assert.equal(typeof pkg.engines, 'object');
  assert.equal(typeof pkg.engines.dsh, 'string');
  assert.ok(!pkg.engines.dsh.includes('workspace:'), 'engines.dsh 里出现 workspace: 会被宿主直接判为不兼容');
  assert.equal(typeof pkg.engines.node, 'string');
});

test('内核里的 SUPPORTED_DSH 与 package.json 的 engines.dsh 必须一致', async () => {
  const kernel = await import('../kernel/k1.js');
  assert.equal(kernel.SUPPORTED_DSH, pkg.engines.dsh, '两处说法不一致时，装得上但运行期探测会报错');
});

test('版本矩阵：哪些 DSH 能装、哪些被拒（按宿主算法）', () => {
  const cases = [
    ['0.2.1-rc.5', false, '低于 0.2.2'],
    ['0.2.2-rc.5', true, 'npm 发行线起点（ADR-001 记的就是这一版）'],
    ['0.2.3-alpha.4', true, '0.2.x 后续一律放行'],
    ['0.3.0-rc.1', true, '0.3 线'],
    ['0.3.0-rc.5', true, '0.3 线最新 rc'],
    ['0.4.0-alpha.3', true, '0.4 线预发布'],
    ['0.4.0-rc.1', true, '0.4 线最新'],
    ['1.2.41', true, 'Desktop 发行线（app.asar 实测的这一版）'],
    ['1.99.0', true, 'Desktop 1.x 后续'],
    ['2.0.0', false, '大版本上限之外'],
    ['2.0.0-rc.1', false, '2.x 预发布也必须拒——所以上限写成 <2.0.0-0'],
    ['1.2.40', true, '单段范围无法排除 1.2.41 之前的 1.x：承认可装，但未核验'],
    ['1.2.41-rc.1', true, '同上，1.x 预发布也在范围内'],
    ['0.1.7-rc.2', false, '0.2.2 之前的老版本'],
  ];

  for (const [version, expected, why] of cases) {
    const result = inferPluginRuntimeCompatibility(pkg, version);
    assert.equal(
      result.isCompatible,
      expected,
      `DSH ${version} 应当${expected ? '能装' : '被拒'}（${why}），实际 ${JSON.stringify(result)}`,
    );
    assert.equal(result.rule ?? 'engines.dsh', 'engines.dsh', '有 engines.dsh 时不该回退到 peer 规则');
  }
});

test('宿主算法的边界：这些写法宿主不认识，不能用在范围里', () => {
  // 记录宿主的真实能力，避免有人把范围改写成"看起来更宽松"的写法
  assert.equal(satisfiesRange('1.5.0', '1.x'), false, '宿主不支持 1.x 通配');
  assert.equal(satisfiesRange('1.5.0', '*'), true);
  assert.equal(satisfiesRange('1.5.0', '>=1.2.41 <2.0.0 || >=3.0.0'), true, '支持 ||');
  assert.equal(satisfiesRange('2.5.0', '>=1.2.41 <2.0.0'), false);
  assert.equal(satisfiesRange('1.2.41', '^1.2.41'), true, '^ 在 major>0 时等价于同 major');
  assert.equal(satisfiesRange('2.0.0', '^1.2.41'), false);
});

test('缺 engines.dsh 时会回退到 peer 规则（我们不该退回去）', () => {
  const withoutEngine = { ...pkg, engines: { node: pkg.engines.node } };
  const ok = inferPluginRuntimeCompatibility(withoutEngine, '3.0.0');
  assert.equal(ok.rule, 'peerDependencies', '没有 engines.dsh 时宿主只看 peer，此时任何版本都能装');
  assert.equal(ok.isCompatible, true, '这正是我们加 engines.dsh 的原因');

  const withPeer = { ...withoutEngine, peerDependencies: { '@deepseek-ai/dsh': '>=1.2.41 <2.0.0' } };
  assert.equal(inferPluginRuntimeCompatibility(withPeer, '2.0.0').isCompatible, false);
});

test('engines 写成非对象会被整包拒绝（比版本不符更严重）', () => {
  assert.equal(inferPluginRuntimeCompatibility({ engines: '>=1.2.41' }, '1.2.41').isCompatible, false);
  assert.equal(inferPluginRuntimeCompatibility({ engines: { dsh: 1 } }, '1.2.41').isCompatible, false);
});

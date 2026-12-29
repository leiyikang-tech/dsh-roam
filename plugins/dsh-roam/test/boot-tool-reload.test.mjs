/**
 * 工具热更新的关键回归：**宿主只认第一次注册的包装**。
 *
 * 真实事故（2026-12-29）：改 impl 后路由生效了，工具却还是旧的——
 * `roam_diagnostics` 一直返回老结构，新加的字段怎么都出不来。
 * 根因：工具包装在"首次挂载"时注册到宿主；内核因引导层文件变化重挂时 import 的是
 * **新的模块实例**，模块级的 `current` / `mountedContexts` 都是空的：
 *   - 旧包装继续读旧实例的 current（工具停在旧实现）
 *   - 新实例以为自己是首挂，重复注册工具/钩子
 * 修法：`current` 与 `mountedContexts` 都放 globalThis，且 current 原地更新。
 *
 * 这个用例模拟：实例 A 首次挂载（工具打包进宿主）→ 实例 B 用新实现重挂 →
 * 调用宿主手上那个**A 注册的包装**，必须执行 B 的实现。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const implWith = (marker) => `export const IMPL_VERSION = '${marker}';
export function apply(ctx) {
  ctx.tools.register({
    name: 'roam_probe',
    description: 'probe',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' } },
    run: async () => ({ marker: '${marker}' }),
  });
  return () => {};
}
`;

test('内核重挂后，宿主手上的旧工具包装执行新实现', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'roam-tool-reload-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  process.env.ROAM_IMPL_DIR = implDir;
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-tool-reload-home-'));

  // 宿主：工具按名字注册一次，之后同名再注册直接忽略（和真实宿主一样）
  const hostTools = new Map();
  const ctx = {
    tools: {
      register(definition) {
        if (!hostTools.has(definition.name)) hostTools.set(definition.name, definition);
        return () => {};
      },
    },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  };

  // 全局活体是跨用例共享的，先清干净
  delete globalThis.__dshRoamRuntime;
  delete globalThis.__dshRoamMountState;
  delete globalThis.__dshRoamHttpHost;
  delete globalThis.__dshRoamBootstrap;

  await writeFile(join(implDir, 'v1.js'), implWith('A'), 'utf8');
  const bootUrl = pathToFileURL(join(import.meta.dirname, '..', 'boot', 'v1.js')).href;
  const first = await import(`${bootUrl}?toolreload=1`);
  const disposeFirst = await first.apply(ctx);

  try {
    const wrapper = hostTools.get('roam_probe');
    assert.ok(wrapper, '首次挂载应把工具注册到宿主');
    assert.deepEqual(await wrapper.run({}, {}), { marker: 'A' });

    // 新实现 + 新模块实例（模拟内核重挂）
    await writeFile(join(implDir, 'v2.js'), implWith('B'), 'utf8');
    const second = await import(`${bootUrl}?toolreload=2`);
    const disposeSecond = await second.apply(ctx);
    try {
      assert.equal(hostTools.size, 1, `宿主上不该多出同名工具，实际 ${[...hostTools.keys()].join(',')}`);
      assert.deepEqual(
        await wrapper.run({}, {}),
        { marker: 'B' },
        '宿主手上的旧包装必须执行新实现（旧行为会停在 A）',
      );
    } finally {
      if (typeof disposeSecond === 'function') await disposeSecond();
    }
  } finally {
    if (typeof disposeFirst === 'function') await disposeFirst();
  }
});

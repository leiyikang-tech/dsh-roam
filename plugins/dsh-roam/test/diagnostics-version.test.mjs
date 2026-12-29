/**
 * 对方机器实测反馈（0.1.5 仍在跑）→ 0.1.16 的两处修复。
 *
 * 现场事实：装了 0.1.15，roam_diagnostics 仍报 implVersion 0.1.5、同一 pid、
 * 8 个工具、英文输出、A2A 失败分支还报 oneOf matched 0。全部是"旧代码还在进程里"。
 *
 * 根因（我认为是）：pnpm 每个版本一个真实目录，进程启动时 import 解析到 v0.1.5 的绝对路径；
 * 升级只改 node_modules 软链。内核原来每 2 秒只比对**旧目录**里 boot 文件的 sha1，
 * 旧目录永远不会变，所以永远不重挂。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

test('诊断输出里带 version 三件套：running / installed / stale', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-diag-'));
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(join(home, 'roam-ledger', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {} }));
  process.env.DSH_HOME = home;
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?v=${Date.now()}`);
  const tools = new Map();
  impl.apply({
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  });
  const result = await tools.get('roam_diagnostics').run({}, {});
  assert.ok(result.bundle?.version, `诊断应带 version 字段，实际 ${JSON.stringify(result.bundle)}`);
  assert.equal(typeof result.bundle.version.running, 'string');
  assert.equal(result.bundle.version.running.length > 0, true);
  // installed 需要内核 stub 才能拿到；没有 stub 时为 null（不硬编码）
  assert.ok(result.bundle.version.installed === null || typeof result.bundle.version.installed === 'string');
  assert.equal(result.bundle.version.stale, false);
});

test('没有内核 stub 时，诊断不会因为 version 字段崩掉', async () => {
  const home = await mkdtemp(join(tmpdir(), 'roam-diag2-'));
  await mkdir(join(home, 'roam-ledger'), { recursive: true });
  await writeFile(join(home, 'roam-ledger', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {} }));
  process.env.DSH_HOME = home;
  delete globalThis.__dshRoamStub;
  const impl = await import(pathToFileURL(join(import.meta.dirname, '..', 'impl', 'v1.js')).href + `?v2=${Date.now()}`);
  const tools = new Map();
  impl.apply({
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
  });
  const result = await tools.get('roam_diagnostics').run({}, {});
  assert.equal(result.bundle.version.installed, null);
  assert.equal(result.bundle.version.stale, false);
});

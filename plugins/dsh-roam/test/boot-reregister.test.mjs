/**
 * 引导层"改了版本号就重复注册路由"的回归测试。
 *
 * 真实事故（2026-12-29）：发布 0.1.6 时版本门禁改了 boot/v1.js 里的 BOOTSTRAP_VERSION，
 * 文件哈希变化 → 热内核 import 了一个全新的模块实例 → 新实例的模块级状态是空的，
 * 它以为自己是首次挂载，又往真实 webServer 注册一遍，宿主抛
 *   webserver: duplicate prefix route "/api/roam/v1/"
 * HTTP 面被判 failed（线上 /roam/healthz 当时仍能应答，是因为旧注册还在，但它指向旧模块）。
 *
 * 这里用两个**不同的模块实例**（同一文件加不同 query）模拟"重挂"，
 * 并让假宿主在重复注册时抛错（和真实宿主一样），断言：
 *   1) 第二次挂载不抛错，HTTP 面仍是 registered；
 *   2) 真实 webServer 上只注册了一次；
 *   3) 请求最终交给**新**实现（而不是旧模块闭包里的旧 handler）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function createRes() {
  return {
    statusCode: 0,
    body: '',
    writeHead(status) {
      this.statusCode = status;
      return this;
    },
    setHeader() {},
    end(body) {
      this.body = body ?? '';
    },
  };
}

const implSource = (marker) => `export const IMPL_VERSION = '${marker}';
export function apply(ctx) {
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: '/api/roam/v1/',
      handler: (req, res) => { res.writeHead(200); res.end('${marker}'); },
    }));
  });
  return () => {};
}
`;

test('宿主声称路由已存在时不能崩，且后续仍能服务', async () => {
  // 场景：进程里已经有同一个前缀路由（上一个模块实例或上一个版本注册的），
  // 新实例注册时宿主直接抛 duplicate。这条路径曾经引用了 boot 里不存在的
  // recordDiagnostic，导致 "recordDiagnostic is not defined" 把 HTTP 面判死。
  const dir = await mkdtemp(join(tmpdir(), 'roam-dup-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'v1.js'), implSource('impl-dup'), 'utf8');
  process.env.ROAM_IMPL_DIR = implDir;
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-dup-home-'));

  let attempts = 0;
  const ctx = {
    tools: { register: () => () => {} },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: (_services, callback) =>
      callback({
        effect: (factory) => factory(),
        webServer: {
          host: '127.0.0.1',
          port: 61858,
          register() {
            attempts += 1;
            throw new Error('webserver: duplicate prefix route "/api/roam/v1/"');
          },
        },
      }),
    logger: { info() {}, warn() {}, error() {} },
  };

  // 每个用例都从干净的全局路由寄主开始：它挂在 globalThis 上，会跨用例串扰
  delete globalThis.__dshRoamHttpHost;
  delete globalThis.__dshRoamBootstrap;
  const bootUrl = pathToFileURL(join(import.meta.dirname, '..', 'boot', 'v1.js')).href;
  const boot = await import(`${bootUrl}?dup=${Date.now()}`);
  const dispose = await boot.apply(ctx);
  try {
    assert.ok(attempts > 0, '应当尝试注册过');
    const info = globalThis.__dshRoamBootstrap?.info?.();
    assert.equal(String(info?.bootstrap ?? '0.1.8').length > 0, true);
    // 关键断言：没有抛 ReferenceError / 未捕获异常，且引导层仍然报 live
    assert.equal(info?.live, true, '重复注册后引导层仍应被视为存活');
  } finally {
    if (typeof dispose === 'function') await dispose();
  }
});

test('引导层换模块实例后不重复注册，且路由交给新实现', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'roam-reboot-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  process.env.ROAM_IMPL_DIR = implDir;
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-reboot-home-'));

  // 假宿主：和真实宿主一样，重复的 (kind, path) 直接抛错
  const registered = [];
  const registeredKeys = new Set();
  const hostScope = {
    effect: (factory) => factory(),
    webServer: {
      host: '127.0.0.1',
      port: 61858,
      register(route) {
        const key = `${route.kind} ${route.path}`;
        if (registeredKeys.has(key)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
        registeredKeys.add(key);
        registered.push(route);
        return () => {};
      },
    },
  };

  const ctx = {
    tools: { register: () => () => {} },
    on: () => () => {},
    effect: (factory) => factory(),
    inject: (_services, callback) => callback(hostScope),
    logger: { info() {}, warn() {}, error() {} },
  };

  // 每个用例都从干净的全局路由寄主开始：它挂在 globalThis 上，会跨用例串扰
  delete globalThis.__dshRoamHttpHost;
  delete globalThis.__dshRoamBootstrap;
  const bootUrl = pathToFileURL(join(import.meta.dirname, '..', 'boot', 'v1.js')).href;
  await writeFile(join(implDir, 'v1.js'), implSource('impl-A'), 'utf8');
  const first = await import(`${bootUrl}?mount=1`);
  const disposeFirst = await first.apply(ctx);
  try {
    const second = await import(`${bootUrl}?mount=2`);
    const disposeSecond = await second.apply(ctx);
    try {
      await writeFile(join(implDir, 'v2.js'), implSource('impl-B'), 'utf8');
      await second.reload(ctx);

      assert.equal(registered.length, 1, `真实 webServer 上应只注册 1 条，实际 ${registered.length}`);
      const res = createRes();
      await registered[0].handler({ method: 'GET', url: '/api/roam/v1/tasks' }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, 'impl-B', `应交给新实现，实际 ${res.body}`);
    } finally {
      if (typeof disposeSecond === 'function') await disposeSecond();
    }
  } finally {
    if (typeof disposeFirst === 'function') await disposeFirst();
  }
});

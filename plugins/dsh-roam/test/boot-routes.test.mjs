/**
 * 回归：宿主把 webServer 服务就绪得比"挂载"更晚时，路由仍然要能把请求交给实现。
 *
 * 真实事故（2026-12-28）：冷启动后 /roam/healthz 一直返回 400（空 body），
 * 直到下一次热升级才恢复 200。原因是引导层把 handler 在挂载时**快照**成
 * `current.http`——而实现的路由是在 inject 回调里注册的，服务此时还没就绪，
 * 快照拿到的是 null，请求打进来就抛异常，宿主回 400。
 * 对照事实：未知路径返回 404，说明路由确实注册上了，问题在 handler。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const implSource = `export const IMPL_VERSION = 'test-late';
export function apply(ctx) {
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: '/roam/healthz',
      handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    }));
  });
  return () => {};
}
`;

function createRes() {
  return {
    statusCode: 0,
    body: '',
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      if (headers) this.headers = headers;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body ?? '';
    },
  };
}

test('webServer 服务晚于挂载就绪时，路由仍能交给实现处理（不是 400）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'roam-late-inject-'));
  const implDir = join(dir, 'impl');
  await mkdir(implDir, { recursive: true });
  await writeFile(join(implDir, 'v1.js'), implSource, 'utf8');
  process.env.ROAM_IMPL_DIR = implDir;
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'roam-late-home-'));

  const registered = [];
  const ctx = {
    tools: { register: () => () => {} },
    on: () => () => {},
    effect: (factory) => factory(),
    // 关键：服务在下一个 tick 才就绪，模拟宿主启动期的真实顺序
    inject(services, callback) {
      setTimeout(() => {
        callback({
          effect: (factory) => factory(),
          webServer: {
            host: '127.0.0.1',
            port: 0,
            register(route) {
              registered.push(route);
              return () => {};
            },
          },
        });
      }, 0);
    },
    logger: { info() {}, warn() {}, error() {} },
  };

  const boot = await import(pathToFileURL(join(import.meta.dirname, '..', 'boot', 'v1.js')).href + `?late=${Date.now()}`);
  const dispose = await boot.apply(ctx);
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(registered.length, 1, '延迟注册的路由应当挂到真实 webServer 上');

    const res = createRes();
    await registered[0].handler({ method: 'GET', url: '/roam/healthz' }, res);
    assert.equal(res.statusCode, 200, '挂载后才注册的路由也要能被调用（旧实现这里是 400）');
    assert.equal(res.body, 'ok');
  } finally {
    if (typeof dispose === 'function') await dispose();
  }
});

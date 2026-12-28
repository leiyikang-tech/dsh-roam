/**
 * DSH Roam 插件入口：稳定的引导层。
 *
 * 宿主启动时只 import 这个文件一次，所以这里注册一次、之后再也不碰注册表：
 * 工具、守卫钩子、HTTP 路由都绑在一个"活体"（current）上，热升级只换 current，
 * 不重新注册任何东西——因此不会撞上"路由重复注册抛错""注册句柄是否可释放"这类差异。
 *
 * 实现（impl/v*.js）每 2 秒按 sha1 比对一次，变了就换：
 *   1. 环境变量 ROAM_IMPL_DIR
 *   2. <DSH_HOME>/roam-ledger/impl-dir.txt（内容是一行目录路径）
 *   3. <插件目录>/impl（按 v<数字>.js 取最大；current.json 可钉住）
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'dsh-roam';
export const inject = ['tools'];
export const BOOTSTRAP_VERSION = '0.1.5';

// 引导层可能被热加载到插件目录之外（ROAM_BOOT_DIR），插件根目录由 stub 通过 globalThis 告知，
// 兜底才用自己的上级目录。
const PLUGIN_DIR =
  globalThis.__dshRoamStub?.dir ?? dirname(dirname(fileURLToPath(import.meta.url)));
const POLL_MS = 2000;

/** 当前活着的实现：工具处理器 / 守卫 / HTTP 处理器 */
let current = { handlers: {}, guard: null, http: null, specs: new Map() };
/**
 * 最新一次成功挂载登记的路由表（模块级，供已注册的包装 handler 运行期查）。
 *
 * 为什么不能在包装里闭包捕获 captured：真实 webServer 只注册一次（之后走转发），
 * 闭包会永远指向第一次挂载的 captured——热升级后路由还跑旧实现。
 * 为什么不能在挂载时快照 handler：宿主可能晚于挂载才就绪 webServer 服务，
 * 那时 routes 还是空的，快照拿到 null，请求打进来直接 400。
 */
let liveRoutes = [];
let active = { ctx: null, file: null, hash: null, implVersion: null };
let pollTimer = null;
let reloading = false;
// 按 ctx 记账：同一个根 ctx 只真正注册一次（热升级走转发），换 ctx 才重新注册
const mountedContexts = new WeakSet();
/** 首次挂载拿到的真实 webServer 作用域（热升级时用它做只读影子） */
let realScope = null;

function implDir() {
  const fromEnv = process.env.ROAM_IMPL_DIR;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim());

  try {
    const home = process.env.DSH_HOME;
    if (home) {
      const pointer = readFileSync(join(home, 'roam-ledger', 'impl-dir.txt'), 'utf8').trim();
      if (pointer) return resolve(pointer);
    }
  } catch {
    // 没有指针文件就用插件自带实现
  }

  return join(PLUGIN_DIR, 'impl');
}

function pickImpl(dir) {
  let files = [];
  try {
    files = readdirSync(dir).filter((file) => /^v\d+\.js$/.test(file));
  } catch {
    return null;
  }
  if (files.length === 0) return null;

  try {
    const pointer = JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8'));
    if (pointer?.file && files.includes(pointer.file)) return join(dir, pointer.file);
  } catch {
    // 没有 current.json 就按版本号
  }

  files.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  return join(dir, files[files.length - 1]);
}

function hashOf(file) {
  try {
    return createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * 用一个捕获用的 ctx 调实现：实现的注册调用全部被记下来，不落到真实注册表。
 * 首次挂载时把"转发到 current"的包装注册进真实 ctx，之后只换 current。
 */
function captureCtx(realCtx, { forward }) {
  const captured = { tools: new Map(), hooks: [], routes: [], version: null };
  const proxy = {
    tools: {
      register(definition) {
        captured.tools.set(definition.name, definition);
        if (!forward) return () => {};
        const wrapped = {
          ...definition,
          // 关键：运行时按名字取当前实现，热升级后行为立刻变
          execute: (args, exec) => current.handlers[definition.name](args, exec),
          run: (args, exec) => current.handlers[definition.name](args, exec),
        };
        const off = realCtx.tools?.register?.(wrapped);
        return typeof off === 'function' ? off : () => {};
      },
    },
    on(event, handler) {
      captured.hooks.push({ event, handler });
      if (!forward || typeof realCtx.on !== 'function') return () => {};
      const off = realCtx.on(event, (exec, next) => (current.guard ? current.guard(exec, next) : next()));
      return typeof off === 'function' ? off : () => {};
    },
    inject(services, callback) {
      if (!forward || typeof realCtx.inject !== 'function') {
        // 捕获阶段（热升级）：用第一次拿到的真实 webServer 做一个"只读影子"，
        // 保留 host/port/getOrigin 等方法，只把 register 变成空操作——
        // 否则实现会以为端口是 0，或者重复注册路由直接抛错。
        const shadowTarget = realScope?.webServer;
        const shadow = shadowTarget
          ? new Proxy(shadowTarget, {
              get(target, prop) {
                if (prop === 'register') {
                  return (route) => {
                    captured.routes.push(route);
                    return () => {};
                  };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            })
          : {
              host: '127.0.0.1',
              port: 0,
              register(route) {
                captured.routes.push(route);
                return () => {};
              },
            };
        callback({ effect: (factory) => factory(), webServer: shadow });
        return;
      }
      realCtx.inject(services, (scope) => {
        realScope = scope;
        callback({
          effect: (factory) => factory(),
          webServer: {
            host: scope.webServer?.host,
            port: scope.webServer?.port,
            register(route) {
              captured.routes.push(route);
              const off = scope.webServer.register({
                ...route,
                // 运行期再查当前实现的路由表：宿主可能在 boot 之后才把 webServer 服务就绪，
                // 那时 captured.routes 还是空的——若在挂载时快照 handler，请求会打到 null。
                handler: (req, res) => {
                  const live = liveRoutes[0]?.handler;
                  if (typeof live === 'function') return live(req, res);
                  res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'Roam 实现尚未就绪。' } }));
                },
              });
              return typeof off === 'function' ? off : () => {};
            },
          },
        });
      });
    },
    effect(fn) {
      return typeof realCtx.effect === 'function' && forward ? realCtx.effect(fn) : fn();
    },
    logger: realCtx.logger ?? { info() {}, warn() {}, error() {} },
  };
  return { proxy, captured };
}

async function mount(ctx, { force = false } = {}) {
  const dir = implDir();
  const file = pickImpl(dir);
  if (!file) throw new Error(`实现目录里没有 v<数字>.js：${dir}`);

  const hash = hashOf(file);
  if (!force && active.ctx === ctx && active.hash === hash && active.file === file) return active;

  const forward = !mountedContexts.has(ctx);
  const { proxy, captured } = captureCtx(ctx, { forward });

  const mod = await import(`${pathToFileURL(file).href}?v=${hash}`);
  const dispose = (await mod.apply(proxy)) ?? null;

  const handlers = {};
  // 实现里可能给 run（tool() 包装前的原始函数）或直接给 execute；两者都认
  for (const [toolName, definition] of captured.tools) {
    handlers[toolName] = definition.run ?? definition.execute;
  }
  const guardHook = captured.hooks.find((hook) => hook.event === 'tools/pre-execute');

  // 只有成功挂载后才更新 liveRoutes：坏实现抛错时旧路由继续服务
  liveRoutes = captured.routes;
  current = {
    handlers,
    guard: guardHook ? guardHook.handler : null,
    specs: captured.tools,
  };
  // http 用 getter 而不是快照：宿主若在挂载之后才就绪 webServer 服务，
  // 路由会晚一步注册进来，快照会一直停在 null（表现为路由返回 400/503）。
  Object.defineProperty(current, 'http', {
    get: () => liveRoutes[0]?.handler ?? null,
    configurable: true,
  });
  mountedContexts.add(ctx);
  active = { ctx, file, hash, implVersion: mod.IMPL_VERSION ?? 'unknown' };
  if (typeof dispose === 'function') active.dispose = dispose;
  return active;
}

export async function reload(ctx) {
  if (reloading) return active;
  reloading = true;
  try {
    return await mount(ctx, { force: true });
  } finally {
    reloading = false;
  }
}

export function implInfo() {
  return {
    bootstrap: BOOTSTRAP_VERSION,
    dir: implDir(),
    file: active.file,
    hash: active.hash,
    implVersion: active.implVersion,
    live: active.hash !== null,
    tools: Object.keys(current.handlers),
    registered: mountedContexts.size > 0,
  };
}

export async function apply(ctx) {
  globalThis.__dshRoamBootstrap = { info: () => implInfo(), reload: () => reload(ctx) };

  try {
    await mount(ctx);
  } catch (error) {
    console.warn('[dsh-roam] 首次加载实现失败', error);
    throw error;
  }

  if (!pollTimer) {
    pollTimer = setInterval(() => {
      if (reloading) return;
      const file = pickImpl(implDir());
      if (!file) return;
      const hash = hashOf(file);
      if (hash && (hash !== active.hash || file !== active.file)) {
        reloading = true;
        mount(ctx)
          .catch((error) => console.warn('[dsh-roam] 热升级失败，继续用旧实现', error))
          .finally(() => {
            reloading = false;
          });
      }
    }, POLL_MS);
    pollTimer.unref?.();
  }

  return () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };
}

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
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'dsh-roam';
export const inject = ['tools'];
export const BOOTSTRAP_VERSION = '0.1.106';

// 包根目录：**优先用引导层自己所在的包**。
//
// 这里踩过一个很贵的坑：以前写成 `globalThis.__dshRoamStub?.dir ?? 自己的上级目录`，
// 而 stub.dir 是内核启动时那个包（0.1.21）。升级后新引导层（0.1.22）被热挂上来，
// 却按 stub 的旧路径去找 impl → 挂的还是旧实现，"装了新版、跑的还是旧代码"。
// 实测证据（运行时探针）：bootVersion 0.1.22、bootDir 在 0.1.22，impl.dir 却在 0.1.21。
//
// 规则：引导层在自己包里（有 package.json）就用自己；只有被搬到包外
// （ROAM_BOOT_DIR / locator.bootDir）时才问 stub。
const SELF_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const BOOT_INSIDE_PACKAGE = existsSync(join(SELF_DIR, 'package.json'));
const PLUGIN_DIR = BOOT_INSIDE_PACKAGE ? SELF_DIR : (globalThis.__dshRoamStub?.dir ?? SELF_DIR);
const POLL_MS = 2000;

/** 当前活着的实现：工具处理器 / 守卫 / HTTP 处理器 */
/**
 * 活体状态放 globalThis，原因与路由表相同：
 * 工具/守卫的包装只在**首次**挂载时注册到宿主；内核因引导层文件变化重挂时会产生新的模块实例，
 * 模块级的 current 就成了孤儿——旧包装还在读旧实例的 current，于是"impl 改了、工具没变"。
 * 放全局后，无论哪个实例挂载，所有包装都读同一个活体。
 */
const runtime = (globalThis.__dshRoamRuntime ??= { current: null });
if (!runtime.current || typeof runtime.current !== 'object') {
  runtime.current = { handlers: {}, guard: null, http: null, specs: new Map() };
}
const current = runtime.current;
/**
 * 最新一次成功挂载登记的路由表（运行期由已注册的包装 handler 查）。
 *
 * 为什么放 globalThis 而不是模块级：**改版本号就会改本文件的哈希**（BOOTSTRAP_VERSION 在里面），
 * 热内核随即 import 一个全新的模块实例——新实例的模块级变量是空的，它会以为自己是首次挂载，
 * 又往真实 webServer 注册一遍，宿主抛 `duplicate prefix route "/api/roam/v1/"`，
 * 整条 HTTP 面判定为 failed（2026-12-29 实测：发布 0.1.6 时线上就这么坏了一次）。
 * 寄主放全局后：新实例复用同一张表，旧包装的 handler 也能立刻看到新实现。
 */
const httpHost = (globalThis.__dshRoamHttpHost ??= { routes: [] });
// 这段必须是"修补"而不是"假设"：globalThis 上的对象可能由**旧版本模块**创建
// （0.1.7 早期只有 { registered, routes }，没有 keys），热升级后就带着残缺形状复用，
// 于是 keys.has 直接抛 "Cannot read properties of undefined (reading 'has')"。
// 教训：放全局的缓存状态必须做形状迁移，不能 ??= 完就当它是新的。
if (!Array.isArray(httpHost.routes)) httpHost.routes = [];
if (!(httpHost.keys instanceof Set)) httpHost.keys = new Set();
let liveRoutes = httpHost.routes;
let active = { ctx: null, file: null, hash: null, implVersion: null };
let pollTimer = null;
let reloading = false;
// 按 ctx 记账：同一个根 ctx 只真正注册一次（热升级走转发），换 ctx 才重新注册
// 同样是全局：内核重挂会产生新模块实例，模块级的 WeakSet 会误判"这是首次挂载"，
// 于是重复向宿主注册工具/钩子（宿主对同名注册要么抛错要么忽略，两种都难排查）。
const mountState = (globalThis.__dshRoamMountState ??= { contexts: new WeakSet() });
const mountedContexts = mountState.contexts;
/** 首次挂载拿到的真实 webServer 作用域（热升级时用它做只读影子） */
let realScope = null;

/**
 * 实现目录：默认是自己所在包的 impl/。
 *
 * 唯一允许的替换是**显式声明**——环境变量 ROAM_IMPL_DIR（测试与开发用）。
 * 删掉的是 impl-dir.txt 这种"隐式指针文件"：它制造过"半个进程在旧包、半个进程在工作区"
 * 的混合状态（本机曾同时是 0.1.5 内核 + 工作区实现），
 * 排查时看到的版本号是真的、跑的代码却是拼的。隐式状态比显式参数危险得多。
 */
function implDir() {
  const fromEnv = (process.env.ROAM_IMPL_DIR ?? '').trim();
  if (fromEnv) return resolve(fromEnv);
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
              // 按 (kind, path) 去重：新模块实例（改版本号触发的重挂）不该重复注册，
              // 但也不能"注册过一条就不再注册后面的"——每条路由各自判断。
              const key = `${route.kind} ${route.path}`;
              if (httpHost.keys.has(key)) return () => {};
              try {
                const off = scope.webServer.register({
                  ...route,
                  // 运行期查全局路由表：宿主可能晚于挂载才就绪 webServer；
                  // 而且包装一旦注册就跟着进程活，读全局才能一直指向最新实现。
                  handler: (req, res) => {
                    const live = httpHost.routes[0]?.handler;
                    if (typeof live === 'function') return live(req, res);
                    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'Roam 实现尚未就绪。' } }));
                  },
                });
                httpHost.keys.add(key);
                return typeof off === 'function' ? off : () => {};
              } catch (error) {
                // 宿主说"重复前缀路由"：说明真实路由已经在了（可能是上一个模块实例注册的）。
                // 不能因此把整条 HTTP 面判死——记下 key 继续用共享路由表。
                const message = String(error?.message ?? error);
                if (/duplicate/i.test(message)) {
                  httpHost.keys.add(key);
                  console.warn('[dsh-roam] 路由已存在，沿用先前注册：', message);
                  return () => {};
                }
                throw error;
              }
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

  // 只有成功挂载后才换表：坏实现抛错时旧路由继续服务。
  // 指向 captured.routes **同一个数组**（不是复制）：宿主可能晚于挂载才就绪 webServer，
  // 那时实现的路由才 push 进来，复制会漏掉它们（boot-routes 测试就是盯这个）。
  httpHost.routes = captured.routes;
  liveRoutes = httpHost.routes;
  // 原地更新同一个对象：换引用会让"第一次挂载注册的包装"继续指向旧对象。
  current.handlers = handlers;
  current.guard = guardHook ? guardHook.handler : null;
  current.specs = captured.tools;
  // http 用 getter 而不是快照：宿主若在挂载之后才就绪 webServer 服务，
  // 路由会晚一步注册进来，快照会一直停在 null（表现为路由返回 400/503）。
  Object.defineProperty(current, 'http', {
    get: () => httpHost.routes[0]?.handler ?? null,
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

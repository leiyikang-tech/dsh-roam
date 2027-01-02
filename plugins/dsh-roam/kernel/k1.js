/**
 * 热内核：插件里所有"策略"都在这一层，改它 2 秒生效，不需要重启宿主。
 *
 * 职责：
 *   1. 每 2 秒比对引导层文件（boot/v*.js）的 sha1，变了就把旧子插件 dispose 掉再挂新的；
 *   2. 新引导层挂不上就回滚到上一份，绝不让插件消失；
 *   3. 暴露 info() / reload() 给诊断与人工干预。
 *
 * 不做的事：注册工具/路由/钩子（那是引导层的活），执行业务逻辑（那是 impl 的活）。
 */
import { readdirSync, readFileSync, realpathSync, watch } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const KERNEL_VERSION = '0.1.109';

/**
 * 适配的 DSH 版本范围（与 package.json 的 `engines.dsh` 一致）。
 *
 * 依据不是"猜"：Desktop 1.2.41（app.asar sha256 51841695…）给了五条 seam 的实测证据，
 * npm 发行线的 0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.1 由 tools/dsh-matrix.mjs 逐版安装验证。
 * 范围写宽没有意义——入口契约（name/inject/apply）或 ctx.plugin / ctx.tools.register
 * 一旦变形，热升级链会直接断。两条版本线并存：Desktop 走 1.x，npm CLI 走 0.x。
 *
 * 放在热内核而不是 index.js：契约探测不该让"换宿主适配"变成一次强制重启。
 */
export const SUPPORTED_DSH = '>=0.2.2-0 <2.0.0-0';

/**
 * 启动期契约探测。探的是**能力**而不是版本号：拿不到宿主版本时，能力仍在就还能跑。
 *
 * 硬要求只有 ctx.tools.register（没有它插件没有任何可做的事）；
 * 其余缺失按降级处理——内核本来就按能力分支，静默降级比装不上更难查。
 */
export function assertHostContract(ctx) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
    throw new Error(
      `[dsh-roam] 当前 DSH 缺少 ctx.tools.register，插件无法挂载。` +
        `适配范围 ${SUPPORTED_DSH}（已核验 Desktop 1.2.41 与 npm 0.2.2/0.3.0/0.4.0），` +
        `请对照 docs/dsh-plugin.md 的适配矩阵。`,
    );
  }

  const degraded = [];
  if (typeof ctx?.inject !== 'function') degraded.push('ctx.inject → 无 HTTP 面/面板');
  if (typeof ctx?.on !== 'function') degraded.push('ctx.on → 无生命周期钩子');
  if (typeof ctx?.plugin !== 'function') degraded.push('ctx.plugin → 热升级退化为直接 apply');

  if (degraded.length > 0) {
    ctx?.logger?.warn?.(`[dsh-roam] 宿主能力不全，以下功能降级：${degraded.join('；')}`);
  }
  return degraded;
}


let fiber = null;
let loaded = { file: null, hash: null, version: null };
let loadedMod = null;
let timer = null;
let busy = false;
let rootCtx = null;
// 注意：这个值是"当前进程加载时"的包目录。升级后它就指向旧版本目录（pnpm 每个版本一个真实目录），
// 所以不能拿它当驻留目录用——每次轮询都要重新解析一次"现在装的是哪个目录"。
let pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
let boundProfileDir = null;

/**
 * 重新解析"磁盘上现在装的是哪个包目录"。
 *
 * 为什么必需：pnpm 把每个版本放在 `node_modules/.pnpm/@local+dsh-roam@<ver>/...`，
 * `node_modules/@local/dsh-roam` 只是个软链。进程启动时 import 解析到真实目录 v0.1.5，
 * 升级后软链指向 v0.1.15，但**已解析的路径不会变**——只盯旧目录的 sha1，
 * 结果是"装完了、也重启浏览器了，进程里还是旧代码"。用户看到的就是 English 输出 + 8 个工具。
 */
/**
 * 用户/运维可以写 `<DSH_HOME>/roam-ledger/locator.json` 覆盖"去哪找装好的包"。
 *
 * 存在的理由很具体：内核是启动期加载的，改它必须重启；而"这个环境把包放在哪"
 * 恰恰是最容易出新花样的东西（pnpm / Desktop generations / 以后谁知道）。
 * 所以把这一类**布局知识**从代码搬到数据：下次遇到没见过的布局，写个文件就行，
 * 不用改内核、不用重启。
 *
 * 形如：{ "packageDirs": ["D:/some/layout/node_modules/@local/dsh-roam"] }
 */
/**
 * 只有一条约定：**包在 profile 的 node_modules 里**。
 *
 *   <DSH_PROFILE_DIR>/node_modules/@local/dsh-roam
 *
 * 宿主本来就会告诉我们 DSH_PROFILE_DIR，所以不需要"猜布局"：
 * 不需要往上找祖先、不需要扫 profiles、不需要认出 pnpm 的 .pnpm 目录。
 * 升级时插件管理器重指的就是这个入口（Desktop 是 junction → generations/live，
 * pnpm 是 symlink → .pnpm/...），realpath 一下就是新目录。
 *
 * 唯一的两级覆盖，给开发和外星布局用：
 *   1. ROAM_PLUGIN_DIR 环境变量
 *   2. <DSH_HOME>/roam-ledger/locator.json 里的 packageDir
 * 覆盖是**显式声明**，不是启发式猜测——所以它不会随环境变化而失效。
 */
function overrideDir() {
  const fromEnv = (process.env.ROAM_PLUGIN_DIR ?? '').trim();
  if (fromEnv) return fromEnv;
  try {
    const home = process.env.DSH_HOME;
    if (home) {
      const raw = readFileSync(join(home, 'roam-ledger', 'locator.json'), 'utf8').replace(/^\uFEFF/, '');
      const dir = JSON.parse(raw)?.packageDir;
      if (typeof dir === 'string' && dir.trim()) return dir.trim();
    }
  } catch {
    // 没配就是没配
  }
  return '';
}

/**
 * 反查"我这个进程属于哪个 profile"。
 *
 * 为什么要反查：宿主进程里 **没有** DSH_PROFILE_DIR（实测 pid 81036 的探针显示该变量为 null，
 * 只有 DSH_HOME）——环境变量是宿主给工具子进程注入的，插件进程看不到。
 * 所以启动时用"谁的 node_modules 解析结果等于我自己的目录"来认定，认定一次就记住。
 * 升级之后这个 profile 的入口会被重指，再用它去解析就能跟到新目录。
 */
function findProfileDir(ownDir) {
  const home = (process.env.DSH_HOME ?? '').trim();
  if (!home) return null;
  let names = [];
  try {
    names = readdirSync(join(home, 'profiles'));
  } catch {
    return null;
  }
  let own = ownDir;
  try {
    own = realpathSync(ownDir);
  } catch {
    // 用原值
  }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const dir = join(home, 'profiles', name);
    try {
      if (realpathSync(join(dir, 'node_modules', '@local', 'dsh-roam')) === own) return dir;
    } catch {
      // 下一个 profile
    }
  }
  return null;
}

/** 绑定一次，之后一直用；绑定失败就退回环境变量/自身目录 */
function ensureProfileDir() {
  if (boundProfileDir) return boundProfileDir;
  const fromEnv = (process.env.DSH_PROFILE_DIR ?? '').trim();
  if (fromEnv) {
    boundProfileDir = fromEnv;
    return boundProfileDir;
  }
  boundProfileDir = findProfileDir(pluginDir);
  return boundProfileDir;
}

/**
 * 兜底：当前解析到的目录被删掉时，退到 .generations/live 里最新的那一代。
 *
 * 为什么需要：桌面版把每版装进 .generations/live/<pkg>+<ver>+<hash>，运行中的进程记着
 * 自己那份路径。如果有人手工把旧代际删了，进程再按老路径扫就会 ENOENT，
 * 而宿主会把"某个 entry 激活失败"当成整包安装失败来回滚——插件不可用，数据还在。
 * 这里改成：解析不到就找最新的活代际，至少让插件能继续跑。
 */
function newestLiveGeneration() {
  const home = (process.env.DSH_HOME ?? '').trim();
  if (!home) return null;
  const live = join(home, 'profiles', '.generations', 'live');
  let names = [];
  try {
    names = readdirSync(live);
  } catch {
    return null;
  }
  const candidates = names
    .filter((name) => name.startsWith('local+dsh-roam+'))
    .map((name) => {
      const version = name.split('+')[2] ?? '0';
      return { name, version };
    })
    .sort((a, b) => {
      const pa = a.version.split('.').map(Number);
      const pb = b.version.split('.').map(Number);
      for (let i = 0; i < 3; i += 1) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
      }
      return 0;
    });
  for (const candidate of candidates) {
    const dir = join(live, candidate.name, 'node_modules', '@local', 'dsh-roam');
    try {
      return realpathSync(dir);
    } catch {
      // 这一代也被删了，继续往前找
    }
  }
  return null;
}

function resolvePackageDir() {
  const override = overrideDir();
  if (override) {
    try {
      return realpathSync(resolve(override));
    } catch {
      console.warn('[dsh-roam] locator 指的目录不存在，回落到约定路径', override);
    }
  }

  const profile = ensureProfileDir();
  if (profile) {
    try {
      return realpathSync(join(profile, 'node_modules', '@local', 'dsh-roam'));
    } catch {
      // 落到 pluginDir：至少还能跑当前这份
    }
  }
  // 自己那份目录也可能被删（有人手工清代际）——退到最新的活代际，别让整个插件挂掉
  try {
    realpathSync(pluginDir);
    return pluginDir;
  } catch {
    const rescued = newestLiveGeneration();
    if (rescued) {
      console.warn('[dsh-roam] 当前包目录已不存在，改用最新代际', rescued);
      return rescued;
    }
    return pluginDir;
  }
}

function versionOf(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** boot 目录：默认从"当前包目录"推出来；替换只走显式声明（env 或 locator.json） */
function bootDirOf(dir) {
  const fromEnv = (process.env.ROAM_BOOT_DIR ?? '').trim();
  if (fromEnv) return resolve(fromEnv);
  try {
    const home = process.env.DSH_HOME;
    if (home) {
      const raw = readFileSync(join(home, 'roam-ledger', 'locator.json'), 'utf8').replace(/^\uFEFF/, '');
      const dir2 = JSON.parse(raw)?.bootDir;
      if (typeof dir2 === 'string' && dir2.trim()) return resolve(dir2.trim());
    }
  } catch {
    // 用包自带
  }
  return join(dir, 'boot');
}

function bootDir() {
  return bootDirOf(resolvePackageDir());
}

function pickBoot(dir) {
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
    // 按版本号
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

async function mount(ctx, { force = false, dir } = {}) {
  const targetDir = dir ?? resolvePackageDir();
  const file = pickBoot(bootDirOf(targetDir));
  if (!file) throw new Error('boot 目录里没有 v<数字>.js');

  const hash = hashOf(file);
  if (!force && loaded.file === file && loaded.hash === hash) return loaded;

  const previous = { ...loaded, mod: loadedMod, fiber };

  if (fiber) {
    try {
      await fiber?.dispose?.();
    } catch (error) {
      console.warn('[dsh-roam] 卸载旧引导层出错', error);
    }
    fiber = null;
  }

  globalThis.__dshRoamStub = {
    info: () => info(),
    reload: () => mount(rootCtx, { force: true }),
    dir: pluginDir,
  };

  let mod;
  try {
    mod = await import(`${pathToFileURL(file).href}?v=${hash}`);
  } catch (error) {
    await rollback(ctx, previous);
    throw error;
  }

  try {
    fiber = typeof ctx.plugin === 'function' ? ctx.plugin(mod) : null;
  } catch (error) {
    await rollback(ctx, previous);
    throw error;
  }

  if (!fiber) {
    try {
      const dispose = await mod.apply(ctx);
      fiber = { dispose: typeof dispose === 'function' ? dispose : () => {} };
    } catch (error) {
      await rollback(ctx, previous);
      throw error;
    }
  }

  loadedMod = mod;
  loaded = { file, hash, version: mod.BOOTSTRAP_VERSION ?? 'unknown' };
  // 挂上新版本的 boot 之后，包目录也切过去：诊断里的"装的是几版"要跟着走
  pluginDir = targetDir;
  return loaded;
}

async function rollback(ctx, previous) {
  if (!previous.mod) return;
  try {
    const mod = previous.mod;
    fiber = typeof ctx.plugin === 'function' ? ctx.plugin(mod) : null;
    if (!fiber) {
      const dispose = await mod.apply(ctx);
      fiber = { dispose: typeof dispose === 'function' ? dispose : () => {} };
    }
    loadedMod = mod;
    loaded = { file: previous.file, hash: previous.hash, version: previous.version };
    console.warn('[dsh-roam] 已回滚到上一个引导层', previous.file);
  } catch (error) {
    console.warn('[dsh-roam] 回滚引导层也失败了', error);
  }
}

/**
 * 事件优先：能 watch 就不靠轮询。
 *
 * 轮询是权宜——宿主没有"插件被换了"的事件，进程外安装进程内收不到通知。
 * 但 2 秒一次、24 小时不停，只为等一个每周几次的事件，本身就说明设计不到位：
 * 实测一次 tick 0.34ms，一小时 1800 次 ≈ 0.6 秒 CPU，占比可以忽略，但没必要。
 *
 * 现在：watch 三个地方（软链所在的 @local 目录、包目录本身、账本目录里的 reload.request），
 * 事件来了 250ms 去抖后检查一次；watch 建立失败才退回 2 秒轮询；
 * 无论 watch 成不成，都留一个 15 秒兜底轮询（防 watcher 漏事件，成本是原来的 1/7.5）。
 */
const WATCH_DEBOUNCE_MS = 250;
const SAFETY_POLL_MS = 15000;
const FALLBACK_POLL_MS = 2000;

let watchers = [];
let watchState = 'off'; // 'on' | 'fallback' | 'off'
let debounceTimer = null;

function scheduleCheck(reason) {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    checkOnce(reason).catch((error) => console.warn('[dsh-roam] 检查更新失败', error));
  }, WATCH_DEBOUNCE_MS);
  debounceTimer.unref?.();
}

/** 检查一次：目录换了、boot 文件变了、或者有人写了 reload.request，都要重挂 */
async function checkOnce(reason = 'poll') {
  if (busy) return;
  const dir = resolvePackageDir();
  const file = pickBoot(bootDirOf(dir));
  if (!file) return;
  const hash = hashOf(file);
  if (!hash) return;

  const marker = reloadMarker();
  const wanted = marker !== null && marker !== loaded.marker;
  const changed = dir !== pluginDir || hash !== loaded.hash || file !== loaded.file;
  if (!wanted && !changed) return;

  busy = true;
  const switched = dir !== pluginDir ? `（包目录切换：${dir}）` : '';
  if (reason !== 'poll' || switched) {
    console.log(`[dsh-roam] 检测到新引导层${switched}，热重挂载`);
  }
  try {
    // reload.request 时文件没变，必须 force，否则 mount() 会因为 sha 相同直接返回
    await mount(rootCtx, { dir, force: wanted });
    loaded.marker = marker;
  } catch (error) {
    console.warn('[dsh-roam] 引导层热重载失败，继续用旧引导层', error);
  } finally {
    busy = false;
  }
}

/** reload.request：外部（安装脚本/CI）写一个文件就能让当前进程立刻重挂，不用等事件 */
function reloadMarker() {
  try {
    const home = process.env.DSH_HOME;
    if (!home) return null;
    return readFileSync(join(home, 'roam-ledger', 'reload.request'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * 要盯的目录，全部从**那一条约定**推导，不再枚举"各种布局可能长什么样"：
 *   - profile 的 node_modules/@local  → 升级时入口被重指（Desktop junction / pnpm symlink）
 *   - 当前包目录、boot、impl           → 开发时直接改文件
 *   - generations/live                 → Desktop 把新版本目录落在这里
 *   - 账本目录                          → reload.request（外部主动触发）
 */
function watchPaths() {
  const paths = [];
  const push = (dir) => {
    try {
      readdirSync(dir);
      paths.push(dir);
    } catch {
      // 不存在就跳过
    }
  };

  const profile = ensureProfileDir();
  if (profile) push(join(profile, 'node_modules', '@local'));

  const pkg = resolvePackageDir();
  push(pkg);
  push(join(pkg, 'boot'));
  push(join(pkg, 'impl'));
  push(bootDirOf(pkg));

  const home = (process.env.DSH_HOME ?? '').trim();
  if (home) {
    push(join(home, 'profiles', '.generations', 'live'));
    push(join(home, 'roam-ledger'));
  }

  return [...new Set(paths)];
}

function startWatching() {
  stopWatching();
  const paths = watchPaths();
  let failed = [];
  for (const path of paths) {
    try {
      const watcher = watch(path, { persistent: false }, () => scheduleCheck('watch'));
      watcher.on?.('error', () => {});
      watchers.push(watcher);
    } catch (error) {
      failed.push(`${path}: ${error?.message ?? error}`);
    }
  }
  watchState = watchers.length > 0 ? 'on' : 'fallback';
  if (failed.length > 0) {
    console.warn(`[dsh-roam] 以下路径 watch 失败，靠轮询兜底：${failed.join('；')}`);
  }
  return watchState;
}

function stopWatching() {
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // 忽略
    }
  }
  watchers = [];
}

export function info() {
  const installedDir = resolvePackageDir();
  const installed = versionOf(installedDir);
  const running = versionOf(pluginDir);
  return {
    kernel: KERNEL_VERSION,
    kernelDir: dirname(fileURLToPath(import.meta.url)),
    bootDir: bootDir(),
    bootFile: loaded.file,
    bootHash: loaded.hash,
    bootVersion: loaded.version,
    hotBoot: typeof rootCtx?.plugin === 'function',
    watch: watchState,
    profileDir: boundProfileDir,
    stub: globalThis.__dshRoamStub ? 'hot' : 'unknown',
    // 版本漂移：磁盘上装的是 installed，进程里跑的是 running；不一致就是"装了没生效"
    packageDir: pluginDir,
    installedDir,
    running,
    installed,
    stale: Boolean(installed && running && installed !== running),
    impl: globalThis.__dshRoamBootstrap?.info?.() ?? null,
  };
}

export async function reload(ctx) {
  return mount(ctx ?? rootCtx, { force: true });
}

export async function run(ctx, options = {}) {
  assertHostContract(ctx);
  rootCtx = ctx;
  if (options.pluginDir) pluginDir = options.pluginDir;
  await mount(ctx, { force: true });

  // 事件优先：watch 建得起来就不靠 2 秒轮询
  startWatching();
  const interval = watchState === 'on' ? SAFETY_POLL_MS : FALLBACK_POLL_MS;
  if (!timer) {
    // 兜底：watch 正常时 15 秒核对一次（watcher 会漏事件，尤其在 Windows 上换 junction）；
    // watch 建不起来时退回 2 秒轮询。
    timer = setInterval(() => scheduleCheck('poll'), interval);
    timer.unref?.();
  }

  return () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    stopWatching();
    watchState = 'off';
    fiber?.dispose?.();
    fiber = null;
  };
}

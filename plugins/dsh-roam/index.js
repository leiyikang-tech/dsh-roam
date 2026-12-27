/**
 * DSH Roam 插件入口：**永不改动的一层薄壳**（stub）。
 *
 * 它自己只做一件事：把"引导层（boot/v*.js）"当子插件挂上，并按文件变化重新挂载。
 * 子插件的注册（工具、钩子、路由）由宿主框架在卸载时统一回收（Cordis 会把
 * ctx.tools.register / ctx.on / ctx.effect 记为 effect，卸载时逆序处置），
 * 所以连"加一个工具""加一条路由"这种改注册面的改动，也可以靠重挂载生效，
 * 不需要重启宿主。
 *
 * 选哪个引导层文件（每 2 秒比对一次 sha1）：
 *   1. 环境变量 ROAM_BOOT_DIR
 *   2. <DSH_HOME>/roam-ledger/boot-dir.txt（内容是一行目录路径）
 *   3. <插件目录>/boot（按 b<数字>.js 取最大；current.json 可钉住）
 *
 * 唯一仍然"启动期冻结"的，就是本文件自己——目标是把它的改动降到零。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'dsh-roam';
export const inject = ['tools'];
export const STUB_VERSION = '3.0.0';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 2000;

let fiber = null;
let loaded = { file: null, hash: null, version: null };
let loadedMod = null;
let timer = null;
let busy = false;
let rootCtx = null;

function bootDir() {
  const fromEnv = process.env.ROAM_BOOT_DIR;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim());

  try {
    const home = process.env.DSH_HOME;
    if (home) {
      const pointer = readFileSync(join(home, 'roam-ledger', 'boot-dir.txt'), 'utf8').trim();
      if (pointer) return resolve(pointer);
    }
  } catch {
    // 没有指针就用插件自带
  }

  return join(PLUGIN_DIR, 'boot');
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
    // 按版本号取最大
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

async function mount(ctx, { force = false } = {}) {
  const file = pickBoot(bootDir());
  if (!file) throw new Error('boot 目录里没有 v<数字>.js');

  const hash = hashOf(file);
  if (!force && loaded.file === file && loaded.hash === hash) return loaded;

  const previous = { ...loaded, mod: loadedMod, fiber };

  // 先卸载旧子插件：宿主框架会把它注册的工具/钩子/路由一并回收
  if (fiber) {
    try {
      await fiber?.dispose?.();
    } catch (error) {
      console.warn('[dsh-roam] 卸载旧引导层出错', error);
    }
    fiber = null;
  }

  globalThis.__dshRoamStub = { info: () => info(), reload: () => mount(rootCtx, { force: true }), dir: PLUGIN_DIR };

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
    // 宿主没有 ctx.plugin 时的兜底：直接调用，退化为"只能热换实现层"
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
  globalThis.__dshRoamStub = { info: () => info(), reload: () => mount(rootCtx, { force: true }) };
  return loaded;
}

/** 新引导层挂不上时，把上一份重新挂回去（不能因为一次坏改动让插件消失） */
async function rollback(ctx, previous) {
  if (!previous.mod) return;
  try {
    const previousFile = previous.file;
    const previousHash = previous.hash;
    const mod = previous.mod;
    fiber = typeof ctx.plugin === 'function' ? ctx.plugin(mod) : null;
    if (!fiber) {
      const dispose = await mod.apply(ctx);
      fiber = { dispose: typeof dispose === 'function' ? dispose : () => {} };
    }
    loadedMod = mod;
    loaded = { file: previousFile, hash: previousHash, version: previous.version };
    console.warn('[dsh-roam] 已回滚到上一个引导层', previousFile);
  } catch (error) {
    console.warn('[dsh-roam] 回滚引导层也失败了', error);
  }
}

export function info() {
  return {
    stub: STUB_VERSION,
    bootDir: bootDir(),
    bootFile: loaded.file,
    bootHash: loaded.hash,
    bootVersion: loaded.version,
    hotBoot: typeof rootCtx?.plugin === 'function',
    impl: globalThis.__dshRoamBootstrap?.info?.() ?? null,
  };
}

export async function reload(ctx) {
  return mount(ctx ?? rootCtx, { force: true });
}

export async function apply(ctx) {
  rootCtx = ctx;
  await mount(ctx, { force: true });

  if (!timer) {
    timer = setInterval(() => {
      if (busy) return;
      const file = pickBoot(bootDir());
      if (!file) return;
      const hash = hashOf(file);
      if (!hash || (hash === loaded.hash && file === loaded.file)) return;
      busy = true;
      mount(ctx)
        .catch((error) => console.warn('[dsh-roam] 引导层热重载失败，继续用旧引导层', error))
        .finally(() => {
          busy = false;
        });
    }, POLL_MS);
    timer.unref?.();
  }

  return () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    fiber?.dispose?.();
    fiber = null;
  };
}

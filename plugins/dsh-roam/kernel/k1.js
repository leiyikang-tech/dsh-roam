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
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const KERNEL_VERSION = '0.1.0';

const POLL_MS = 2000;

let fiber = null;
let loaded = { file: null, hash: null, version: null };
let loadedMod = null;
let timer = null;
let busy = false;
let rootCtx = null;
let pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));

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
    // 用插件自带
  }
  return join(pluginDir, 'boot');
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

async function mount(ctx, { force = false } = {}) {
  const file = pickBoot(bootDir());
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

export function info() {
  return {
    kernel: KERNEL_VERSION,
    kernelDir: dirname(fileURLToPath(import.meta.url)),
    bootDir: bootDir(),
    bootFile: loaded.file,
    bootHash: loaded.hash,
    bootVersion: loaded.version,
    hotBoot: typeof rootCtx?.plugin === 'function',
    stub: globalThis.__dshRoamStub ? 'hot' : 'unknown',
    impl: globalThis.__dshRoamBootstrap?.info?.() ?? null,
  };
}

export async function reload(ctx) {
  return mount(ctx ?? rootCtx, { force: true });
}

export async function run(ctx, options = {}) {
  rootCtx = ctx;
  if (options.pluginDir) pluginDir = options.pluginDir;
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

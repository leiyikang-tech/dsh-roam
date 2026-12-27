/**
 * DSH Roam 插件入口：稳定的引导层，负责把实现（impl/v*.js）挂上并在不重启宿主的前提下换版。
 *
 * 宿主启动时会 import 这个文件一次，所以这里要尽量小、尽量不变；
 * 所有业务逻辑都在 impl/v*.js 里，换版只替换 impl 文件，最多 2 秒自动生效。
 *
 * 选哪个实现：
 *   1. 环境变量 ROAM_IMPL_DIR 指向实现目录（开发时指向工作区，改完即生效）；
 *   2. 否则用 <插件目录>/impl；目录里按 v<数字>.js 取最大版本；
 *   3. 也可用 <impl 目录>/current.json 的 {"file":"v2.js"} 显式钉住。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'dsh-roam';
export const inject = ['tools'];
export const BOOTSTRAP_VERSION = '1.0.0';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 2000;

let active = { ctx: null, file: null, hash: null, implVersion: null, dispose: null };
let pollTimer = null;
let reloading = false;

function implDir() {
  const fromEnv = process.env.ROAM_IMPL_DIR;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim());

  // 指针文件：把已安装的插件指向工作区实现目录，改完 2 秒生效，不需要重装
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

/** 挑一个实现文件：current.json 优先，否则 v<数字>.js 取最大 */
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

async function mount(ctx, { force = false } = {}) {
  const dir = implDir();
  const file = pickImpl(dir);
  if (!file) {
    throw new Error(`实现目录里没有 v<数字>.js：${dir}`);
  }
  const hash = hashOf(file);
  // 同一个 ctx 且文件没变 → 不重复挂载；换了 ctx（自检脚本、重载）必须重挂
  if (!force && active.ctx === ctx && active.hash === hash && active.file === file) return active;

  const previous = active;

  // 先卸载旧实现，再挂新的：顺序反了会让旧实现的清理函数把新注册删掉
  if (typeof previous.dispose === 'function') {
    try {
      previous.dispose();
    } catch (error) {
      console.warn('[dsh-roam] 卸载旧实现时出错', error);
    }
  }

  try {
    const mod = await import(`${pathToFileURL(file).href}?v=${hash}`);
    const dispose = (await mod.apply(ctx)) ?? null;
    active = { ctx, file, hash, implVersion: mod.IMPL_VERSION ?? 'unknown', dispose, mod };
    return active;
  } catch (error) {
    // 新实现加载失败：回滚到旧实现，不能让升级把插件弄死
    if (previous.mod) {
      try {
        previous.dispose = (await previous.mod.apply(ctx)) ?? null;
      } catch (rollbackError) {
        console.warn('[dsh-roam] 回滚旧实现也失败了', rollbackError);
      }
    }
    active = previous;
    console.warn('[dsh-roam] 新实现加载失败，继续使用旧实现', error);
    throw error;
  }
}

/** 手动重载（诊断工具里用） */
export async function reload(ctx) {
  if (reloading) return active;
  reloading = true;
  try {
    return await mount(ctx, { force: true });
  } finally {
    reloading = false;
  }
}

/** 当前实现信息，供诊断输出 */
export function implInfo() {
  return {
    bootstrap: BOOTSTRAP_VERSION,
    dir: implDir(),
    file: active.file,
    hash: active.hash,
    implVersion: active.implVersion,
    live: active.hash !== null,
  };
}

export async function apply(ctx) {
  globalThis.__dshRoamBootstrap = { info: () => implInfo(), reload: () => reload(ctx) };
  await mount(ctx);

  // 定时看实现文件是否变了：变了就原地换，不需要重启宿主
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      if (reloading) return;
      const file = pickImpl(implDir());
      if (!file) return;
      const hash = hashOf(file);
      if (hash && (hash !== active.hash || file !== active.file)) {
        reloading = true;
        mount(ctx)
          .catch(() => {})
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
    if (typeof active.dispose === 'function') active.dispose();
    active = { ctx: null, file: null, hash: null, implVersion: null, dispose: null };
  };
}

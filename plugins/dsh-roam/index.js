/**
 * DSH Roam 插件入口：**微内核（不可再削的 20 行）**。
 *
 * 它只做一件事：把"热内核"（kernel/k*.js）import 进来，把 ctx 交给它，返回它的清理函数。
 * 所有策略——挑哪个内核、多久探测、怎么重挂载、失败怎么回滚——都在热内核里，
 * 改策略不需要动这个文件。
 *
 * 这个文件唯一可能需要改的情况：
 *   1. DSH 改变插件入口契约（name / inject / apply 的形态）；
 *   2. 需要在启动期就注入新的服务（inject 是静态声明）。
 * 其余一切（工具、路由、钩子、引导层、内核策略）都能热替换。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const name = 'dsh-roam';
export const inject = ['tools'];
export const KERNEL_ENTRY = '0.1.111';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

function kernelDir() {
  const fromEnv = process.env.ROAM_KERNEL_DIR;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim());
  try {
    const home = process.env.DSH_HOME;
    if (home) {
      const pointer = readFileSync(join(home, 'roam-ledger', 'kernel-dir.txt'), 'utf8').trim();
      if (pointer) return resolve(pointer);
    }
  } catch {
    // 用插件自带
  }
  return join(PLUGIN_DIR, 'kernel');
}

function pickKernel(dir) {
  const files = readdirSync(dir).filter((file) => /^k\d+\.js$/.test(file));
  if (files.length === 0) throw new Error(`kernel 目录里没有 k<数字>.js：${dir}`);
  files.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  return join(dir, files[files.length - 1]);
}

export async function apply(ctx) {
  const dir = kernelDir();
  const file = pickKernel(dir);
  const mod = await import(pathToFileURL(file).href);
  const dispose = await mod.run(ctx, { kernelDir: dir, pickKernel, pluginDir: PLUGIN_DIR });
  return typeof dispose === 'function' ? dispose : () => {};
}

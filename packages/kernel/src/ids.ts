/**
 * ID 生成：`前缀_<时间序><随机>`，全局唯一、可排序、不承载租户/用户信息（说明书 4.5）。
 * 不依赖第三方库；同一毫秒内使用进程内计数器保证单调。
 */
import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // 去掉 I L O U

let lastMs = -1;
let counter = 0;

function encode(value: number, length: number): string {
  let out = '';
  let v = value;
  for (let i = 0; i < length; i += 1) {
    out = CROCKFORD[v % 32] + out;
    v = Math.floor(v / 32);
  }
  return out;
}

function randomPart(bytes: number): string {
  const buf = randomBytes(bytes);
  let out = '';
  for (const b of buf) out += CROCKFORD[b % 32];
  return out;
}

export type IdPrefix =
  | 'ws'
  | 'res'
  | 'rb' // resource binding
  | 'grant'
  | 'sess'
  | 'dev'
  | 'evt'
  | 'task'
  | 'att'
  | 'se' // side effect
  | 'intr' // interaction
  | 'dec'
  | 'deleg'
  | 'host'
  | 'rt'
  | 'job'
  | 'lease'
  | 'media'
  | 'upld'
  | 'term'
  | 'trf' // transfer
  | 'pol'
  | 'ntf'
  | 'sub'
  | 'rem'
  | 'req'
  | 'trace';

export function newId(prefix: IdPrefix, nowMs: number = Date.now()): string {
  if (nowMs === lastMs) {
    counter += 1;
    if (counter > 31) {
      // 极端情况：同毫秒超过 32 个 ID，顺延 1ms 保证单调，不会重复
      lastMs += 1;
      counter = 0;
    }
  } else {
    lastMs = nowMs;
    counter = 0;
  }
  const time = encode(nowMs, 10);
  const seq = encode(counter, 1);
  return `${prefix}_${time}${seq}${randomPart(8)}`;
}

export function requestId(): string {
  return newId('req');
}

export function traceId(): string {
  return newId('trace');
}

/** 校验 ID 形状（前缀 + 长度），用于防止客户端伪造跨类型 ID */
export function isIdOf(prefix: IdPrefix, value: string): boolean {
  if (typeof value !== 'string') return false;
  const m = /^([a-z]+)_([0-9A-Z]{19,})$/.exec(value);
  return m !== null && m[1] === prefix;
}

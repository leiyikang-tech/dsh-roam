/**
 * 把 discovery / transport-peer 的源码并进 packages/comm，形成单一可发布包。
 * 原包保留为薄再导出，避免破坏现有 import。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve('.');
const read = (p) => readFileSync(join(root, p), 'utf8');
const write = (p, text) => {
  const full = join(root, p);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, 'utf8');
};

const toLocal = (text) =>
  text
    .replace(/import \{ RoamError \} from '\.\.\/\.\.\/kernel\/src\/index\.ts';/g, "import { CommError } from './errors.ts';")
    .replace(/new RoamError\(/g, 'new CommError(')
    .replace(/import type \{ RoamError \}/g, "import type { CommError }");

// 1) comm.ts = 现有 CommLayer
write('packages/comm/src/comm.ts', `/** 通讯层核心：认证、路由、裁决，永不执行对端代码。 */\n` + read('packages/comm/src/index.ts').replace(/^\/\*\*[\s\S]*?\*\/\n/, ''));

// 2) errors.ts
write(
  'packages/comm/src/errors.ts',
  `/**
 * 通讯层错误：只带 code / message / status / details，不依赖业务包。
 */
export type CommErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNAUTHENTICATED'
  | 'PERMISSION_DENIED'
  | 'RESOURCE_NOT_FOUND'
  | 'UPSTREAM_UNAVAILABLE'
  | 'INTERNAL_ERROR';

const STATUS: Record<CommErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  RESOURCE_NOT_FOUND: 404,
  UPSTREAM_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export class CommError extends Error {
  readonly code: CommErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: CommErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommError';
    this.code = code;
    this.status = STATUS[code];
    if (details) this.details = details;
  }
}
`,
);

// 3) discovery / transport
write('packages/comm/src/discovery.ts', toLocal(read('packages/discovery/src/index.ts')).replace(/\.\/errors\.ts/g, './errors.ts'));
write('packages/comm/src/transport-mcp.ts', toLocal(read('packages/transport-peer/src/index.ts')));

// 4) 汇总入口
write(
  'packages/comm/src/index.ts',
  `export * from './errors.ts';
export * from './comm.ts';
export * from './discovery.ts';
export * from './transport-mcp.ts';
`,
);

// 5) 测试并入
const testFix = (text) =>
  toLocal(text)
    .replace(/from '\.\.\/src\/index\.ts'/g, "from '../src/index.ts'")
    .replace(/from '\.\.\/\.\.\/\.\.\/packages\/kernel\/src\/index\.ts'/g, "from '../src/errors.ts'")
    .replace(/from '\.\.\/\.\.\/\.\.\/packages\/[a-z-]+\/src\/index\.ts'/g, "from '../src/index.ts'");

write('packages/comm/test/comm.test.ts', testFix(read('packages/comm/test/comm.test.ts')).replace(/RoamError/g, 'CommError'));
write('packages/comm/test/discovery.test.ts', testFix(read('packages/discovery/test/discovery.test.ts')).replace(/RoamError/g, 'CommError'));
write('packages/comm/test/transport-mcp.test.ts', testFix(read('packages/transport-peer/test/peer.test.ts')).replace(/RoamError/g, 'CommError'));

// 6) 原包退化为再导出，保证现有 import 不断
write(
  'packages/discovery/src/index.ts',
  `/** @deprecated 已并入 @dsh-roam/comm，此文件仅保留兼容再导出。 */
export * from '../../comm/src/discovery.ts';
`,
);
write(
  'packages/transport-peer/src/index.ts',
  `/** @deprecated 已并入 @dsh-roam/comm，此文件仅保留兼容再导出。 */
export * from '../../comm/src/transport-mcp.ts';
`,
);

console.log('merged into packages/comm');

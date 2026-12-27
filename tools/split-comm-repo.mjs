/**
 * 把 comm / discovery / transport-peer 抽成独立开源仓库骨架。
 * 用法：node tools/split-comm-repo.mjs
 */
import { mkdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const src = resolve('.');
const out = resolve('../dsh-roam-comm');

const read = (p) => readFileSync(join(src, p), 'utf8');
const write = (p, text) => {
  const full = join(out, p);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, 'utf8');
};

// 1) 去掉对业务包 kernel 的依赖：本地 errors.ts
write(
  'src/errors.ts',
  `/**
 * 通讯层的错误类型：只带 code / message / status / details，不依赖任何业务包。
 * 业务层可用自己的错误体系包装它。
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

// 2) 三个模块：改写 import 指向本地 errors.ts
const rewrite = (text) =>
  text
    .replace(/import \{ RoamError \} from '\.\.\/\.\.\/kernel\/src\/index\.ts';/g, "import { CommError } from './errors.ts';")
    .replace(/import \{ RoamError \} from '\.\.\/\.\.\/\.\.\/packages\/kernel\/src\/index\.ts';/g, "import { CommError } from './errors.ts';")
    .replace(/new RoamError\(/g, 'new CommError(')
    .replace(/instanceof RoamError/g, 'instanceof CommError')
    .replace(/from '\.\.\/\.\.\/kernel\/src\/index\.ts'/g, "from './errors.ts'")
    .replace(/import type \{ RoamError \}/g, "import type { CommError }");

write('src/comm.ts', rewrite(read('packages/comm/src/index.ts')));
write('src/discovery.ts', rewrite(read('packages/discovery/src/index.ts')));
write('src/transport-mcp.ts', rewrite(read('packages/transport-peer/src/index.ts')));

write(
  'src/index.ts',
  `export * from './errors.ts';
export * from './comm.ts';
export * from './discovery.ts';
export * from './transport-mcp.ts';
`,
);

// 3) 测试：改 import 路径
const testFix = (text) =>
  rewrite(text)
    .replace(/from '\.\.\/src\/index\.ts'/g, "from '../src/index.ts'")
    .replace(/from '\.\.\/\.\.\/\.\.\/packages\/kernel\/src\/index\.ts'/g, "from '../src/errors.ts'")
    .replace(/from '\.\.\/\.\.\/\.\.\/packages\/kernel\/src\/index\.ts'/g, "from '../src/errors.ts'")
    .replace(/RoamError/g, 'CommError');

write('test/comm.test.ts', testFix(read('packages/comm/test/comm.test.ts')));
write('test/discovery.test.ts', testFix(read('packages/discovery/test/discovery.test.ts')));
write('test/transport-mcp.test.ts', testFix(read('packages/transport-peer/test/peer.test.ts')));

// 4) 包清单
write(
  'package.json',
  JSON.stringify(
    {
      name: '@dsh-roam/comm',
      version: '0.1.0',
      description: 'Communication layer for DSH Roam: transport, discovery and policy adapters over standard protocols (MCP, DNS-SD, mDNS, registry). Never executes peer code.',
      type: 'module',
      license: 'MIT',
      engines: { node: '>=22.12.0' },
      exports: {
        '.': './src/index.ts',
        './comm': './src/comm.ts',
        './discovery': './src/discovery.ts',
        './transport-mcp': './src/transport-mcp.ts',
        './errors': './src/errors.ts',
      },
      files: ['src', 'docs', 'README.md', 'LICENSE'],
      scripts: {
        test: 'node --experimental-strip-types --test',
        typecheck: 'tsc -p tsconfig.json --noEmit',
        pack: 'npm pack',
      },
      keywords: ['dsh', 'mcp', 'service-discovery', 'dns-sd', 'mdns', 'transport', 'sandbox'],
      repository: { type: 'git', url: 'git+https://github.com/<your-org>/dsh-roam-comm.git' },
      publishConfig: { access: 'public' },
    },
    null,
    2,
  ) + '\n',
);

write(
  'tsconfig.json',
  `${JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2023',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        allowImportingTsExtensions: true,
        rewriteRelativeImportExtensions: true,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ['node'],
      },
      include: ['src/**/*.ts', 'test/**/*.ts'],
    },
    null,
    2,
  )}\n`,
);

// 5) 文档与治理
write(
  'README.md',
  `# @dsh-roam/comm

Communication layer for DSH Roam — **transport, discovery and policy only**. It never executes code
sent by a peer: execution stays inside the host's sandbox.

\`\`\`
Identity → Transport → Guard(allow/deny/ask) → host sandbox (outside this package)
        ↘ Discovery ↗
\`\`\`

## Install

\`\`\`bash
npm i @dsh-roam/comm
\`\`\`

## Use

\`\`\`ts
import { CommLayer } from '@dsh-roam/comm';

const comm = new CommLayer()
  .use({ kind: 'mcp-http', capabilities: ['tasks.dispatch'], available: () => true })
  .use({ kind: 'ws', capabilities: ['terminal.ws'], available: () => true });

const decision = comm.evaluate({
  peer: { peerId: 'p1', tenantId: 't1', kind: 'mtls', origin: 'public', verifiedAt: new Date().toISOString() },
  tenantId: 't1',
  capability: 'tasks.dispatch',
  operation: 'workspace.export',
  approvalRef: 'authz_123',
});
// decision.isolationLevel === 'L3'
\`\`\`

## What it guarantees

- deny by default: unauthenticated, cross-tenant, undeclared capability, insufficient isolation;
- public high-risk operations require an approval reference, and public Bearer is rejected for them;
- isolation is derived from peer origin (loopback L1 / lan L2 / public L3);
- the core surface has no execution entry point (asserted by a test).

## Modules

| Module | Purpose |
|---|---|
| \`@dsh-roam/comm\` | layer, adapters, guard |
| \`@dsh-roam/comm/discovery\` | publish document, DNS-SD records, static/registry providers |
| \`@dsh-roam/comm/transport-mcp\` | MCP streamable-HTTP client + dispatcher |

## Adapters

See [docs/adapters.md](docs/adapters.md). Adding a protocol means adding one file and one \`use()\` call —
the core interfaces must not widen.

## License

MIT.
`,
);

write(
  'CONTRIBUTING.md',
  `# Contributing

## Rules

1. **Zero runtime dependencies.** Node built-ins only.
2. **Adapters add files, not interface width.** A new protocol must not change \`TransportAdapter\`,
   \`DiscoveryAdapter\` or \`GuardDecision\`.
3. **Every adapter ships contract tests** (success + the deny paths).
4. **Secure by default:** deny beats allow; plaintext beats nothing; cross-tenant is always denied.
5. **Never execute.** No \`exec\`, \`spawn\`, \`eval\` or dynamic import of peer-supplied code in this package.

## Adding an adapter

\`\`\`ts
// src/adapters/my-transport.ts
import type { TransportAdapter } from '../comm.ts';

export const myTransport: TransportAdapter = {
  kind: 'my-transport',
  capabilities: ['tasks.dispatch'],
  available: () => true,
};
\`\`\`

Then \`comm.use(myTransport)\`. No core change.

## Running

\`\`\`bash
npm test        # node --experimental-strip-types --test
npm run typecheck
\`\`\`
`,
);

write(
  'LICENSE',
  `MIT License

Copyright (c) 2026 DSH Roam contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
);

write(
  'docs/adapters.md',
  `# Adapter catalogue

## Transport

| kind | Status | Notes |
|---|---|---|
| \`mcp-http\` | shipped (\`transport-mcp\`) | MCP streamable-HTTP, Bearer, \`Mcp-Session-Id\` |
| \`ws\` | template | RFC 6455; terminal stream |
| \`stdio\` | template | local subprocess JSON-RPC |
| \`quic\` | wanted | mobile network handover |
| \`grpc\` | wanted | enterprise gRPC gateways |

## Discovery

| kind | Status | Notes |
|---|---|---|
| \`dns-sd\` | shipped (record generation) | RFC 6763 + RFC 2782 |
| \`static\` | shipped | \`mcp.json\` |
| \`registry\` | shipped (client) | HTTP announce/list/withdraw |
| \`mdns\` | wanted | RFC 6762, flat segments only |
| \`k8s\` | wanted | CoreDNS / EndpointSlice |
| \`consul\` | wanted | catalog API |

## Identity

| kind | Status |
|---|---|
| \`tofu\` (fingerprint pinning) | shipped |
| \`bearer\` | shipped |
| \`mtls\` | template |
| \`oidc\` / \`dpop\` / \`spiffe\` | wanted |

Wanted items are good first issues: each is one file plus contract tests.
`,
);

write(
  '.github/workflows/ci.yml',
  `name: ci
on:
  push:
    branches: [main]
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: node --experimental-strip-types --test
      - run: npm i -D typescript@5.6.3
      - run: npx tsc -p tsconfig.json --noEmit
  pack:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: npm pack --dry-run
`,
);

write('.gitignore', 'node_modules\n*.tgz\ndist\n');

console.log('written to', out);

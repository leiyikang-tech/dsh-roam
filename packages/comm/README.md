# @dsh-roam/comm

Communication layer for DSH Roam — **transport, discovery and policy only**. It never executes code
sent by a peer: execution stays inside the host's sandbox.

```
Identity → Transport → Guard(allow/deny/ask) → host sandbox (outside this package)
        ↘ Discovery ↗
```

## Install

```bash
npm i @dsh-roam/comm
```

## Use

```ts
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
```

## What it guarantees

- deny by default: unauthenticated, cross-tenant, undeclared capability, insufficient isolation;
- public high-risk operations require an approval reference, and public Bearer is rejected for them;
- isolation is derived from peer origin (loopback L1 / lan L2 / public L3);
- the core surface has no execution entry point (asserted by a test).

## Modules

| Module | Purpose |
|---|---|
| `@dsh-roam/comm` | layer, adapters, guard |
| `@dsh-roam/comm/discovery` | publish document, DNS-SD records, static/registry providers |
| `@dsh-roam/comm/transport-mcp` | MCP streamable-HTTP client + dispatcher |

## Adapters

See [docs/adapters.md](docs/adapters.md). Adding a protocol means adding one file and one `use()` call —
the core interfaces must not widen.

## License

MIT.

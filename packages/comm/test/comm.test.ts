import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommLayer, type DiscoveryAdapter, type PeerIdentity, type TransportAdapter } from '../src/index.ts';

const mcp = (caps: string[]): TransportAdapter => ({
  kind: 'mcp-http',
  capabilities: caps,
  available: () => true,
});

const ws = (caps: string[]): TransportAdapter => ({
  kind: 'ws',
  capabilities: caps,
  available: () => true,
});

const peer = (over: Partial<PeerIdentity> = {}): PeerIdentity => ({
  peerId: 'peer-1',
  tenantId: 'tenant-1',
  kind: 'mtls',
  origin: 'lan',
  verifiedAt: '2026-12-27T00:00:00.000Z',
  ...over,
});

test('resolve 按能力选传输，MCP 优先', () => {
  const comm = new CommLayer().use(ws(['terminal.ws'])).use(mcp(['terminal.ws', 'tasks.dispatch']));
  assert.equal(comm.resolve('terminal.ws').kind, 'mcp-http');
  assert.equal(comm.resolve('tasks.dispatch').kind, 'mcp-http');
  assert.throws(() => comm.resolve('unknown.cap'), /没有可用的传输/);
});

test('不可用的传输不会被选中', () => {
  const comm = new CommLayer()
    .use({ kind: 'quic', capabilities: ['tasks.dispatch'], available: () => false })
    .use(ws(['tasks.dispatch']));
  assert.equal(comm.resolve('tasks.dispatch').kind, 'ws');
});

test('未认证 / 跨租户 / 未声明能力 一律拒绝', () => {
  const comm = new CommLayer().use(mcp(['tasks.dispatch']));

  const anonymous = comm.evaluate({ peer: null, tenantId: 'tenant-1', capability: 'tasks.dispatch', operation: 'task.create' });
  assert.equal(anonymous.allow, false);
  assert.match(anonymous.reason, /未认证/);

  const crossTenant = comm.evaluate({
    peer: peer({ tenantId: 'tenant-2' }),
    tenantId: 'tenant-1',
    capability: 'tasks.dispatch',
    operation: 'task.create',
  });
  assert.equal(crossTenant.allow, false);
  assert.match(crossTenant.reason, /跨租户/);

  const noTransport = comm.evaluate({
    peer: peer(),
    tenantId: 'tenant-1',
    capability: 'media.upload',
    operation: 'media.create',
  });
  assert.equal(noTransport.allow, false);
  assert.match(noTransport.reason, /没有传输声明能力/);
});

test('隔离等级：回环 L1、内网 L2、公网 L3；要求不足则拒绝', () => {
  const comm = new CommLayer().use(mcp(['tasks.dispatch']));

  assert.equal(
    comm.evaluate({ peer: peer({ origin: 'loopback' }), tenantId: 'tenant-1', capability: 'tasks.dispatch', operation: 'x' })
      .isolationLevel,
    'L1',
  );
  assert.equal(
    comm.evaluate({ peer: peer({ origin: 'lan' }), tenantId: 'tenant-1', capability: 'tasks.dispatch', operation: 'x' })
      .isolationLevel,
    'L2',
  );

  const publicPeer = peer({ origin: 'public' });
  const ok = comm.evaluate({
    peer: publicPeer,
    tenantId: 'tenant-1',
    capability: 'tasks.dispatch',
    operation: 'task.create',
    requiredIsolation: 'L3',
  });
  assert.equal(ok.allow, true);
  assert.equal(ok.isolationLevel, 'L3');

  const insufficient = comm.evaluate({
    peer: peer({ origin: 'lan' }),
    tenantId: 'tenant-1',
    capability: 'tasks.dispatch',
    operation: 'task.create',
    requiredIsolation: 'L3',
  });
  assert.equal(insufficient.allow, false);
  assert.match(insufficient.reason, /隔离等级不足/);
});

test('公网 + 高风险：无审批拒绝并要求审批；带审批放行', () => {
  const comm = new CommLayer().use(mcp(['tasks.dispatch']));

  const denied = comm.evaluate({
    peer: peer({ origin: 'public', kind: 'mtls' }),
    tenantId: 'tenant-1',
    capability: 'tasks.dispatch',
    operation: 'workspace.export',
  });
  assert.equal(denied.allow, false);
  assert.equal(denied.requiresApproval, true);
  assert.match(denied.reason, /需要审批凭据/);

  const allowed = comm.evaluate({
    peer: peer({ origin: 'public', kind: 'mtls' }),
    tenantId: 'tenant-1',
    capability: 'tasks.dispatch',
    operation: 'workspace.export',
    approvalRef: 'authz_dec_123',
  });
  assert.equal(allowed.allow, true);
  assert.match(allowed.reason, /已带审批凭据/);
});

test('公网 + Bearer + 高风险：拒绝，要求 mTLS/OIDC', () => {
  const comm = new CommLayer().use(mcp(['tasks.dispatch']));
  const decision = comm.evaluate({
    peer: peer({ origin: 'public', kind: 'bearer' }),
    tenantId: 'tenant-1',
    capability: 'tasks.dispatch',
    operation: 'terminal.open',
    approvalRef: 'authz_x',
  });
  assert.equal(decision.allow, false);
  assert.match(decision.reason, /不接受 Bearer/);
});

test('内网高风险不需要审批（L2 容器隔离）', () => {
  const comm = new CommLayer().use(mcp(['terminal.open']));
  const decision = comm.evaluate({
    peer: peer({ origin: 'lan' }),
    tenantId: 'tenant-1',
    capability: 'terminal.open',
    operation: 'terminal.open',
  });
  assert.equal(decision.allow, true);
  assert.equal(decision.isolationLevel, 'L2');
});

test('通讯层不暴露任何执行入口（架构红线）', () => {
  const surface = new CommLayer().surface();
  assert.deepEqual(surface.sort(), ['constructor', 'discovery', 'evaluate', 'resolve', 'surface', 'use']);
  for (const forbidden of ['execute', 'exec', 'spawn', 'run', 'invoke', 'eval']) {
    assert.equal(surface.includes(forbidden), false, `核心不得出现 ${forbidden}`);
  }
});

test('发现适配器按 kind 注册与取用，发布走适配器', async () => {
  const published: unknown[] = [];
  const dns: DiscoveryAdapter = {
    kind: 'dns-sd',
    publish: async (doc) => {
      published.push(doc);
    },
    resolve: async (query) => [{ endpoint: 'https://roam.lab', caps: query.capability ? [query.capability] : [] }],
  };
  const comm = new CommLayer().use(dns);
  await comm.discovery('dns-sd').publish({ serviceId: 'roam_x' });
  assert.equal(published.length, 1);
  const found = await comm.discovery('dns-sd').resolve({ capability: 'terminal.ws' });
  assert.equal(found[0].caps[0], 'terminal.ws');
  assert.throws(() => comm.discovery('mdns'), /未注册的发现适配器/);
});

/**
 * 安全类 HTTP 行为测试：设备证明、策略判定、BPM 验签。
 *
 * 重点不是"能返回 200"，而是**按设计拒绝**：
 *   - 没配证明校验器时，设备不可能拿到 LOW
 *   - 策略没命中就是 DENY（不是默认放行）
 *   - BPM 回调配了密钥就必须带正确签名与时间戳
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';
import { buildServer } from '../src/server.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');

let counter = 0;
async function call(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  path: string,
  body: unknown = {},
  extra: Record<string, string> = {},
) {
  counter += 1;
  const response = await runtime.handle({
    method,
    path,
    query: {},
    headers: {
      authorization: 'Bearer token',
      'x-tenant-id': 'tenant-sec',
      'x-principal-id': 'principal-sec',
      'x-device-id': 'device-sec',
      'x-scopes': '*',
      'idempotency-key': `idem-sec-${String(counter).padStart(8, '0')}`,
      ...extra,
    },
    body,
  });
  return { status: response.status, body: response.body as any };
}

test('设备风险：未配置证明校验器时不给 LOW，并说明原因', async () => {
  delete process.env.ROAM_DEVICE_ATTEST_SECRET;
  const { runtime } = buildRuntime({ clock: T0 });
  const registered = await call(runtime, 'POST', '/devices/registrations', { platform: 'ios' });
  const deviceId = registered.body.data.id;

  const base = await call(runtime, 'POST', `/devices/${deviceId}/risk-evaluations`, { signals: {} });
  assert.equal(base.status, 200);
  assert.equal(base.body.data.riskLevel, 'MEDIUM');
  assert.equal(base.body.data.attestation.verified, false);
  assert.equal(base.body.data.attestation.code, 'NO_VERIFIER');
});

test('设备风险：配了证明密钥后，签名正确才 LOW，篡改即失败', async () => {
  process.env.ROAM_DEVICE_ATTEST_SECRET = 'attest-secret';
  try {
    const { runtime } = buildRuntime({ clock: T0 });
    const goodDevice = (await call(runtime, 'POST', '/devices/registrations', { platform: 'ios' })).body.data.id;
    const badDevice = (await call(runtime, 'POST', '/devices/registrations', { platform: 'ios' })).body.data.id;
    const payload = 'fingerprint-abc';
    const signature = createHmac('sha256', 'attest-secret').update(`${goodDevice}.${payload}`).digest('hex');

    const good = await call(runtime, 'POST', `/devices/${goodDevice}/risk-evaluations`, {
      signals: {},
      attestation: { type: 'hmac', payload, signature },
    });
    assert.equal(good.body.data.riskLevel, 'LOW');
    assert.equal(good.body.data.attestation.verified, true);

    const bad = await call(runtime, 'POST', `/devices/${badDevice}/risk-evaluations`, {
      signals: {},
      attestation: { type: 'hmac', payload: `${payload}-tampered`, signature },
    });
    assert.equal(bad.body.data.riskLevel, 'MEDIUM');
    assert.equal(bad.body.data.attestation.code, 'SIGNATURE_INVALID');
  } finally {
    delete process.env.ROAM_DEVICE_ATTEST_SECRET;
  }
});

test('设备风险：高危信号一票否决，即使证明通过也是 HIGH', async () => {
  process.env.ROAM_DEVICE_ATTEST_SECRET = 'attest-secret';
  try {
    const { runtime } = buildRuntime({ clock: T0 });
    const rooted = (await call(runtime, 'POST', '/devices/registrations', { platform: 'android' })).body.data.id;
    const payload = 'fp';
    const signature = createHmac('sha256', 'attest-secret').update(`${rooted}.${payload}`).digest('hex');
    const result = await call(runtime, 'POST', `/devices/${rooted}/risk-evaluations`, {
      signals: { rooted: true },
      attestation: { type: 'hmac', payload, signature },
    });
    assert.equal(result.body.data.riskLevel, 'HIGH');
    assert.ok(result.body.data.signals.includes('rooted'));
  } finally {
    delete process.env.ROAM_DEVICE_ATTEST_SECRET;
  }
});

test('策略判定：deny 优先、未命中默认拒绝、条件全满足才放行', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const policy = await call(runtime, 'POST', '/policies', {
    name: '工作区删除管控',
    rules: [
      { id: 'allow-all', effect: 'allow', actions: ['*'], resources: ['*'] },
      { id: 'deny-delete', effect: 'deny', actions: ['workspace.delete'], resources: ['workspace:*'] },
    ],
  });
  assert.equal(policy.status, 201);
  const policyId = policy.body.data.id;

  const denied = await call(runtime, 'POST', `/policies/${policyId}/simulate`, {
    request: { action: 'workspace.delete', resource: 'workspace:42' },
  });
  assert.equal(denied.body.data.decision, 'DENY');
  assert.deepEqual(denied.body.data.matchedRuleIds, ['deny-delete']);

  const allowed = await call(runtime, 'POST', `/policies/${policyId}/simulate`, {
    request: { action: 'workspace.read', resource: 'workspace:42' },
  });
  assert.equal(allowed.body.data.decision, 'ALLOW');
  assert.deepEqual(allowed.body.data.matchedRuleIds, ['allow-all']);

  // 完全没命中的 action → 默认拒绝（fail-closed）；这里换一份不含 allow-all 的规则
  const nothing = await call(runtime, 'POST', `/policies/${policyId}/simulate`, {
    rules: [{ id: 'only-delete', effect: 'deny', actions: ['workspace.delete'], resources: ['workspace:*'] }],
    request: { action: 'billing.refund', resource: 'invoice:1' },
  });
  assert.equal(nothing.body.data.decision, 'DENY');
  assert.match(nothing.body.data.reason, /默认拒绝/);

  const conditional = await call(runtime, 'POST', `/policies/${policyId}/simulate`, {
    rules: [
      { id: 'cn-gold', effect: 'allow', actions: ['task.create'], resources: ['task:*'], conditions: { region: 'cn', tier: 'gold' } },
    ],
    request: { action: 'task.create', resource: 'task:1', attributes: { region: 'cn', tier: 'gold' } },
  });
  assert.equal(conditional.body.data.decision, 'ALLOW');

  const missingAttr = await call(runtime, 'POST', `/policies/${policyId}/simulate`, {
    rules: [
      { id: 'cn-gold', effect: 'allow', actions: ['task.create'], resources: ['task:*'], conditions: { region: 'cn', tier: 'gold' } },
    ],
    request: { action: 'task.create', resource: 'task:1', attributes: { region: 'cn' } },
  });
  assert.equal(missingAttr.body.data.decision, 'DENY');
});

test('BPM 回调：配置密钥后，没签名/签名错/时间戳过期都拒绝，正确才接收', async () => {
  process.env.ROAM_BPM_SECRET = 'bpm-secret';
  try {
    const app = buildServer({ clock: T0 });
    const payload = { approvalId: 'ap_sig_1', verdict: 'APPROVED' };
    const raw = JSON.stringify(payload);
    const now = Date.now();
    const goodSignature = createHmac('sha256', 'bpm-secret').update(`${now}.${raw}`).digest('hex');

    const missing = await app.inject({
      method: 'POST',
      url: '/api/roam/v1/integrations/bpm/callback',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer token',
        'x-tenant-id': 'tenant-sec',
        'x-scopes': '*',
        'idempotency-key': 'idem-bpm-1',
      },
      payload: raw,
    });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.json().error.code, 'SIGNATURE_MISSING');

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/roam/v1/integrations/bpm/callback',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer token',
        'x-tenant-id': 'tenant-sec',
        'x-scopes': '*',
        'idempotency-key': 'idem-bpm-2',
        'x-bpm-signature': 'deadbeef',
        'x-bpm-timestamp': String(now),
      },
      payload: raw,
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'SIGNATURE_INVALID');

    const stale = await app.inject({
      method: 'POST',
      url: '/api/roam/v1/integrations/bpm/callback',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer token',
        'x-tenant-id': 'tenant-sec',
        'x-scopes': '*',
        'idempotency-key': 'idem-bpm-3',
        'x-bpm-signature': goodSignature,
        'x-bpm-timestamp': String(now - 3600_000),
      },
      payload: raw,
    });
    assert.equal(stale.statusCode, 401);
    assert.equal(stale.json().error.code, 'REPLAY_WINDOW_EXCEEDED');

    const ok = await app.inject({
      method: 'POST',
      url: '/api/roam/v1/integrations/bpm/callback',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer token',
        'x-tenant-id': 'tenant-sec',
        'x-scopes': '*',
        'idempotency-key': 'idem-bpm-4',
        'x-bpm-signature': goodSignature,
        'x-bpm-timestamp': String(now),
      },
      payload: raw,
    });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.json()));
    assert.equal(ok.json().data.verdict, 'APPROVED');
  } finally {
    delete process.env.ROAM_BPM_SECRET;
  }
});

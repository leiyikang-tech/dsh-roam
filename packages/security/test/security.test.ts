/**
 * 安全原语测试：验签、时间窗、租约、设备风险、策略判定。
 *
 * 这些是"协议没定但逻辑能定"的部分，所以测到边界为止：
 * 正确签名要过，任何一字节改动都要失败；时间窗边界、一次性租约、deny 优先、
 * 默认拒绝——每条都单独成例，避免以后改实现时悄悄放宽。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluatePolicy,
  gradeDeviceRisk,
  hmacAttestationVerifier,
  noopAttestationVerifier,
  redeemLease,
  signBpmPayload,
  verifyBpmSignature,
  type LeaseRecord,
  type PolicyRule,
} from '../src/index.ts';

const NOW = Date.parse('2026-12-27T00:00:00.000Z');
const SECRET = 'bpm-secret';

test('BPM 验签：正确签名通过', () => {
  const body = JSON.stringify({ approvalId: 'ap_1', verdict: 'APPROVED' });
  const timestamp = String(NOW);
  const signature = signBpmPayload({ body, timestamp, secret: SECRET });
  const result = verifyBpmSignature({ body, signature, timestamp, secret: SECRET, nowMs: NOW });
  assert.deepEqual(result, { ok: true });
});

test('BPM 验签：body 改一个字节就失败', () => {
  const body = JSON.stringify({ approvalId: 'ap_1', verdict: 'APPROVED' });
  const timestamp = String(NOW);
  const signature = signBpmPayload({ body, timestamp, secret: SECRET });
  const tampered = body.replace('APPROVED', 'APPROVED ');
  const result = verifyBpmSignature({ body: tampered, signature, timestamp, secret: SECRET, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.equal((result as any).code, 'SIGNATURE_INVALID');
});

test('BPM 验签：换密钥失败（防止跨租户串签）', () => {
  const body = '{"a":1}';
  const timestamp = String(NOW);
  const signature = signBpmPayload({ body, timestamp, secret: 'other-secret' });
  const result = verifyBpmSignature({ body, signature, timestamp, secret: SECRET, nowMs: NOW });
  assert.equal(result.ok, false);
  assert.equal((result as any).code, 'SIGNATURE_INVALID');
});

test('BPM 验签：时间窗边界（等于窗口通过，超一秒失败）', () => {
  const body = '{"a":1}';
  const timestamp = String(NOW - 300_000);
  const signature = signBpmPayload({ body, timestamp, secret: SECRET });

  const edge = verifyBpmSignature({ body, signature, timestamp, secret: SECRET, nowMs: NOW });
  assert.equal(edge.ok, true, '正好 300s 应通过');

  const stale = verifyBpmSignature({ body, signature, timestamp, secret: SECRET, nowMs: NOW + 1 });
  assert.equal(stale.ok, false);
  assert.equal((stale as any).code, 'REPLAY_WINDOW_EXCEEDED');
});

test('BPM 验签：过期请求即使签名正确也拒绝（先判时间窗）', () => {
  const body = '{"a":1}';
  const timestamp = String(NOW - 10_000);
  const signature = signBpmPayload({ body, timestamp, secret: SECRET });
  const result = verifyBpmSignature({ body, signature, timestamp, secret: SECRET, nowMs: NOW, maxSkewSeconds: 5 });
  assert.equal((result as any).code, 'REPLAY_WINDOW_EXCEEDED');
});

test('BPM 验签：支持 sha256= 前缀，缺参数报 INVALID_ARGUMENT', () => {
  const body = '{"a":1}';
  const timestamp = String(NOW);
  const raw = signBpmPayload({ body, timestamp, secret: SECRET });
  assert.equal(verifyBpmSignature({ body, signature: `sha256=${raw}`, timestamp, secret: SECRET, nowMs: NOW }).ok, true);

  const missing = verifyBpmSignature({ body: '', signature: raw, timestamp, secret: SECRET, nowMs: NOW });
  assert.equal((missing as any).code, 'INVALID_ARGUMENT');
});

const lease = (overrides: Partial<LeaseRecord> = {}): LeaseRecord => ({
  leaseId: 'lease_1',
  audience: 'dsh-roam',
  state: 'ISSUED',
  issuedAtMs: NOW - 1000,
  expiresAtMs: NOW + 60_000,
  credentialRef: 'vault://dsh-roam/cred_1',
  ...overrides,
});

test('租约：正常换取只返回引用，状态变 REDEEMED', () => {
  const result = redeemLease({ lease: lease(), audience: 'dsh-roam', nowMs: NOW });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.credentialRef, 'vault://dsh-roam/cred_1');
    assert.equal(result.lease.state, 'REDEEMED');
    assert.equal(result.lease.redeemedAtMs, NOW);
  }
});

test('租约：一次性——换过再换被拒', () => {
  const result = redeemLease({ lease: lease({ state: 'REDEEMED', redeemedAtMs: NOW - 1 }), audience: 'dsh-roam', nowMs: NOW });
  assert.equal((result as any).code, 'LEASE_ALREADY_REDEEMED');
});

test('租约：过期、撤销、audience 不匹配、不存在各有稳定错误码', () => {
  assert.equal((redeemLease({ lease: null, audience: 'x', nowMs: NOW }) as any).code, 'LEASE_NOT_FOUND');
  assert.equal((redeemLease({ lease: lease({ state: 'REVOKED' }), audience: 'dsh-roam', nowMs: NOW }) as any).code, 'LEASE_REVOKED');
  assert.equal((redeemLease({ lease: lease({ expiresAtMs: NOW }), audience: 'dsh-roam', nowMs: NOW }) as any).code, 'LEASE_EXPIRED');
  assert.equal((redeemLease({ lease: lease(), audience: 'other', nowMs: NOW }) as any).code, 'AUDIENCE_MISMATCH');
});

test('设备证明：没配校验器时一律未证明（fail-closed）', async () => {
  const verdict = await noopAttestationVerifier.verify({
    deviceId: 'dev_1',
    attestation: { type: 'x', payload: 'p' },
    nowMs: NOW,
  });
  assert.equal(verdict.verified, false);
  assert.equal((verdict as any).code, 'NO_VERIFIER');
});

test('设备证明：HMAC 校验器认签名，改负载即失败', async () => {
  const verifier = hmacAttestationVerifier('attest-secret');
  const payload = 'device-fingerprint-1';
  const signature = (await import('node:crypto')).createHmac('sha256', 'attest-secret').update(`dev_1.${payload}`).digest('hex');

  const good = await verifier.verify({ deviceId: 'dev_1', attestation: { type: 'hmac', payload, signature }, nowMs: NOW });
  assert.equal(good.verified, true);

  const bad = await verifier.verify({ deviceId: 'dev_1', attestation: { type: 'hmac', payload: `${payload}x`, signature }, nowMs: NOW });
  assert.equal(bad.verified, false);
  assert.equal((bad as any).code, 'SIGNATURE_INVALID');
});

test('设备风险：高危信号一票制 HIGH，未证明最多 MEDIUM，证明过才 LOW', async () => {
  const verified = { verified: true as const, method: 'hmac' };
  const unverified = { verified: false as const, code: 'NO_VERIFIER' as const, message: 'x' };

  assert.equal(gradeDeviceRisk({ signals: { rooted: true }, attestation: verified }).riskLevel, 'HIGH');
  assert.equal(gradeDeviceRisk({ signals: {}, attestation: unverified }).riskLevel, 'MEDIUM');
  assert.equal(gradeDeviceRisk({ signals: { unknownAttestation: true }, attestation: unverified }).riskLevel, 'HIGH');
  assert.equal(gradeDeviceRisk({ signals: {}, attestation: verified }).riskLevel, 'LOW');
});

test('策略：deny 优先于 allow（多给一条 allow 也绕不过去）', () => {
  const rules: PolicyRule[] = [
    { id: 'r-allow-all', effect: 'allow', actions: ['*'], resources: ['*'] },
    { id: 'r-deny-delete', effect: 'deny', actions: ['workspace.delete'], resources: ['workspace:*'] },
  ];
  const decision = evaluatePolicy(rules, { action: 'workspace.delete', resource: 'workspace:42' });
  assert.equal(decision.decision, 'DENY');
  assert.deepEqual(decision.matchedRuleIds, ['r-deny-delete']);
});

test('策略：没有规则命中默认拒绝', () => {
  const decision = evaluatePolicy([], { action: 'x', resource: 'y' });
  assert.equal(decision.decision, 'DENY');
  assert.match(decision.reason, /默认拒绝/);
});

test('策略：条件全部满足才命中；请求缺少条件属性不命中', () => {
  const rules: PolicyRule[] = [
    { id: 'r-region', effect: 'allow', actions: ['task.create'], resources: ['task:*'], conditions: { region: 'cn', tier: 'gold' } },
  ];
  assert.equal(
    evaluatePolicy(rules, { action: 'task.create', resource: 'task:1', attributes: { region: 'cn', tier: 'gold' } }).decision,
    'ALLOW',
  );
  assert.equal(
    evaluatePolicy(rules, { action: 'task.create', resource: 'task:1', attributes: { region: 'cn' } }).decision,
    'DENY',
  );
  assert.equal(
    evaluatePolicy(rules, { action: 'task.create', resource: 'task:1', attributes: { region: 'cn', tier: 'silver' } }).decision,
    'DENY',
  );
});

test('策略：通配符匹配 action 前缀与全通配', () => {
  const rules: PolicyRule[] = [{ id: 'r-prefix', effect: 'allow', actions: ['task.*'], resources: ['*'] }];
  assert.equal(evaluatePolicy(rules, { action: 'task.update', resource: 'task:9' }).decision, 'ALLOW');
  assert.equal(evaluatePolicy(rules, { action: 'workspace.delete', resource: 'task:9' }).decision, 'DENY');
});

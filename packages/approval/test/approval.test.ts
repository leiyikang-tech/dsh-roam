import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ApprovalError,
  authorizationRefOf,
  decide,
  evaluate,
  expiresAtOf,
  type ApprovalRequest,
} from '../src/index.ts';

const T0 = new Date('2026-12-27T00:00:00.000Z');
const AT = { now: T0 };

function request(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'apr_1',
    tenantId: 'tenant-1',
    requesterId: 'alice',
    operation: 'workspace.export',
    targetDigest: 'sha256:abc123',
    policy: { requiredApprovals: 2, approverRoles: ['owner', 'security'], expiresInSeconds: 3600, escalateAfterSeconds: 600 },
    createdAt: T0.toISOString(),
    decisions: [],
    ...over,
  };
}

const approve = (principalId: string, nonce: string, role = 'owner', at = T0.toISOString()) => ({
  principalId,
  role,
  decision: 'approve' as const,
  nonce,
  at,
});

test('2-of-3：两个人各自批准后才算通过，一人重复只算一次', () => {
  let req = request();
  assert.equal(evaluate(req, T0).status, 'PENDING');

  req = decide(req, approve('bob', 'n1'), AT);
  assert.equal(evaluate(req, T0).approvals, 1);
  assert.equal(evaluate(req, T0).remaining, 1);

  assert.throws(
    () => decide(req, approve('bob', 'n2'), AT),
    (error: unknown) => error instanceof ApprovalError && error.code === 'DUPLICATE_APPROVER',
  );

  req = decide(req, approve('carol', 'n3', 'security'), AT);
  const state = evaluate(req, T0);
  assert.equal(state.status, 'APPROVED');
  assert.deepEqual(state.approvers.sort(), ['bob', 'carol']);
  assert.equal(state.remaining, 0);
});

test('四眼原则：发起人不能批准自己的请求', () => {
  const req = request();
  assert.throws(
    () => decide(req, approve('alice', 'n1'), AT),
    (error: unknown) => error instanceof ApprovalError && error.code === 'SELF_APPROVAL',
  );

  const allowed = request({ policy: { ...request().policy, allowRequester: true } });
  const after = decide(allowed, approve('alice', 'n1'), AT);
  assert.equal(evaluate(after, T0).approvals, 1);
});

test('职责校验：角色不在允许列表即拒', () => {
  const req = request();
  assert.throws(
    () => decide(req, approve('dave', 'n1', 'viewer'), AT),
    (error: unknown) => error instanceof ApprovalError && error.code === 'ROLE_NOT_ALLOWED',
  );
});

test('一票否决：任一 reject 立即终止，后续决定不再接受', () => {
  let req = decide(request(), approve('bob', 'n1'), AT);
  req = decide(req, { principalId: 'carol', role: 'security', decision: 'reject', nonce: 'n2', at: T0.toISOString(), reason: '风险太高' }, AT);

  const state = evaluate(req, T0);
  assert.equal(state.status, 'REJECTED');
  assert.equal(authorizationRefOf(req, T0), null);

  assert.throws(
    () => decide(req, approve('erin', 'n3'), AT),
    (error: unknown) => error instanceof ApprovalError && error.code === 'ALREADY_DECIDED',
  );
});

test('过期即拒：超过有效期后不再接受批准，且不给执行凭据', () => {
  const req = request();
  const late = new Date(Date.parse(expiresAtOf(req)) + 1000);
  assert.equal(evaluate(req, late).status, 'EXPIRED');
  assert.throws(
    () => decide(req, approve('bob', 'n1'), { now: late }),
    (error: unknown) => error instanceof ApprovalError && error.code === 'EXPIRED',
  );
  assert.equal(authorizationRefOf(req, late), null);
});

test('临近过期标记 ESCALATED，便于升级审批人', () => {
  const req = request();
  const nearExpiry = new Date(T0.getTime() + 3600_000 - 300_000);
  assert.equal(evaluate(req, nearExpiry).status, 'ESCALATED');
});

test('摘要绑定：目标操作变了，批准不适用', () => {
  const req = request();
  assert.throws(
    () => decide(req, approve('bob', 'n1'), { now: T0, targetDigest: 'sha256:other' }),
    (error: unknown) => error instanceof ApprovalError && error.code === 'DIGEST_MISMATCH',
  );
});

test('防重放：同一个 nonce 不能用于两个决定', () => {
  const req = decide(request(), approve('bob', 'n1'), AT);
  assert.throws(
    () => decide(req, approve('carol', 'n1', 'security'), AT),
    (error: unknown) => error instanceof ApprovalError && error.code === 'NONCE_REPLAYED',
  );
});

test('通过后给出执行凭据引用，且与摘要绑定', () => {
  let req = decide(request(), approve('bob', 'n1'), AT);
  req = decide(req, approve('carol', 'n2', 'security'), AT);
  const ref = authorizationRefOf(req, T0);
  assert.ok(ref?.startsWith('authz_apr_1_'));
  assert.ok(ref?.includes('sha256:abc12'.slice(0, 12)));
});

test('批准记录不可变：decide 返回新对象', () => {
  const original = request();
  const next = decide(original, approve('bob', 'n1'), AT);
  assert.equal(original.decisions.length, 0);
  assert.equal(next.decisions.length, 1);
});

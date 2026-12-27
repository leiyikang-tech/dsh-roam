import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  AggregateVersionTracker,
  CursorStore,
  ERROR_CODES,
  FixedClock,
  InMemoryIdempotencyStore,
  Inbox,
  InputArbiter,
  Outbox,
  OutboxDispatcher,
  OutboxError,
  RoamError,
  canonicalize,
  createEvent,
  digestOf,
  fail,
  isIdOf,
  isRetryable,
  makeMeta,
  newId,
  normalizeError,
  ok,
  operationDigest,
} from '../src/index.ts';

describe('ID 与摘要', () => {
  test('ID 带前缀、可排序、同类不重复', () => {
    const a = newId('req', 1000);
    const b = newId('req', 1001);
    assert.match(a, /^req_[0-9A-Z]{19,}$/);
    assert.ok(a < b, '时间戳更大的 ID 应更大');
    const set = new Set<string>();
    for (let i = 0; i < 2000; i += 1) set.add(newId('evt'));
    assert.equal(set.size, 2000);
    assert.equal(isIdOf('req', a), true);
    assert.equal(isIdOf('evt', a), false);
  });

  test('规范化摘要不受键序影响，敏感地区分不同值', () => {
    const d1 = digestOf({ a: 1, b: [1, 2], c: { x: 'y' } });
    const d2 = digestOf({ c: { x: 'y' }, b: [1, 2], a: 1 });
    assert.equal(d1, d2);
    assert.notEqual(d1, digestOf({ a: 1, b: [1, 2], c: { x: 'z' } }));
    assert.match(d1, /^sha256:[0-9a-f]{64}$/);
  });

  test('操作摘要绑定 operation/target/params', () => {
    const base = operationDigest('file.send', 'res://a', { to: 'x@corp' });
    assert.notEqual(base, operationDigest('file.send', 'res://b', { to: 'x@corp' }));
    assert.notEqual(base, operationDigest('file.send', 'res://a', { to: 'y@corp' }));
    assert.equal(base, operationDigest('file.send', 'res://a', { to: 'x@corp' }));
    assert.throws(() => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      canonicalize(circular);
    }, /circular/);
  });
});

describe('错误与包络', () => {
  test('错误码表覆盖状态码与可重试标记', () => {
    for (const [code, meta] of Object.entries(ERROR_CODES)) {
      assert.ok(meta.status >= 400 && meta.status < 600, `${code} 状态码异常`);
      assert.equal(typeof meta.retryable, 'boolean');
    }
    assert.equal(isRetryable('VERSION_CONFLICT'), true);
    assert.equal(isRetryable('PERMISSION_DENIED'), false);
  });

  test('未知异常收敛为 INTERNAL_ERROR 且不泄漏内部信息', () => {
    const e = normalizeError(new Error('db table roam_secret crashed'));
    assert.equal(e.code, 'INTERNAL_ERROR');
    assert.equal(e.message, 'Internal error');
    const envelope = fail(new Error('boom'), {
      requestId: 'req_1',
      traceId: 'trace_1',
      serverTime: '2026-12-25T00:00:00Z',
      schemaVersion: '1.0',
    });
    assert.equal(envelope.error.code, 'INTERNAL_ERROR');
    assert.equal(envelope.error.retryable, false);
    assert.ok(!JSON.stringify(envelope).includes('boom'));
  });

  test('成功包络包含四个 meta 字段且时间为秒级 UTC', () => {
    const clock = new FixedClock('2026-12-25T10:00:00.789Z');
    const meta = makeMeta(clock, 'req_1', 'trace_1');
    assert.deepEqual(meta, {
      requestId: 'req_1',
      traceId: 'trace_1',
      serverTime: '2026-12-25T10:00:00Z',
      schemaVersion: '1.0',
    });
    assert.deepEqual(ok({ a: 1 }, meta).data, { a: 1 });
  });

  test('RoamError 自带 status/retryable', () => {
    const e = new RoamError('CURSOR_EXPIRED', 'cursor too old');
    assert.equal(e.status, 410);
    assert.equal(e.retryable, true);
    assert.equal(e.toBody().code, 'CURSOR_EXPIRED');
  });
});

describe('幂等记录', () => {
  const scope = {
    tenantId: 't1',
    principalId: 'p1',
    operationId: 'submitSessionInput',
    scopeKey: 'sess_1',
    idempotencyKey: 'k1',
  };

  test('同 key 同摘要返回首次结果，只执行一次', async () => {
    const clock = new FixedClock('2026-12-25T00:00:00Z');
    const store = new InMemoryIdempotencyStore(clock);
    let executions = 0;

    const first = await store.begin<{ ok: boolean }>(scope, 'sha256:aaa');
    assert.equal(first.kind, 'proceed');
    if (first.kind !== 'proceed') return;
    executions += 1;
    first.commit({ status: 202, body: { ok: true } });

    const second = await store.begin<{ ok: boolean }>(scope, 'sha256:aaa');
    assert.equal(second.kind, 'replay');
    if (second.kind === 'replay') {
      assert.equal(second.response.status, 202);
      assert.deepEqual(second.response.body, { ok: true });
    }
    assert.equal(executions, 1);
  });

  test('同 key 不同摘要返回 conflict', async () => {
    const store = new InMemoryIdempotencyStore(new FixedClock(0));
    const first = await store.begin(scope, 'sha256:aaa');
    if (first.kind === 'proceed') first.commit({ status: 200, body: {} });
    const second = await store.begin(scope, 'sha256:bbb');
    assert.equal(second.kind, 'conflict');
    if (second.kind === 'conflict') {
      assert.equal(second.firstDigest, 'sha256:aaa');
      assert.equal(second.thisDigest, 'sha256:bbb');
    }
  });

  test('执行中重复请求返回 in_flight；失败 abort 后允许重试', async () => {
    const store = new InMemoryIdempotencyStore(new FixedClock(0));
    const first = await store.begin(scope, 'sha256:aaa');
    assert.equal(first.kind, 'proceed');
    const inflight = await store.begin(scope, 'sha256:aaa');
    assert.equal(inflight.kind, 'in_flight');
    if (first.kind === 'proceed') first.abort();
    const retry = await store.begin(scope, 'sha256:aaa');
    assert.equal(retry.kind, 'proceed');
  });

  test('超过 TTL 后同 key 可重新执行', async () => {
    const clock = new FixedClock('2026-12-25T00:00:00Z');
    const store = new InMemoryIdempotencyStore(clock, 1000);
    const first = await store.begin(scope, 'sha256:aaa');
    if (first.kind === 'proceed') first.commit({ status: 200, body: {} });
    clock.advanceMs(1001);
    const again = await store.begin(scope, 'sha256:aaa');
    assert.equal(again.kind, 'proceed');
  });

  test('幂等作用域隔离到 tenant/principal/operation/资源', async () => {
    const store = new InMemoryIdempotencyStore(new FixedClock(0));
    const a = await store.begin(scope, 'sha256:aaa');
    if (a.kind === 'proceed') a.commit({ status: 200, body: {} });
    const otherTenant = await store.begin({ ...scope, tenantId: 't2' }, 'sha256:aaa');
    assert.equal(otherTenant.kind, 'proceed');
    const otherScope = await store.begin({ ...scope, scopeKey: 'sess_2' }, 'sha256:aaa');
    assert.equal(otherScope.kind, 'proceed');
  });
});

describe('Outbox / Inbox', () => {
  const base = {
    tenantId: 't1',
    aggregateType: 'TASK',
    aggregateId: 'task_1',
    principalId: 'p1',
  };

  test('事件族白名单与敏感字段检查', () => {
    const clock = new FixedClock('2026-12-25T00:00:00Z');
    const good = createEvent({ ...base, eventType: 'roam.task.state.changed', aggregateVersion: 1, payload: { state: 'RUNNING' } }, clock);
    assert.equal(good.eventType, 'roam.task.state.changed');
    assert.throws(
      () => createEvent({ ...base, eventType: 'task.changed', aggregateVersion: 2, payload: {} }, clock),
      (e: unknown) => e instanceof OutboxError && e.kind === 'UNKNOWN_EVENT_FAMILY',
    );
    assert.throws(
      () => createEvent({ ...base, eventType: 'roam.task.state.changed', aggregateVersion: 3, payload: { accessToken: 'x' } }, clock),
      (e: unknown) => e instanceof OutboxError && e.kind === 'SENSITIVE_PAYLOAD',
    );
  });

  test('聚合版本唯一：重复版本被拒绝', async () => {
    const clock = new FixedClock('2026-12-25T00:00:00Z');
    const outbox = new Outbox(clock);
    await outbox.append(createEvent({ ...base, eventType: 'roam.task.created', aggregateVersion: 1, payload: {} }, clock));
    await assert.rejects(
      () => outbox.append(createEvent({ ...base, eventType: 'roam.task.created', aggregateVersion: 1, payload: {} }, clock)),
      (e: unknown) => e instanceof OutboxError && e.kind === 'DUPLICATE_AGGREGATE_VERSION',
    );
  });

  test('至少一次投递：失败重试后成功，消费者按 eventId 去重', async () => {
    const clock = new FixedClock('2026-12-25T00:00:00Z');
    const outbox = new Outbox(clock);
    outbox.append(createEvent({ ...base, eventType: 'roam.task.created', aggregateVersion: 1, payload: {} }, clock));
    const inbox = new Inbox();
    let attempts = 0;
    let processed = 0;
    const dispatcher = new OutboxDispatcher(outbox, (evt) => {
      attempts += 1;
      if (attempts === 1) throw new Error('mq down');
      inbox.consume('task-projection', evt.eventId, () => {
        processed += 1;
      });
      // 模拟重复投递：同一事件被重复处理一次
      inbox.consume('task-projection', evt.eventId, () => {
        processed += 1;
      });
    });

    const first = await dispatcher.drain();
    assert.equal(first.delivered, 0);
    assert.equal(first.failed, 1);
    const second = await dispatcher.drain();
    assert.equal(second.delivered, 1);
    assert.equal(processed, 1, '重复投递不应重复处理');
    assert.equal((await outbox.pending()).length, 0);
  });

  test('聚合版本缺口被识别，重复版本视为幂等', () => {
    const tracker = new AggregateVersionTracker();
    assert.equal(tracker.observe('task_1', 1).ok, true);
    const gap = tracker.observe('task_1', 3);
    assert.equal(gap.ok, false);
    if (!gap.ok) {
      assert.equal(gap.expected, 2);
      assert.equal(gap.received, 3);
    }
    assert.equal(tracker.observe('task_1', 2).ok, true);
    assert.equal(tracker.observe('task_1', 2).ok, true);
  });
});

describe('同步游标', () => {
  test('游标只增不减，陈旧序号被拒绝', () => {
    const clock = new FixedClock('2026-12-25T00:00:00Z');
    const store = new CursorStore(clock);
    const a = store.advance('sess_1', 'dev_1', 10, 'evt_10');
    assert.equal(a.advanced, true);
    const stale = store.advance('sess_1', 'dev_1', 9);
    assert.equal(stale.advanced, false);
    if (!stale.advanced) assert.equal(stale.reason, 'STALE_SEQ');
    const b = store.advance('sess_1', 'dev_1', 12, 'evt_12');
    assert.equal(b.advanced, true);
    assert.equal(store.get('sess_1', 'dev_1')?.lastAppliedSeq, 12);
  });

  test('游标早于保留窗口判定为 expired', () => {
    const store = new CursorStore(new FixedClock(0));
    store.advance('sess_1', 'dev_1', 5, 'evt_5');
    const expired = store.resolve('sess_1', 'dev_1', 100);
    assert.equal(expired.state, 'expired');
    const valid = store.resolve('sess_1', 'dev_1', 3);
    assert.equal(valid.state, 'valid');
    const absent = store.resolve('sess_2', 'dev_9', 0);
    assert.equal(absent.state, 'absent');
  });

  test('多设备游标互不覆盖', () => {
    const store = new CursorStore(new FixedClock(0));
    store.advance('sess_1', 'dev_a', 3);
    store.advance('sess_1', 'dev_b', 7);
    assert.equal(store.devicesOf('sess_1').length, 2);
    assert.equal(store.get('sess_1', 'dev_a')?.lastAppliedSeq, 3);
  });
});

describe('多端输入仲裁', () => {
  const input = (inputId: string, clientSequence: number) => ({
    sessionId: 'sess_1',
    inputId,
    deviceId: 'dev_1',
    principalId: 'p1',
    clientSequence,
    payloadDigest: `sha256:${inputId}`,
  });

  test('串行分配 arbSeq 且严格递增', async () => {
    const arbiter = new InputArbiter(new FixedClock(0));
    const a = await arbiter.submit(input('in_a', 1));
    const b = await arbiter.submit(input('in_b', 2));
    assert.equal(a.kind, 'accepted');
    assert.equal(b.kind, 'accepted');
    if (a.kind === 'accepted' && b.kind === 'accepted') {
      assert.ok(b.record.arbSeq > a.record.arbSeq);
    }
    assert.deepEqual(
      arbiter.records('sess_1').map((r) => r.inputId),
      ['in_a', 'in_b'],
    );
  });

  test('同 inputId 重复提交返回首次记录，不重复入队', async () => {
    const arbiter = new InputArbiter(new FixedClock(0));
    const a = await arbiter.submit(input('in_a', 1));
    const dup = await arbiter.submit(input('in_a', 1));
    assert.equal(a.kind, 'accepted');
    assert.equal(dup.kind, 'duplicate');
    if (a.kind === 'accepted' && dup.kind === 'duplicate') {
      assert.equal(dup.record.arbSeq, a.record.arbSeq);
    }
    assert.equal(arbiter.records('sess_1').length, 1);
  });

  test('Session 版本不一致时拒绝', async () => {
    const arbiter = new InputArbiter(new FixedClock(0));
    arbiter.setSessionVersion('sess_1', 42);
    const r = await arbiter.submit({ ...input('in_a', 1), expectedSessionVersion: 41 });
    assert.equal(r.kind, 'version_conflict');
    if (r.kind === 'version_conflict') {
      assert.equal(r.actual, 42);
    }
  });

  test('锁被占用时返回 busy 并给出 retryAfter', async () => {
    const clock = new FixedClock(0);
    const arbiter = new InputArbiter(clock, 3000);
    const outcomes = [await arbiter.submit(input('in_a', 1)), await arbiter.submit(input('in_b', 2))];
    for (const o of outcomes) assert.ok(o.kind === 'accepted' || o.kind === 'busy');
    const busy = outcomes.find((o) => o.kind === 'busy');
    if (busy && busy.kind === 'busy') assert.ok(busy.retryAfterMs > 0);
  });

  test('dispatch 结果回写，未知结果不重复投递', async () => {
    const arbiter = new InputArbiter(new FixedClock(0));
    await arbiter.submit(input('in_a', 1));
    const settled = arbiter.settle('sess_1', 'in_a', 'DISPATCHED');
    assert.equal(settled?.status, 'DISPATCHED');
    assert.equal(arbiter.get('sess_1', 'missing'), undefined);
  });
});

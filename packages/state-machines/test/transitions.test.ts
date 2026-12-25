import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MACHINES,
  apply,
  can,
  eventsFrom,
  findTransition,
  reachableStates,
  validateMachine,
} from '../src/index.ts';
import type { Machine } from '../src/index.ts';

const allowAll = () => true;
const denyAll = () => false;

for (const [name, machine] of Object.entries(MACHINES)) {
  describe(`${name} 状态机`, () => {
    const m = machine as Machine<string>;
    test('结构自检通过（状态/初始/终态/转换一致）', () => {
      const errors = validateMachine(m);
      assert.deepEqual(errors, [], errors.join('; '));
    });

    test('每个状态都能从初始状态到达', () => {
      const reachable = new Set<string>();
      for (const init of m.initial) {
        for (const s of reachableStates(m, init)) reachable.add(s);
      }
      const missing = m.states.filter((s) => !reachable.has(s));
      assert.deepEqual(missing, [], `不可达状态: ${missing.join(',')}`);
    });

    test('终态不可逆（对所有非自身状态返回 TERMINAL_IMMUTABLE）', () => {
      for (const term of m.terminal) {
        for (const target of m.states) {
          if (target === term) continue;
          const r = apply(m, term, target, { checkGuard: allowAll });
          assert.equal(r.ok, false);
          if (!r.ok) assert.equal(r.code, 'TERMINAL_IMMUTABLE', `${term}→${target}`);
        }
      }
    });

    test('穷举全部状态对：只有声明的转换被允许', () => {
      let legal = 0;
      let illegal = 0;
      for (const from of m.states) {
        for (const to of m.states) {
          if (from === to) {
            const r = apply(m, from, to, { checkGuard: allowAll });
            assert.equal(r.ok, true);
            if (r.ok) assert.equal(r.idempotent, true);
            continue;
          }
          const declared = findTransition(m, from, to);
          const r = apply(m, from, to, { checkGuard: allowAll });
          if (declared) {
            assert.equal(r.ok, true, `${from}→${to} 声明了却不可执行`);
            legal += 1;
          } else {
            assert.equal(r.ok, false, `${from}→${to} 未声明却可执行`);
            if (!r.ok) {
              assert.ok(
                r.code === 'ILLEGAL_TRANSITION' || r.code === 'TERMINAL_IMMUTABLE',
                `${from}→${to} 期望非法但得到 ${r.code}`,
              );
            }
            illegal += 1;
          }
          assert.equal(can(m, from, to), Boolean(declared));
        }
      }
      assert.ok(legal > 0, '至少存在一个合法转换');
      assert.ok(illegal > 0, '至少存在一个非法转换（确保穷举生效）');
    });

    test('带守卫的转换默认拒绝（fail-closed）', () => {
      const guarded = m.transitions.filter((t) => t.guard);
      for (const t of guarded) {
        const denied = apply(m, t.from, t.to, { checkGuard: denyAll });
        assert.equal(denied.ok, false);
        if (!denied.ok) assert.equal(denied.code, 'GUARD_REJECTED');

        const allowed = apply(m, t.from, t.to, { checkGuard: allowAll });
        assert.equal(allowed.ok, true);

        const noEvaluator = apply(m, t.from, t.to);
        assert.equal(noEvaluator.ok, false, `${t.from}→${t.to} 未注入守卫时不应放行`);
      }
    });

    test('非终态至少有一个出口命令', () => {
      for (const s of m.states) {
        if (m.terminal.includes(s)) continue;
        assert.ok(eventsFrom(m, s).length > 0, `${s} 无可用命令`);
      }
    });
  });
}

describe('设计基线一致性（与说明书 5.4~5.6 对齐）', () => {
  test('Task: WAITING→RUNNING 必须带决策+委托守卫', () => {
    const t = findTransition(MACHINES.RootTask, 'WAITING', 'RUNNING');
    assert.ok(t, '缺少 WAITING→RUNNING 转换');
    assert.equal(t?.guard, 'decisionApprovedAndDelegationValid');
  });

  test('Task: FAILED→QUEUED 只允许 retry 类型且需对账守卫', () => {
    const t = findTransition(MACHINES.RootTask, 'FAILED', 'QUEUED');
    assert.equal(t?.kind, 'retry');
    assert.equal(t?.guard, 'retryAllowlistedAndSideEffectsReconciled');
  });

  test('Interaction: 终态不可回到 PENDING', () => {
    for (const term of MACHINES.Interaction.terminal) {
      const r = apply(MACHINES.Interaction, term, 'PENDING', { checkGuard: allowAll });
      assert.equal(r.ok, false);
    }
  });

  test('SideEffect: UNKNOWN 不能直接回到 IN_PROGRESS（必须先对账）', () => {
    const r = apply(MACHINES.SideEffect, 'UNKNOWN', 'IN_PROGRESS', { checkGuard: allowAll });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'ILLEGAL_TRANSITION');
  });

  test('Media: 扫描通过前不可达 AVAILABLE', () => {
    assert.equal(can(MACHINES.Media, 'CREATED', 'AVAILABLE'), false);
    assert.equal(can(MACHINES.Media, 'UPLOADING', 'AVAILABLE'), false);
    const r = apply(MACHINES.Media, 'UPLOADING', 'AVAILABLE', { checkGuard: allowAll });
    assert.equal(r.ok, false);
  });

  test('Host: 不允许 ONLINE 直接 DISABLED（必须先 DRAINING 且无活跃 Runtime）', () => {
    assert.equal(can(MACHINES.Host, 'ONLINE', 'DISABLED'), false);
  });

  test('BpmApproval 与 Interaction 是两套独立状态机', () => {
    assert.notEqual(MACHINES.BpmApproval.name, MACHINES.Interaction.name);
    const onlyInteraction = MACHINES.Interaction.states.filter(
      (s) => !(MACHINES.BpmApproval.states as readonly string[]).includes(s),
    );
    const onlyBpm = MACHINES.BpmApproval.states.filter(
      (s) => !(MACHINES.Interaction.states as readonly string[]).includes(s),
    );
    assert.deepEqual(onlyInteraction.sort(), ['CREATED', 'EXPIRED', 'NEEDS_INPUT']);
    assert.deepEqual(onlyBpm.sort(), ['SUBMITTED', 'TIMED_OUT']);
    // 同名状态不得共享转换定义：Interaction 允许 NEEDS_INPUT 回路，BPM 不允许
    assert.equal(can(MACHINES.BpmApproval, 'PENDING', 'NEEDS_INPUT'), false);
    assert.equal(can(MACHINES.Interaction, 'PENDING', 'SUBMITTED'), false);
  });
});

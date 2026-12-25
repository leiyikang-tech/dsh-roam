/**
 * 状态机骨架（Sprint 0）
 *
 * 对应《DSH Roam 系统设计说明书 V1.0》7.5 状态机总表与 5.4~5.6 机制章节。
 * 设计约束（不可放宽）：
 *  - 状态只能由唯一服务写入；本包只提供"转换表 + 判定"，不含持久化。
 *  - 终态不可逆（除显式新建实体）。
 *  - 非法转换一律返回 STATE_CONFLICT 语义，由 API 层映射为 409。
 *  - 相同状态的重复提交视为幂等重放，不修改状态。
 */

export type TransitionKind = 'command' | 'compensation' | 'retry';

export interface Transition<S extends string = string> {
  readonly from: S;
  readonly to: S;
  /** 触发该转换的命令/事件名，用于审计与幂等键构造 */
  readonly on: string;
  /** 命名守卫；由调用方注入判定函数，未提供时视为拒绝 */
  readonly guard?: string;
  readonly kind?: TransitionKind;
  /** 设计依据（文档章节），便于评审追溯 */
  readonly ref?: string;
}

export interface Machine<S extends string = string> {
  readonly name: string;
  readonly states: readonly S[];
  readonly initial: readonly S[];
  readonly terminal: readonly S[];
  readonly transitions: readonly Transition<S>[];
  readonly invariants?: readonly string[];
}

export type TransitionFailure =
  | 'UNKNOWN_STATE'
  | 'ILLEGAL_TRANSITION'
  | 'TERMINAL_IMMUTABLE'
  | 'GUARD_REJECTED';

export type TransitionResult<S extends string> =
  | { ok: true; state: S; idempotent: boolean; transition?: Transition<S> }
  | { ok: false; code: TransitionFailure; from: S; to: S; reason: string };

export type GuardEvaluator = (guard: string) => boolean;

export interface ApplyOptions {
  /** 守卫判定；缺省时任何带 guard 的转换都被拒绝（fail-closed） */
  checkGuard?: GuardEvaluator;
}

export function validateMachine<S extends string>(m: Machine<S>): string[] {
  const errors: string[] = [];
  const states = new Set<string>(m.states);
  if (states.size !== m.states.length) errors.push('duplicate state in states[]');
  for (const s of m.initial) if (!states.has(s)) errors.push(`initial state not declared: ${s}`);
  for (const s of m.terminal) {
    if (!states.has(s)) errors.push(`terminal state not declared: ${s}`);
  }
  const seen = new Set<string>();
  for (const t of m.transitions) {
    if (!states.has(t.from)) errors.push(`transition from unknown state: ${t.from}`);
    if (!states.has(t.to)) errors.push(`transition to unknown state: ${t.to}`);
    const key = `${t.from}->${t.to}`;
    if (seen.has(key)) errors.push(`duplicate transition: ${key}`);
    seen.add(key);
    if (m.terminal.includes(t.from) && t.from !== t.to) {
      errors.push(`transition out of terminal state: ${key}`);
    }
  }
  const unreachable = m.states.filter(
    (s) => !m.initial.includes(s) && !m.transitions.some((t) => t.to === s),
  );
  if (unreachable.length > 0) errors.push(`unreachable states: ${unreachable.join(',')}`);
  return errors;
}

export function can<S extends string>(m: Machine<S>, from: S, to: S): boolean {
  if (from === to) return m.states.includes(from);
  return m.transitions.some((t) => t.from === from && t.to === to);
}

export function findTransition<S extends string>(
  m: Machine<S>,
  from: S,
  to: S,
): Transition<S> | undefined {
  return m.transitions.find((t) => t.from === from && t.to === to);
}

export function eventsFrom<S extends string>(m: Machine<S>, from: S): string[] {
  return m.transitions.filter((t) => t.from === from).map((t) => t.on);
}

export function apply<S extends string>(
  m: Machine<S>,
  from: S,
  to: S,
  opts: ApplyOptions = {},
): TransitionResult<S> {
  if (!m.states.includes(from)) {
    return { ok: false, code: 'UNKNOWN_STATE', from, to, reason: `unknown state ${from}` };
  }
  if (!m.states.includes(to)) {
    return { ok: false, code: 'UNKNOWN_STATE', from, to, reason: `unknown state ${to}` };
  }
  if (from === to) {
    return { ok: true, state: to, idempotent: true };
  }
  if (m.terminal.includes(from)) {
    return {
      ok: false,
      code: 'TERMINAL_IMMUTABLE',
      from,
      to,
      reason: `${m.name} 状态 ${from} 为终态，不可转换为 ${to}`,
    };
  }
  const t = findTransition(m, from, to);
  if (!t) {
    return {
      ok: false,
      code: 'ILLEGAL_TRANSITION',
      from,
      to,
      reason: `${m.name} 不允许 ${from} → ${to}（可用命令：${eventsFrom(m, from).join(', ') || '无'}）`,
    };
  }
  if (t.guard && !(opts.checkGuard?.(t.guard) ?? false)) {
    return {
      ok: false,
      code: 'GUARD_REJECTED',
      from,
      to,
      reason: `${m.name} 转换 ${from} → ${to} 的守卫 ${t.guard} 未满足`,
    };
  }
  return { ok: true, state: to, idempotent: false, transition: t };
}

/** 从某状态出发可达的所有状态（含自身），用于测试与图示生成 */
export function reachableStates<S extends string>(m: Machine<S>, from: S): S[] {
  const seen = new Set<string>([from]);
  const queue: S[] = [from];
  while (queue.length > 0) {
    const cur = queue.shift() as S;
    for (const t of m.transitions) {
      if (t.from === cur && !seen.has(t.to)) {
        seen.add(t.to);
        queue.push(t.to);
      }
    }
  }
  return m.states.filter((s) => seen.has(s));
}

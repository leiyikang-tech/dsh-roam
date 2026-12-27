/**
 * 安全原语：BPM 回调验签、凭证租约、设备证明、策略判定。
 *
 * 这四个能力各自的**协议标准未定**（Q-05/Q-06/Q-07/Q-09），所以这里的做法是：
 *   - 把"可判定的逻辑"全部实现并测死（验签算法、时间窗、租约状态机、判定顺序）；
 *   - 把"依赖外部协议/服务"的部分收敛成**可插拔接口**，默认实现是 fail-closed
 *     （没有配置就不放行），而不是假装支持。
 *
 * 这样等标准定了，只需要替换适配器，判定逻辑和测试都不用重写。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------- BPM 验签

export interface BpmSignatureInput {
  /** 原始请求体（字节或字符串），必须与对方签名时用的完全一致 */
  body: string;
  /** 对方给的签名，十六进制；支持 "sha256=..." 前缀 */
  signature: string;
  /** 毫秒时间戳（字符串或数字），参与签名，防重放 */
  timestamp: string | number;
  secret: string;
  /** 允许的时间偏差，默认 300 秒 */
  maxSkewSeconds?: number;
  /** 服务端当前时间（毫秒），注入以便测试 */
  nowMs: number;
}

export type BpmVerifyResult =
  | { ok: true }
  | { ok: false; code: 'SIGNATURE_INVALID' | 'SIGNATURE_MISSING' | 'REPLAY_WINDOW_EXCEEDED' | 'INVALID_ARGUMENT'; message: string };

/** HMAC-SHA256(`${timestamp}.${body}`) —— 与常见 Webhook 签名一致 */
export function signBpmPayload(input: { body: string; timestamp: string | number; secret: string }): string {
  return createHmac('sha256', input.secret).update(`${input.timestamp}.${input.body}`).digest('hex');
}

export function verifyBpmSignature(input: BpmSignatureInput): BpmVerifyResult {
  const { body, signature, timestamp, secret, maxSkewSeconds = 300, nowMs } = input;
  // 缺签名/时间戳属于"没带凭证"，对外是 401；请求体或服务端密钥缺失才是 400
  if (!signature || timestamp === undefined || timestamp === null || timestamp === '') {
    return { ok: false, code: 'SIGNATURE_MISSING', message: '缺少 x-bpm-signature 或 x-bpm-timestamp' };
  }
  if (!body || !secret) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: '请求体或服务端密钥缺失' };
  }

  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, code: 'INVALID_ARGUMENT', message: 'timestamp 必须是毫秒数' };

  const skewMs = Math.abs(nowMs - ts);
  if (skewMs > maxSkewSeconds * 1000) {
    // 先判时间窗：过期请求即使签名正确也不接受，避免"迟到的重放"
    return {
      ok: false,
      code: 'REPLAY_WINDOW_EXCEEDED',
      message: `时间戳偏差 ${Math.round(skewMs / 1000)}s 超过窗口 ${maxSkewSeconds}s`,
    };
  }

  const provided = signature.startsWith('sha256=') ? signature.slice('sha256='.length) : signature;
  const expected = signBpmPayload({ body, timestamp, secret });

  const providedBuf = Buffer.from(provided, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { ok: false, code: 'SIGNATURE_INVALID', message: '签名不匹配' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- 凭证租约

export type LeaseState = 'ISSUED' | 'REDEEMED' | 'EXPIRED' | 'REVOKED';

export interface LeaseRecord {
  leaseId: string;
  audience: string;
  state: LeaseState;
  issuedAtMs: number;
  expiresAtMs: number;
  credentialRef: string;
  redeemedAtMs?: number;
}

export type LeaseRedeemResult =
  | { ok: true; credentialRef: string; lease: LeaseRecord }
  | { ok: false; code: 'LEASE_NOT_FOUND' | 'LEASE_EXPIRED' | 'LEASE_REVOKED' | 'LEASE_ALREADY_REDEEMED' | 'AUDIENCE_MISMATCH'; message: string };

/**
 * 租约换取：一次性的，且永不返回密钥本身（只回 credentialRef）。
 * 顺序很重要：先查状态，再查到期的，最后比 audience——错误码才稳定。
 */
export function redeemLease(input: {
  lease: LeaseRecord | null;
  audience: string;
  nowMs: number;
}): LeaseRedeemResult {
  const { lease, audience, nowMs } = input;
  if (!lease) return { ok: false, code: 'LEASE_NOT_FOUND', message: '租约不存在' };
  if (lease.state === 'REVOKED') return { ok: false, code: 'LEASE_REVOKED', message: '租约已被撤销' };
  if (lease.state === 'REDEEMED') return { ok: false, code: 'LEASE_ALREADY_REDEEMED', message: '租约已使用过（一次性）' };
  if (lease.state === 'EXPIRED' || nowMs >= lease.expiresAtMs) {
    return { ok: false, code: 'LEASE_EXPIRED', message: '租约已过期' };
  }
  if (lease.audience !== audience) {
    return { ok: false, code: 'AUDIENCE_MISMATCH', message: `租约只签发给 ${lease.audience}` };
  }
  return {
    ok: true,
    credentialRef: lease.credentialRef,
    lease: { ...lease, state: 'REDEEMED', redeemedAtMs: nowMs },
  };
}

// ---------------------------------------------------------------- 设备证明

export interface AttestationBlob {
  /** 证明类型，例如 "play-integrity" / "devicecheck" / "self-signed" */
  type: string;
  /** 原始证明负载（base64 或 JSON 字符串） */
  payload: string;
  /** 设备给出的签名 */
  signature?: string;
}

export type AttestationVerdict =
  | { verified: true; method: string }
  | { verified: false; code: 'NO_VERIFIER' | 'UNKNOWN_ATTESTATION' | 'SIGNATURE_INVALID'; message: string };

/** 可插拔：真实集成时换成厂商 SDK 的校验 */
export interface AttestationVerifier {
  name: string;
  verify(input: { deviceId: string; attestation: AttestationBlob; nowMs: number }): Promise<AttestationVerdict>;
}

/** 默认：不认任何证明（fail-closed），把"没接"说清楚，而不是默认为可信 */
export const noopAttestationVerifier: AttestationVerifier = {
  name: 'none',
  async verify() {
    return { verified: false, code: 'NO_VERIFIER', message: '未配置设备证明校验器，一律视为未证明' };
  },
};

/** 开发/测试用：共享密钥 HMAC，验证签名与 payload 绑定 */
export function hmacAttestationVerifier(secret: string): AttestationVerifier {
  return {
    name: 'hmac-shared-secret',
    async verify({ deviceId, attestation }) {
      if (!attestation?.payload) return { verified: false, code: 'UNKNOWN_ATTESTATION', message: '缺少 payload' };
      if (!attestation.signature) return { verified: false, code: 'SIGNATURE_INVALID', message: '缺少签名' };
      const expected = createHmac('sha256', secret).update(`${deviceId}.${attestation.payload}`).digest('hex');
      const provided = attestation.signature.startsWith('sha256=')
        ? attestation.signature.slice('sha256='.length)
        : attestation.signature;
      const a = Buffer.from(provided, 'hex');
      const b = Buffer.from(expected, 'hex');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return { verified: false, code: 'SIGNATURE_INVALID', message: '证明签名不匹配' };
      }
      return { verified: true, method: 'hmac-shared-secret' };
    },
  };
}

/**
 * 风险分级：证明通过才可能 LOW；高危信号一票制 HIGH；
 * 其余是 MEDIUM（"没证明"不等于"高风险"，但绝不是 LOW）。
 */
export function gradeDeviceRisk(input: {
  signals?: Record<string, unknown>;
  attestation: AttestationVerdict;
}): { riskLevel: 'LOW' | 'MEDIUM' | 'HIGH'; reasons: string[] } {
  const signals = input.signals ?? {};
  const highRiskSignals = ['jailbroken', 'rooted', 'emulator'].filter((key) => signals[key] === true);
  if (highRiskSignals.length > 0) {
    return { riskLevel: 'HIGH', reasons: highRiskSignals.map((signal) => `signal:${signal}`) };
  }
  if (!input.attestation.verified) {
    // 未证明 + 明确给了 unknownAttestation 信号，按设计判 HIGH
    if (signals.unknownAttestation === true) {
      return { riskLevel: 'HIGH', reasons: ['signal:unknownAttestation'] };
    }
    return { riskLevel: 'MEDIUM', reasons: [`attestation:${input.attestation.code}`] };
  }
  return { riskLevel: 'LOW', reasons: [`attestation:${input.attestation.method}`] };
}

// ---------------------------------------------------------------- 策略判定

export interface PolicyRule {
  id: string;
  effect: 'allow' | 'deny';
  actions: string[];
  resources: string[];
  conditions?: Record<string, string | number | boolean>;
}

export interface PolicyRequest {
  action: string;
  resource: string;
  attributes?: Record<string, string | number | boolean>;
}

export type PolicyDecision = {
  decision: 'ALLOW' | 'DENY';
  matchedRuleIds: string[];
  reason: string;
};

const wildcardMatch = (pattern: string, value: string): boolean => {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return value.startsWith(pattern.slice(0, -1));
  return pattern === value;
};

/**
 * 判定顺序（写死，不留给实现自由发挥）：
 *   1. 任一条 deny 命中 → DENY（deny 优先于 allow，避免"多给一条 allow 就绕过"）
 *   2. 有 allow 命中 → ALLOW
 *   3. 都没命中 → DENY（默认拒绝，fail-closed）
 * 条件匹配要求**请求属性全部满足**规则条件（AND）；规则条件里出现请求没有的属性 → 不命中。
 */
export function evaluatePolicy(rules: PolicyRule[], request: PolicyRequest): PolicyDecision {
  const matched = rules.filter((rule) => {
    const actionHit = rule.actions.some((pattern) => wildcardMatch(pattern, request.action));
    const resourceHit = rule.resources.some((pattern) => wildcardMatch(pattern, request.resource));
    if (!actionHit || !resourceHit) return false;
    for (const [key, expected] of Object.entries(rule.conditions ?? {})) {
      const actual = request.attributes?.[key];
      if (actual === undefined || actual !== expected) return false;
    }
    return true;
  });

  const denies = matched.filter((rule) => rule.effect === 'deny');
  if (denies.length > 0) {
    return { decision: 'DENY', matchedRuleIds: denies.map((rule) => rule.id), reason: `命中拒绝规则：${denies.map((r) => r.id).join(',')}` };
  }

  const allows = matched.filter((rule) => rule.effect === 'allow');
  if (allows.length > 0) {
    return { decision: 'ALLOW', matchedRuleIds: allows.map((rule) => rule.id), reason: `命中允许规则：${allows.map((r) => r.id).join(',')}` };
  }

  return { decision: 'DENY', matchedRuleIds: [], reason: '没有规则命中，默认拒绝' };
}

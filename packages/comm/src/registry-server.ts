/**
 * 服务注册表（发布端的服务侧）：announce / list / withdraw。
 *
 * 与 RegistryProvider（客户端）配套；设计见 docs/service-publish-discovery.md §3.3。
 * 规则：
 *  - 只收"发布文档"结构，缺字段/超 TTL 上限/能力为空一律拒；
 *  - 必须带 HMAC 签名（证明持有租户密钥），否则 401；
 *  - 过期条目自动不可见（不删除，留审计）；
 *  - 同一 serviceId 重复发布只更新，不新增。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface PublishDocLike {
  schema?: string;
  serviceId?: string;
  version?: string;
  api?: { baseUrl?: string; operations?: number; spec?: string };
  auth?: { type?: string };
  capabilities?: string[];
  identity?: { fingerprint256?: string };
  ttlSeconds?: number;
}

export interface RegistryEntry {
  serviceId: string;
  endpoint: string;
  version: string;
  spec?: string;
  auth: 'oauth2' | 'mtls' | 'token';
  capabilities: string[];
  fingerprint256?: string;
  announcedAt: string;
  expiresAt: string;
  revoked?: boolean;
}

export type AnnounceResult =
  | { ok: true; entry: RegistryEntry }
  | { ok: false; status: number; code: string; message: string };

export interface RegistryOptions {
  /** 租户密钥（HMAC）；生产应由 KMS 提供，测试可直接给字符串 */
  secret: string;
  clock?: () => Date;
  /** TTL 上限，默认 3600 秒 */
  maxTtlSeconds?: number;
  /** 默认 TTL，默认 300 秒 */
  defaultTtlSeconds?: number;
}

export const REGISTRY_SIGNATURE_HEADER = 'x-roam-signature';

/** 规范化签名串：字段顺序固定，避免 JSON 序列化差异导致签名不稳 */
export function signaturePayload(doc: PublishDocLike): string {
  return [
    'dsh-roam.registry/1',
    String(doc.serviceId ?? ''),
    String(doc.api?.baseUrl ?? '').replace(/\/+$/, ''),
    String(doc.version ?? ''),
    [...(doc.capabilities ?? [])].sort().join(','),
    String(doc.identity?.fingerprint256 ?? ''),
  ].join('\n');
}

export function signRegistryDoc(doc: PublishDocLike, secret: string): string {
  return createHmac('sha256', secret).update(signaturePayload(doc)).digest('hex');
}

export class ServiceRegistry {
  private readonly entries = new Map<string, RegistryEntry>();
  private readonly options: Required<Pick<RegistryOptions, 'secret'>> & {
    clock: () => Date;
    maxTtlSeconds: number;
    defaultTtlSeconds: number;
  };

  constructor(options: RegistryOptions) {
    this.options = {
      secret: options.secret,
      clock: options.clock ?? (() => new Date()),
      maxTtlSeconds: options.maxTtlSeconds ?? 3600,
      defaultTtlSeconds: options.defaultTtlSeconds ?? 300,
    };
  }

  announce(doc: PublishDocLike, signature: string | undefined): AnnounceResult {
    if (!signature) return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: '缺少签名' };
    const expected = signRegistryDoc(doc, this.options.secret);
    const given = Buffer.from(signature, 'utf8');
    const want = Buffer.from(expected, 'utf8');
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: '签名不匹配' };
    }

    if (doc.schema !== 'dsh-roam.publish/1') {
      return { ok: false, status: 422, code: 'INVALID_ARGUMENT', message: 'schema 必须是 dsh-roam.publish/1' };
    }
    if (!doc.serviceId || !doc.api?.baseUrl) {
      return { ok: false, status: 422, code: 'INVALID_ARGUMENT', message: 'serviceId 与 api.baseUrl 必填' };
    }
    if (!/^https?:\/\//.test(doc.api.baseUrl)) {
      return { ok: false, status: 422, code: 'INVALID_ARGUMENT', message: 'api.baseUrl 必须是 URL' };
    }
    if (!Array.isArray(doc.capabilities) || doc.capabilities.length === 0) {
      return { ok: false, status: 422, code: 'INVALID_ARGUMENT', message: 'capabilities 不能为空' };
    }

    const ttl = Math.min(Math.max(Number(doc.ttlSeconds ?? this.options.defaultTtlSeconds), 1), this.options.maxTtlSeconds);
    const now = this.options.clock();
    const entry: RegistryEntry = {
      serviceId: doc.serviceId,
      endpoint: doc.api.baseUrl.replace(/\/+$/, ''),
      version: String(doc.version ?? '0.0.0'),
      ...(doc.api.spec ? { spec: doc.api.spec } : {}),
      auth: (doc.auth?.type as RegistryEntry['auth']) ?? 'oauth2',
      capabilities: [...doc.capabilities].sort(),
      ...(doc.identity?.fingerprint256 ? { fingerprint256: doc.identity.fingerprint256 } : {}),
      announcedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    };
    this.entries.set(entry.serviceId, entry);
    return { ok: true, entry };
  }

  /** 只返回未过期、未撤销的条目；支持能力过滤与关键字 */
  list(query: { capability?: string; q?: string } = {}): RegistryEntry[] {
    const now = this.options.clock().getTime();
    const all = [...this.entries.values()].filter((entry) => {
      if (entry.revoked) return false;
      if (Date.parse(entry.expiresAt) <= now) return false;
      if (query.capability && !entry.capabilities.includes(query.capability)) return false;
      if (query.q) {
        const needle = query.q.toLowerCase();
        if (!entry.serviceId.toLowerCase().includes(needle) && !entry.endpoint.toLowerCase().includes(needle)) return false;
      }
      return true;
    });
    return all.sort((a, b) => a.serviceId.localeCompare(b.serviceId));
  }

  withdraw(serviceId: string): boolean {
    const entry = this.entries.get(serviceId);
    if (!entry || entry.revoked) return false;
    this.entries.set(serviceId, { ...entry, revoked: true });
    return true;
  }

  /** 诊断用：含过期与撤销的全部条目 */
  snapshot(): RegistryEntry[] {
    return [...this.entries.values()];
  }
}

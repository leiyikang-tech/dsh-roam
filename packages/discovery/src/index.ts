/**
 * 服务发布与发现：发布文档、DNS-SD 记录生成、注册表客户端。
 * 设计见 docs/service-publish-discovery.md；本章不改变 1.1.0 冻结契约。
 */
import { createHash } from 'node:crypto';
import { RoamError } from '../../kernel/src/index.ts';

export const PUBLISH_SCHEMA = 'dsh-roam.publish/1';
export const WELL_KNOWN_PATH = '/.well-known/dsh-roam';

export interface PublishInput {
  displayName: string;
  baseUrl: string;
  version: string;
  specVersion: string;
  operations: number;
  capabilities: string[];
  auth?: {
    type: 'oauth2' | 'mtls' | 'token';
    protectedResourceMetadata?: string;
    scopes?: string[];
  };
  transport?: Array<{ kind: 'https' | 'mcp' | 'ws'; endpoint?: string }>;
  tenant?: { mode: 'single' | 'multi'; hint?: string };
  identity?: { kind: 'x509'; fingerprint256: string };
  ttlSeconds?: number;
  now?: Date;
}

export interface PublishDocument {
  schema: string;
  serviceId: string;
  displayName: string;
  version: string;
  api: { spec: string; baseUrl: string; operations: number };
  auth: { type: string; protectedResourceMetadata?: string; scopes: string[] };
  capabilities: string[];
  transport: Array<{ kind: string; endpoint?: string }>;
  tenant: { mode: string; hint?: string };
  identity?: { kind: string; fingerprint256: string };
  updatedAt: string;
  ttlSeconds: number;
}

const SAFE_BASE_URL = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[\w./-]*)?$/;

/** serviceId 由 baseUrl 派生：同一服务重复发布必须得到同一个 id（幂等） */
export function serviceIdOf(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '').toLowerCase();
  return `roam_${createHash('sha256').update(normalized).digest('hex').slice(0, 20)}`;
}

export function buildPublishDocument(input: PublishInput): PublishDocument {
  const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
  if (!SAFE_BASE_URL.test(baseUrl) && !baseUrl.startsWith('http://127.0.0.1') && !baseUrl.startsWith('http://localhost')) {
    throw new RoamError('INVALID_ARGUMENT', 'baseUrl 必须是 https（本地回环除外）');
  }
  if (input.capabilities.length === 0) {
    throw new RoamError('INVALID_ARGUMENT', 'capabilities 不能为空：没有能力声明就不是发布');
  }

  const auth = input.auth ?? { type: 'oauth2' as const };
  const doc: PublishDocument = {
    schema: PUBLISH_SCHEMA,
    serviceId: serviceIdOf(baseUrl),
    displayName: input.displayName,
    version: input.version,
    api: { spec: input.specVersion, baseUrl, operations: input.operations },
    auth: {
      type: auth.type,
      ...(auth.protectedResourceMetadata ? { protectedResourceMetadata: auth.protectedResourceMetadata } : {}),
      scopes: auth.scopes ?? [],
    },
    capabilities: [...input.capabilities].sort(),
    transport: input.transport ?? [{ kind: 'https' }],
    tenant: input.tenant ?? { mode: 'multi' },
    ...(input.identity ? { identity: input.identity } : {}),
    updatedAt: (input.now ?? new Date()).toISOString(),
    ttlSeconds: input.ttlSeconds ?? 300,
  };

  // 发布文档是公开物：出现内网地址或疑似密钥就直接失败
  const asText = JSON.stringify(doc);
  // 凭据样式的值（而非字段名）一律拒绝：发布文档是公开物
  const SECRETISH = /(bearer\s+[A-Za-z0-9._-]{12,})|(sk-[A-Za-z0-9]{10,})|(token=[^&\s"]{6,})|(password=)/i;
  if (SECRETISH.test(asText)) {
    throw new RoamError('INVALID_ARGUMENT', '发布文档不得包含凭据样式的值');
  }
  if (/\b10\.\d+\.\d+\.\d+\b|\b192\.168\.\d+\.\d+\b|\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+\b/.test(asText)) {
    throw new RoamError('INVALID_ARGUMENT', '发布文档不得包含内网地址');
  }
  return doc;
}

export interface DnsSdInput {
  domain: string;
  host: string;
  port: number;
  path?: string;
  auth?: 'oauth2' | 'mtls' | 'token';
  fingerprint256?: string;
  capabilities?: string[];
  specVersion?: string;
  tenantHint?: string;
  tls?: boolean;
}

export interface DnsSdRecords {
  serviceType: string;
  srv: string;
  txt: string;
  zone: string;
}

const txtChunks = (entries: string[]): string[] => {
  // RFC 6763 §6.2：单条 TXT 字符串上限 255 字节
  return entries.map((entry) => {
    if (Buffer.byteLength(entry, 'utf8') <= 255) return entry;
    return entry.slice(0, 200) + '…';
  });
};

export function dnsSdRecords(input: DnsSdInput): DnsSdRecords {
  const serviceType = input.tls ? '_roam-tls._tcp' : '_roam._tcp';
  const fqdn = `${serviceType}.${input.domain}`;
  const txt = [
    'v=roam1',
    `path=${input.path ?? '/api/roam/v1'}`,
    `auth=${input.auth ?? 'oauth2'}`,
    ...(input.fingerprint256 ? [`fp=${input.fingerprint256}`] : []),
    ...(input.capabilities?.length ? [`caps=${input.capabilities.join(',')}`] : []),
    ...(input.specVersion ? [`spec=${input.specVersion}`] : []),
    ...(input.tenantHint ? [`tenant=${input.tenantHint}`] : []),
  ];
  const chunks = txtChunks(txt);
  const target = input.host.includes('.') ? input.host : `${input.host}.${input.domain}`;
  const srv = `${fqdn}. 300 IN SRV 10 5 ${input.port} ${target}.`;
  const txtRecord = `${fqdn}. 300 IN TXT ${chunks.map((c) => `"${c}"`).join(' ')}`;
  const zone = [
    `; DSH Roam 服务发布（${serviceType}）`,
    srv,
    txtRecord,
    '; 可选：让客户端能列出该域名下所有服务类型',
    `_services._dns-sd._udp.${input.domain}. 300 IN PTR ${fqdn}.`,
  ].join('\n');
  return { serviceType: fqdn, srv, txt: txtRecord, zone };
}

export interface ServiceRecord {
  serviceId: string;
  endpoint: string;
  caps: string[];
  auth: 'oauth2' | 'mtls' | 'token';
  fingerprint256?: string;
  spec?: string;
  source: 'static' | 'registry' | 'dnssd' | 'mdns';
  ttlSeconds: number;
}

export interface DiscoveryProvider {
  readonly kind: ServiceRecord['source'];
  list(query?: { capability?: string }): Promise<ServiceRecord[]>;
}

/** 静态来源：从 mcp.json / 环境变量里读，离线也能用 */
export class StaticProvider implements DiscoveryProvider {
  readonly kind = 'static' as const;
  private readonly records: ServiceRecord[];

  constructor(config: { mcpServers?: Record<string, { url?: string; headers?: Record<string, string> }> }) {
    this.records = Object.entries(config.mcpServers ?? {}).map(([name, server]) => ({
      serviceId: serviceIdOf(server.url ?? name),
      endpoint: server.url ?? '',
      caps: [],
      auth: server.headers?.Authorization ? 'token' : 'oauth2',
      source: 'static' as const,
      ttlSeconds: 0,
    }));
  }

  async list(query?: { capability?: string }): Promise<ServiceRecord[]> {
    if (!query?.capability) return [...this.records];
    return this.records.filter((record) => record.caps.includes(query.capability!));
  }
}

export interface RegistryClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** 中心注册表：announce / withdraw / list。签名与域名证明在注册表侧校验。 */
export class RegistryProvider implements DiscoveryProvider {
  readonly kind = 'registry' as const;
  private readonly options: RegistryClientOptions;

  constructor(options: RegistryClientOptions) {
    this.options = options;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/+$/, '')}${path}`, {
        ...init,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.options.token}`,
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      });
    } catch (error) {
      throw new RoamError('UPSTREAM_UNAVAILABLE', `注册表不可达：${String((error as Error).message)}`);
    }
    if (response.status === 401) throw new RoamError('UNAUTHENTICATED', '注册表拒绝了凭证');
    if (!response.ok) throw new RoamError('UPSTREAM_UNAVAILABLE', `注册表返回 HTTP ${response.status}`);
    return response.status === 204 ? null : response.json();
  }

  async announce(document: PublishDocument): Promise<{ serviceId: string; expiresAt: string }> {
    return (await this.request('/registry/announce', {
      method: 'POST',
      body: JSON.stringify(document),
    })) as { serviceId: string; expiresAt: string };
  }

  async withdraw(serviceId: string): Promise<void> {
    await this.request(`/registry/services/${encodeURIComponent(serviceId)}`, { method: 'DELETE' });
  }

  async list(query: { capability?: string } = {}): Promise<ServiceRecord[]> {
    const search = query.capability ? `?capability=${encodeURIComponent(query.capability)}` : '';
    const payload = (await this.request(`/registry/services${search}`, { method: 'GET' })) as { items?: ServiceRecord[] };
    return (payload.items ?? []).map((item) => ({ ...item, source: 'registry' as const }));
  }
}

/** 同一服务多来源合并：指纹一致才合并；不一致以静态为准并标记冲突 */
export function mergeRecords(records: ServiceRecord[]): { merged: ServiceRecord[]; conflicts: string[] } {
  const byId = new Map<string, ServiceRecord>();
  const conflicts: string[] = [];
  for (const record of records) {
    const existing = byId.get(record.serviceId);
    if (!existing) {
      byId.set(record.serviceId, record);
      continue;
    }
    const sameFingerprint = existing.fingerprint256 === record.fingerprint256;
    if (!sameFingerprint && existing.fingerprint256 && record.fingerprint256) {
      conflicts.push(`${record.serviceId}: ${existing.source}/${record.source} 指纹不一致`);
      if (record.source === 'static') byId.set(record.serviceId, record);
      continue;
    }
    byId.set(record.serviceId, {
      ...existing,
      caps: [...new Set([...existing.caps, ...record.caps])],
      ttlSeconds: Math.min(existing.ttlSeconds || record.ttlSeconds, record.ttlSeconds || existing.ttlSeconds),
    });
  }
  return { merged: [...byId.values()], conflicts };
}

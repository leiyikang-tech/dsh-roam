/**
 * 通讯层核心：只做认证、路由、裁决，不执行任何被调用方代码。
 * 设计见 docs/comm-layer-architecture.md。
 * 任何协议都通过适配器接入；核心接口不因新增协议而变宽。
 */

export type IsolationLevel = 'L0' | 'L1' | 'L2' | 'L3';

export const ISOLATION_RANK: Record<IsolationLevel, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };

/** 对端来源：决定默认隔离等级 */
export type PeerOrigin = 'loopback' | 'lan' | 'public';

export interface PeerIdentity {
  peerId: string;
  tenantId: string;
  kind: 'tofu' | 'bearer' | 'mtls' | 'oidc';
  origin: PeerOrigin;
  fingerprint256?: string;
  verifiedAt: string;
}

export interface GuardRequest {
  peer: PeerIdentity | null;
  tenantId: string;
  capability: string;
  operation: string;
  /** 高风险操作需要审批凭据（来自 API-MB-004 的 authorizationRef） */
  approvalRef?: string;
  /** 调用方声明的最低可接受隔离等级 */
  requiredIsolation?: IsolationLevel;
}

export interface GuardDecision {
  allow: boolean;
  isolationLevel: IsolationLevel;
  reason: string;
  requiresApproval: boolean;
}

/** 高风险操作：公网来源必须带审批凭据 */
const HIGH_RISK = new Set([
  'workspace.archive',
  'workspace.export',
  'credential.issue',
  'device.revoke',
  'policy.publish',
  'terminal.open',
  'file.download',
]);

/** 来源 → 默认隔离等级 */
const DEFAULT_ISOLATION: Record<PeerOrigin, IsolationLevel> = {
  loopback: 'L1',
  lan: 'L2',
  public: 'L3',
};

export interface TransportAdapter {
  kind: string;
  capabilities: string[];
  /** 该传输是否已在本端监听/可出站连接 */
  available(): boolean;
}

export interface DiscoveryAdapter {
  kind: string;
  publish(document: Record<string, unknown>): Promise<void>;
  resolve(query: { capability?: string }): Promise<Array<{ endpoint: string; caps: string[] }>>;
}

export class CommLayer {
  private readonly transports = new Map<string, TransportAdapter>();
  private readonly discoveries = new Map<string, DiscoveryAdapter>();

  use(adapter: TransportAdapter | DiscoveryAdapter): this {
    if ('capabilities' in adapter) {
      this.transports.set(adapter.kind, adapter);
    } else {
      this.discoveries.set(adapter.kind, adapter);
    }
    return this;
  }

  /** 选一个能承载该能力的传输；按注册顺序，MCP 优先 */
  resolve(capability: string): TransportAdapter {
    const candidates = [...this.transports.values()].filter(
      (adapter) => adapter.available() && adapter.capabilities.includes(capability),
    );
    if (candidates.length === 0) {
      throw new Error(`没有可用的传输能承载能力 ${capability}`);
    }
    return candidates.sort((a, b) => (a.kind === 'mcp-http' ? -1 : b.kind === 'mcp-http' ? 1 : 0))[0];
  }

  discovery(kind: string): DiscoveryAdapter {
    const adapter = this.discoveries.get(kind);
    if (!adapter) throw new Error(`未注册的发现适配器 ${kind}`);
    return adapter;
  }

  /**
   * 策略裁决点。默认拒绝；不满足条件的调用一律 deny，且给出原因。
   * 注意：这里不执行任何东西，也不返回可执行句柄——只返回决定。
   */
  evaluate(request: GuardRequest): GuardDecision {
    const { peer } = request;

    if (!peer) {
      return { allow: false, isolationLevel: 'L3', reason: '未认证的对端', requiresApproval: false };
    }
    if (!peer.tenantId || peer.tenantId !== request.tenantId) {
      return { allow: false, isolationLevel: 'L3', reason: '跨租户调用被拒绝', requiresApproval: false };
    }

    const transport = [...this.transports.values()].find((adapter) => adapter.capabilities.includes(request.capability));
    if (!transport) {
      return {
        allow: false,
        isolationLevel: DEFAULT_ISOLATION[peer.origin],
        reason: `没有传输声明能力 ${request.capability}`,
        requiresApproval: false,
      };
    }

    const isolationLevel = DEFAULT_ISOLATION[peer.origin];
    if (request.requiredIsolation && ISOLATION_RANK[isolationLevel] < ISOLATION_RANK[request.requiredIsolation]) {
      return {
        allow: false,
        isolationLevel,
        reason: `隔离等级不足：需要 ${request.requiredIsolation}，当前只能提供 ${isolationLevel}`,
        requiresApproval: false,
      };
    }

    const risky = HIGH_RISK.has(request.operation);
    if (risky && peer.origin === 'public' && !request.approvalRef) {
      return {
        allow: false,
        isolationLevel,
        reason: `高风险操作 ${request.operation} 在公网来源下需要审批凭据`,
        requiresApproval: true,
      };
    }

    if (peer.origin === 'public' && peer.kind === 'bearer' && risky) {
      return {
        allow: false,
        isolationLevel,
        reason: '公网来源的高风险操作不接受 Bearer，需要 mTLS 或 OIDC',
        requiresApproval: false,
      };
    }

    return {
      allow: true,
      isolationLevel,
      reason: risky ? '允许（已带审批凭据）' : '允许',
      requiresApproval: false,
    };
  }

  /** 供测试与审计使用：核心不得暴露执行入口 */
  surface(): string[] {
    return Object.getOwnPropertyNames(CommLayer.prototype);
  }
}

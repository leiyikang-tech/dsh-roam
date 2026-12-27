import { RoamError } from '../../kernel/src/index.ts';
import {
  clampLimit,
  decodeCursor,
  encodeCursor,
  matchesFilter,
  type Document,
  type DocumentStore,
  type ListOptions,
  type ListResult,
  type PutInput,
} from './types.ts';

export class MemoryDocumentStore implements DocumentStore {
  private readonly docs = new Map<string, Document>();
  private readonly clock?: { now(): Date };

  /**
   * 时钟可注入：测试里用 FixedClock 时，createdAt/updatedAt 必须是那个时间，
   * 否则断言时间字段的测试会莫名其妙地跟着真实日期漂移。
   */
  constructor(options: { clock?: { now(): Date } } = {}) {
    this.clock = options.clock;
  }

  private key(tenantId: string, collection: string, id: string): string {
    return `${tenantId}\u0000${collection}\u0000${id}`;
  }

  async get(tenantId: string, collection: string, id: string): Promise<Document | null> {
    const doc = this.docs.get(this.key(tenantId, collection, id));
    return doc ? structuredClone(doc) : null;
  }

  async put(input: PutInput): Promise<Document> {
    const key = this.key(input.tenantId, input.collection, input.id);
    const existing = this.docs.get(key);
    const now = (this.clock?.now() ?? new Date()).toISOString();

    if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      throw new RoamError('VERSION_CONFLICT', '资源版本已变化', {
        expectedVersion: input.expectedVersion,
        currentVersion: existing.version,
      });
    }

    const doc: Document = {
      id: input.id,
      tenantId: input.tenantId,
      collection: input.collection,
      version: existing ? existing.version + 1 : 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      data: structuredClone(input.data),
    };
    this.docs.set(key, doc);
    return structuredClone(doc);
  }

  async list(tenantId: string, collection: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = clampLimit(options.limit);
    const cursor = decodeCursor(options.cursor);
    const field = options.orderBy ?? 'updatedAt';
    const direction = options.direction ?? 'desc';

    let items = [...this.docs.values()]
      .filter((d) => d.tenantId === tenantId && d.collection === collection)
      .filter((d) => matchesFilter(d.data, options.filter))
      .sort((a, b) => {
        const av = field === 'createdAt' ? a.createdAt : a.updatedAt;
        const bv = field === 'createdAt' ? b.createdAt : b.updatedAt;
        const cmp = av === bv ? (a.id < b.id ? -1 : 1) : av < bv ? -1 : 1;
        return direction === 'desc' ? -cmp : cmp;
      });

    if (cursor) {
      items = items.filter((d) => {
        const value = field === 'createdAt' ? d.createdAt : d.updatedAt;
        return direction === 'desc'
          ? value < cursor.t || (value === cursor.t && d.id < cursor.id)
          : value > cursor.t || (value === cursor.t && d.id > cursor.id);
      });
    }

    const page = items.slice(0, limit);
    const hasMore = items.length > limit;
    return {
      items: page.map((d) => structuredClone(d)),
      ...(hasMore && page.length > 0 ? { nextCursor: encodeCursor(page[page.length - 1]) } : {}),
    };
  }

  async delete(tenantId: string, collection: string, id: string): Promise<boolean> {
    return this.docs.delete(this.key(tenantId, collection, id));
  }

  async count(tenantId: string, collection: string, filter?: Record<string, unknown>): Promise<number> {
    let n = 0;
    for (const doc of this.docs.values()) {
      if (doc.tenantId !== tenantId || doc.collection !== collection) continue;
      if (matchesFilter(doc.data, filter)) n += 1;
    }
    return n;
  }
}

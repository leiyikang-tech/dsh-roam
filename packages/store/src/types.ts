/**
 * 文档存储：一个集合对应一类聚合，行内保存 JSON 文档 + 版本号。
 * MemoryStore 用于测试与本地；PgDocumentStore 用 PostgreSQL 单表 + 乐观并发。
 * 设计取舍见 docs/adr-002-document-store.md：v1 用文档表换取"95 项操作全部可落库"，
 * 后续按热点聚合拆成强类型表（ddl 已在 db/migrations/0001_core.sql）。
 */
export interface Document {
  id: string;
  tenantId: string;
  collection: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  data: Record<string, unknown>;
}

export interface PutInput {
  id: string;
  tenantId: string;
  collection: string;
  data: Record<string, unknown>;
  /** 期望版本；提供则做乐观并发，不匹配抛 VERSION_CONFLICT */
  expectedVersion?: number;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
  /** 文档级过滤（内存实现直接执行；PG 实现下推为 SQL 条件） */
  filter?: Record<string, unknown>;
  orderBy?: 'createdAt' | 'updatedAt';
  direction?: 'asc' | 'desc';
}

export interface ListResult {
  items: Document[];
  nextCursor?: string;
}

export interface DocumentStore {
  get(tenantId: string, collection: string, id: string): Promise<Document | null>;
  put(input: PutInput): Promise<Document>;
  list(tenantId: string, collection: string, options?: ListOptions): Promise<ListResult>;
  delete(tenantId: string, collection: string, id: string): Promise<boolean>;
  count(tenantId: string, collection: string, filter?: Record<string, unknown>): Promise<number>;
}

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 200;

export function clampLimit(value: unknown): number {
  const n = Number(value ?? DEFAULT_LIMIT);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

export function encodeCursor(doc: Document): string {
  return Buffer.from(JSON.stringify({ t: doc.updatedAt, id: doc.id }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { t: string; id: string } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed?.t !== 'string' || typeof parsed?.id !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function matchesFilter(data: Record<string, unknown>, filter?: Record<string, unknown>): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(([key, value]) => {
    if (value === undefined) return true;
    return data[key] === value;
  });
}

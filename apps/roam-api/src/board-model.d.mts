/**
 * board-model.mjs 的类型声明。
 *
 * 模型本身用 .mjs 是因为浏览器要直接 import 同一份文件（见 /board/model.js）；
 * 这里补声明，让 TS 侧（用例、页面类型检查）也能拿到准确类型。
 */

export interface ViewTask {
  taskId: string;
  title: string;
  state: string;
  priority?: string;
  assignee?: string;
  owner?: string;
  createdAt?: string;
  updatedAt?: string;
  claimedAt?: string;
  dueAt?: string;
  source?: string;
}

export interface QueueEntry {
  taskId: string;
  title: string;
  state: string;
  priority: string;
  ageHours: number;
  overdue: boolean;
  claimedAt: string | null;
  dueAt: string | null;
}

export interface QueueGroup {
  user: string;
  total: number;
  open: number;
  byState: Record<string, number>;
  queue: QueueEntry[];
}

export interface GanttBar {
  taskId: string;
  title: string;
  user: string;
  state: string;
  left: number;
  width: number;
  startField: 'claimedAt' | 'createdAt';
  endField: 'updatedAt' | 'dueAt' | 'now';
  start: string;
  end: string;
  open: boolean;
}

export interface GanttView {
  from: string;
  to: string;
  bars: GanttBar[];
  users: string[];
  clipped: number;
}

export function ownerOf(task: ViewTask): string;
export function buildQueueView(tasks: ViewTask[], now: number): { users: string[]; groups: QueueGroup[] };
export function buildGanttView(
  tasks: ViewTask[],
  options?: { from?: number; to?: number; user?: string; limit?: number },
): GanttView;

export interface ThreadNodeEntry {
  entryId: string;
  seq: number;
  replyTo?: string | null;
  /** 接口回填的"回的是第几楼"，父楼层不在时用来放占位 */
  replyToSeq?: number | null;
  replyToMissing?: boolean;
  placeholder?: boolean;
  [key: string]: unknown;
}

export interface ThreadNode {
  entry: ThreadNodeEntry;
  depth: number;
  parentSeq: number | null;
  orphan: boolean;
  /** 原楼层已删/不在本页时为 true：界面上画一行占位，回复仍挂在它下面 */
  placeholder: boolean;
}

export function nestReplies(items: ThreadNodeEntry[], maxDepth?: number): ThreadNode[];

export function descendantsOf(nodes: ThreadNode[], seq: number): number;
export function visibleThread(nodes: ThreadNode[], collapsed?: Set<string>): ThreadNode[];

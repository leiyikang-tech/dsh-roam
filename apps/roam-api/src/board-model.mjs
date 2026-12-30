/**
 * 任务队列视图与甘特图的数据模型（纯函数，无 IO）。
 *
 * 为什么是 .mjs 而不是 .ts：
 *   同一份代码要同时给两头用——服务端单测（node --test）和浏览器页面（<script type="module">）。
 *   写成 .mjs 就能两个地方直接用同一份，不需要构建，也不会出现"测的和跑的不是一份"。
 *
 * 时间口径（写死，避免图上看着像"工期"其实不是）：
 *   - 甘特起点：有 claimedAt 用它（真正开始干的时间），否则 createdAt
 *   - 甘特终点：终态用 updatedAt；未结束用 dueAt（有的话）否则"现在"
 *   - 队列只收"还没结束"的任务，排序 = 优先级 → 放得越久越靠前
 */

/** @typedef {{taskId:string,title:string,state:string,priority?:string,assignee?:string,owner?:string,createdAt?:string,updatedAt?:string,claimedAt?:string,dueAt?:string,source?:string}} ViewTask */

const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };
const OPEN_STATES = ['QUEUED', 'RUNNING', 'WAITING', 'PAUSED'];

const timeOf = (value) => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** 一个任务算"谁的"：认领人优先，其次归属人，都没有就是未分配 */
export const ownerOf = (task) => (task.assignee ?? '').trim() || (task.owner ?? '').trim() || '(未分配)';

/**
 * 按用户分组的任务队列。
 * @param {ViewTask[]} tasks
 * @param {number} now
 */
export function buildQueueView(tasks, now) {
  const groups = new Map();
  for (const task of tasks) {
    const user = ownerOf(task);
    const list = groups.get(user) ?? [];
    list.push(task);
    groups.set(user, list);
  }

  const result = [];
  for (const [user, list] of groups) {
    const open = list.filter((task) => OPEN_STATES.includes(task.state));
    const byState = {};
    for (const task of list) byState[task.state] = (byState[task.state] ?? 0) + 1;
    const queue = open
      .map((task) => {
        const created = timeOf(task.createdAt) ?? now;
        const due = timeOf(task.dueAt);
        return {
          taskId: task.taskId,
          title: task.title,
          state: task.state,
          priority: task.priority ?? 'normal',
          ageHours: Math.max(0, Math.round(((now - created) / 3600000) * 10) / 10),
          overdue: due !== null && due < now,
          claimedAt: task.claimedAt ?? null,
          dueAt: task.dueAt ?? null,
        };
      })
      .sort((a, b) => {
        const rank = (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1);
        if (rank !== 0) return rank;
        return b.ageHours - a.ageHours;
      });
    result.push({ user, total: list.length, open: open.length, byState, queue });
  }

  result.sort((a, b) => b.open - a.open || a.user.localeCompare(b.user));
  return { users: result.map((group) => group.user), groups: result };
}

/**
 * 甘特图：每个任务一条横条，按用户分行。
 * @param {ViewTask[]} tasks
 * @param {{from?:number,to?:number,user?:string,limit?:number}} [options]
 */
export function buildGanttView(tasks, options = {}) {
  const now = options.to ?? Date.now();
  const filtered = options.user ? tasks.filter((task) => ownerOf(task) === options.user) : tasks;

  const points = [];
  for (const task of filtered) {
    for (const value of [task.createdAt, task.claimedAt, task.updatedAt, task.dueAt]) {
      const parsed = timeOf(value);
      if (parsed !== null) points.push(parsed);
    }
  }
  const rawFrom = options.from ?? (points.length > 0 ? Math.min(...points) : now - 86400000);
  const rawTo = options.to ?? (points.length > 0 ? Math.max(now, Math.max(...points)) : now);
  const span = Math.max(1, rawTo - rawFrom);

  const limit = options.limit ?? 60;
  const sorted = [...filtered].sort((a, b) => {
    const aStart = timeOf(a.claimedAt) ?? timeOf(a.createdAt) ?? 0;
    const bStart = timeOf(b.claimedAt) ?? timeOf(b.createdAt) ?? 0;
    return aStart - bStart;
  });
  const shown = sorted.slice(0, limit);
  const clipped = sorted.length - shown.length;

  const bars = [];
  for (const task of shown) {
    const user = ownerOf(task);
    const open = OPEN_STATES.includes(task.state);
    const claimed = timeOf(task.claimedAt);
    const created = timeOf(task.createdAt);
    const start = claimed ?? created ?? rawFrom;
    const updated = timeOf(task.updatedAt);
    const due = timeOf(task.dueAt);
    const endField = open ? (due !== null ? 'dueAt' : 'now') : updated !== null ? 'updatedAt' : 'now';
    const end = endField === 'dueAt' ? due : endField === 'updatedAt' ? updated : now;
    const left = ((start - rawFrom) / span) * 100;
    const width = Math.max(0.4, ((Math.max(end, start) - start) / span) * 100);
    bars.push({
      taskId: task.taskId,
      title: task.title,
      user,
      state: task.state,
      left: Math.round(left * 100) / 100,
      width: Math.round(Math.min(width, 100 - Math.max(0, Math.min(left, 100))) * 100) / 100,
      startField: claimed !== null ? 'claimedAt' : 'createdAt',
      endField,
      start: new Date(start).toISOString(),
      end: new Date(Math.max(end, start)).toISOString(),
      open,
    });
  }

  // 一行一个任务：同一人的排在一起，人能一眼看出"谁的、什么时候开的、开了多久"
  bars.sort((a, b) => a.user.localeCompare(b.user) || a.start.localeCompare(b.start));

  return {
    from: new Date(rawFrom).toISOString(),
    to: new Date(rawTo).toISOString(),
    bars,
    users: [...new Set(bars.map((bar) => bar.user))],
    clipped,
  };
}

/**
 * 把讨论列表排成"回复挂在被回复那条下面"的树。
 *
 * 之前是平铺按序号排：回复一条很旧的评论，新回复跑到最底下，
 * 看不出它回的是哪条。这里按 replyTo 建树，返回带深度的先序列表。
 *
 * @param {Array<{entryId:string,seq:number,replyTo?:string|null}>} items
 * @returns {Array<{entry:any, depth:number, parentSeq:number|null, orphan:boolean}>}
 */
export function nestReplies(items, maxDepth = 6) {
  const list = [...(items ?? [])];
  const byId = new Map(list.map((item) => [item.entryId, item]));
  const seqSet = new Set(list.map((item) => Number(item.seq)));
  const children = new Map();
  const roots = [];
  // 父楼层不在本页/已被删，但知道它是第几楼 → 造一个占位楼层，把回复放到它下面
  const placeholders = new Map();
  const placeholderFor = (seq) => {
    const key = 'missing:' + seq;
    if (!placeholders.has(key)) {
      placeholders.set(key, { entryId: key, seq, placeholder: true, body: '', kind: 'comment' });
    }
    return placeholders.get(key);
  };

  for (const item of list) {
    const parentId = item.replyTo ?? null;
    if (parentId && byId.has(parentId) && parentId !== item.entryId) {
      const bucket = children.get(parentId) ?? [];
      bucket.push(item);
      children.set(parentId, bucket);
      continue;
    }
    const knownSeq = item.replyToSeq === null || item.replyToSeq === undefined ? null : Number(item.replyToSeq);
    if (parentId && !byId.has(parentId) && knownSeq !== null && !seqSet.has(knownSeq)) {
      // 父楼层确实不在了：给它一个占位，回复挂在占位下面，而不是被丢到末尾
      const placeholder = placeholderFor(knownSeq);
      const bucket = children.get(placeholder.entryId) ?? [];
      bucket.push(item);
      children.set(placeholder.entryId, bucket);
      continue;
    }
    roots.push(item);
  }

  for (const placeholder of placeholders.values()) roots.push(placeholder);

  const sortBySeq = (a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0);
  roots.sort(sortBySeq);
  for (const bucket of children.values()) bucket.sort(sortBySeq);

  const out = [];
  const seen = new Set();
  const walk = (entry, depth, parentSeq) => {
    if (seen.has(entry.entryId) || depth > maxDepth) return;
    seen.add(entry.entryId);
    out.push({
      entry,
      depth,
      parentSeq: parentSeq ?? null,
      orphan: depth === 0 && Boolean(entry.replyTo) && !byId.has(entry.replyTo),
      placeholder: Boolean(entry.placeholder),
    });
    for (const child of children.get(entry.entryId) ?? []) walk(child, depth + 1, entry.seq);
  };
  for (const root of roots) walk(root, 0, null);
  // 成环导致没走到的，兜底追加，不能静默丢
  for (const item of list) if (!seen.has(item.entryId)) out.push({ entry: item, depth: 0, parentSeq: null, orphan: true, placeholder: false });
  return out;
}

/** 某条下面一共挂了多少条（子孙全算），用来显示"展开 N 条回复" */
export function descendantsOf(nodes, seq) {
  const key = String(seq);
  let count = 0;
  const hidden = new Set([key]);
  for (const node of nodes) {
    const parent = node.parentSeq === null || node.parentSeq === undefined ? null : String(node.parentSeq);
    if (parent !== null && hidden.has(parent)) {
      hidden.add(String(node.entry.seq));
      count += 1;
    }
  }
  return count;
}

/**
 * 折叠之后"还看得见哪些"：被收起的那条仍在，它的子孙不出现。
 * 返回的先序列表就是页面要画的列表。
 */
export function visibleThread(nodes, collapsed = new Set()) {
  const out = [];
  const hidden = new Set();
  for (const node of nodes) {
    const parent = node.parentSeq === null || node.parentSeq === undefined ? null : String(node.parentSeq);
    if (parent !== null && hidden.has(parent)) {
      hidden.add(String(node.entry.seq));
      continue;
    }
    out.push(node);
    if (collapsed.has(String(node.entry.seq))) hidden.add(String(node.entry.seq));
  }
  return out;
}

/**
 * 任务板页面：给"演示/给别人玩"用的。
 *
 * 为什么放在控制面而不是 DSH 面板里：
 *   - DSH 面板只能自己看（127.0.0.1），没法发给别人；
 *   - 控制面本来就要给对方机器访问，页面同源，没有跨域、没有额外部署。
 *
 * 它是单文件 HTML：没有构建、没有依赖、不走插件安装，打开就是看板。
 * 数据走同源 REST（/api/roam/v1/tasks），动作走 POST，令牌从 URL hash 读
 * （#token=xxx），避免每次手填；没令牌时页面会明确说"读不到"。
 */
export const BOARD_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='4' fill='%232b5cff'/%3E%3C/svg%3E" />
<title>DSH Roam 任务板</title>
<style>
  :root {
    --bg: #0f1115; --panel: #171a21; --line: #262b35; --text: #e6e8ee; --muted: #8b93a7;
    --queued: #6b7280; --running: #3b82f6; --waiting: #f59e0b; --paused: #a855f7;
    --completed: #22c55e; --failed: #ef4444; --cancelled: #64748b;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 18px; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: var(--bg); z-index: 5; }
  header h1 { font-size: 16px; margin: 0; font-weight: 600; }
  .pill { font-size: 12px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 2px 10px; }
  .grow { flex: 1; }
  button { background: #222836; color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  button:hover { border-color: #3a4256; }
  button.primary { background: #2b5cff; border-color: #2b5cff; }
  button.ghost { background: transparent; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  main { display: grid; grid-template-columns: repeat(7, minmax(180px, 1fr)); gap: 12px; padding: 14px; align-items: start; overflow-x: auto; transition: margin-right .18s ease; }
  body.drawer-open main, body.drawer-open footer { margin-right: 460px; }
  .col { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; display: flex; flex-direction: column; min-height: 160px; }
  .col > h2 { font-size: 13px; margin: 0; padding: 10px 12px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--line); font-weight: 600; }
  .dot { width: 8px; height: 8px; border-radius: 999px; display: inline-block; }
  .count { color: var(--muted); font-weight: 400; }
  .cards { display: flex; flex-direction: column; gap: 8px; padding: 10px; }
  .card { background: #1e2430; border: 1px solid var(--line); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .card h3 { font-size: 13px; margin: 0; font-weight: 600; }
  .card .thread-block { display: flex; flex-direction: column; gap: 4px; padding-bottom: 6px; margin-bottom: 2px;
    border-bottom: 1px dashed #2a2f3a; }
  .card .thread-block .thread-line { margin: 0; font-size: 12px; color: #cfd6e4; }
  .card .thread-block .thread-meta { margin: 0; }
  .card .thread-block button { align-self: flex-start; padding: 2px 8px; font-size: 11px; }
  .card p { margin: 0; color: var(--muted); font-size: 12px; }
  .card .id { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: #6f7891; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; }
  .row button { padding: 3px 8px; font-size: 12px; border-radius: 6px; }
  .empty { color: var(--muted); font-size: 12px; padding: 10px 12px; }
  dialog { background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 14px; padding: 0; width: 420px; max-width: 92vw; }
  dialog form { display: flex; flex-direction: column; gap: 10px; padding: 16px; }
  dialog h2 { margin: 0; font-size: 15px; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
  input, textarea, select { background: #0f1319; color: var(--text); border: 1px solid var(--line); border-radius: 8px; padding: 8px; font: inherit; }
  footer { padding: 0 18px 18px; color: var(--muted); font-size: 12px; }
  .toast { position: fixed; right: 18px; bottom: 18px; background: #22303f; border: 1px solid var(--line); border-radius: 10px; padding: 10px 14px; font-size: 13px; opacity: 0; transition: opacity .2s; }
  .toast.show { opacity: 1; }
  .toast.err { border-color: #7f2b2b; background: #2a1a1a; }
  .card .row .talk { margin-left: auto; }
  #drawer { position: fixed; top: 0; right: 0; height: 100vh; width: 460px; max-width: 96vw; background: #12151c;
    border-left: 1px solid var(--line); transform: translateX(102%); transition: transform .18s ease; display: flex; flex-direction: column; z-index: 20; }
  #drawer.open { transform: translateX(0); }
  #drawer header { position: static; border-bottom: 1px solid var(--line); padding: 12px 14px; }
  #drawer h2 { font-size: 14px; margin: 0; font-weight: 600; }
  #drawer .sub { color: var(--muted); font-size: 12px; }
  #thread { flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
  .entry { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; background: #1a1f29; }
  .entry .meta { font-size: 11px; color: var(--muted); display: flex; gap: 8px; flex-wrap: wrap; }
  .entry .body { margin-top: 4px; white-space: pre-wrap; word-break: break-word; }
  .entry .acts { display: flex; gap: 6px; margin-top: 6px; }
  .entry .acts button { padding: 2px 8px; font-size: 11px; border-radius: 6px; opacity: .75; }
  .entry .acts button:hover { opacity: 1; }
  .entry.corrected { opacity: .75; }
  .entry .fixed { color: #f59e0b; font-size: 11px; }
  .corr-toggle { align-self: flex-start; margin-top: 6px; padding: 2px 8px; font-size: 11px; border-radius: 6px;
    background: transparent; color: #f59e0b; border-color: #7f2b2b; }
  .corrections { display: none; margin: 6px 0 0 8px; padding-left: 10px; border-left: 2px solid #7f2b2b; flex-direction: column; gap: 8px; }
  .corrections.show { display: flex; }
  .corrections .entry { background: #1a1a20; }
  #toggle-corrections { font-size: 11px; padding: 2px 8px; }
  #reply-chip { display: none; align-items: center; gap: 8px; font-size: 12px; color: var(--muted);
    border: 1px dashed var(--line); border-radius: 8px; padding: 6px 8px; }
  #reply-chip.show { display: flex; }
  #reply-chip b { color: var(--text); font-weight: 600; }
  #reply-chip button { margin-left: auto; padding: 2px 8px; font-size: 11px; }
  /* 回复的层级：左侧竖线 + 缩进，像一个真正的子楼层 */
  .replies { margin: 8px 0 2px 14px; padding-left: 12px; border-left: 2px solid #232c3d; }
  .replies .entry { background: #0d1119; }
  .ghost-floor { margin: 8px 0 2px 0; padding: 6px 10px; border: 1px dashed #2a3242; border-radius: 8px; font-size: 12px; color: var(--muted); }
  .ghost-floor .replies { margin-left: 12px; }
  .foldbar { display: flex; align-items: center; gap: 8px; margin: 6px 0 0 14px; font-size: 12px; color: var(--muted); }
  .foldbar button { font-size: 12px; padding: 2px 8px; }
  .entry.retract { border-color: #7f2b2b; }
  .entry.decision { border-color: #2b5cff; }
  #composer { border-top: 1px solid var(--line); padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
  #composer textarea { min-height: 64px; resize: vertical; }
  #composer .row { display: flex; gap: 8px; align-items: center; }
  .tabs { display: inline-flex; gap: 4px; margin-right: 6px; }
  .tab { background: transparent; color: var(--muted); border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  .tab.active { background: #1d2740; color: #dbe6ff; border-color: #2b5cff; }
  main[hidden] { display: none !important; }
  /* 队列/甘特是普通文档流，不能继承看板的 7 列网格 */
  #queue, #gantt { display: block; }
  #queue, #gantt { padding: 16px; overflow: auto; }
  .qgroup { background: var(--card); border: 1px solid var(--line); border-radius: 12px; margin-bottom: 14px; }
  .qgroup > header { display: flex; align-items: baseline; gap: 10px; padding: 10px 14px; border-bottom: 1px solid var(--line); }
  .qgroup h3 { margin: 0; font-size: 14px; }
  .qgroup .muted { color: var(--muted); font-size: 12px; }
  .qrow { display: grid; grid-template-columns: 54px 1fr 90px 90px 120px; gap: 10px; padding: 8px 14px; border-top: 1px solid #1b2130; font-size: 13px; align-items: center; }
  .qrow:first-of-type { border-top: none; }
  .qrow .prio { font-size: 11px; padding: 2px 6px; border-radius: 6px; text-align: center; }
  .prio.high { background: #3a1d1d; color: #ff9f9f; }
  .prio.normal { background: #1d2740; color: #9fb6ff; }
  .prio.low { background: #1f2a1f; color: #9fd9a0; }
  .qrow .state { color: var(--muted); font-size: 12px; }
  .qrow.overdue { outline: 1px solid #7f2b2b; border-radius: 8px; }
  #gantt svg { width: 100%; height: auto; }
  .legendbar { display: flex; gap: 14px; margin: 6px 0 10px; font-size: 12px; color: var(--muted); }
  .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; }
  .gaxis text { fill: var(--muted); font-size: 11px; }
  .glabel { fill: #c8d3e8; font-size: 11px; }
  .gbar { cursor: pointer; }
  .gbar:hover { opacity: 0.85; }
  .gtoday { stroke: #ff6b6b; stroke-width: 1.5; stroke-dasharray: 4 3; }
</style>
</head>
<body>
<div id="offline" hidden style="background:#5a1f1f;color:#ffd9d9;padding:8px 14px;font-size:13px">连不上控制面：现在看到的是上次加载的数据，恢复后会自动更新</div>
<header>
  <h1>DSH Roam 任务板</h1>
  <span class="pill" id="status">连接中…</span>
  <span class="pill" id="identity">身份：未知</span>
  <span class="grow"></span>
  <span class="tabs">
    <button class="tab active" data-view="board">看板</button>
    <button class="tab" data-view="queue">我的队列</button>
    <button class="tab" data-view="gantt">甘特图</button>
  </span>
  <button id="new" class="primary">＋ 新建任务</button>
  <button id="seed" class="ghost">灌演示数据</button>
  <button id="refresh" class="ghost">刷新</button>
</header>

<main id="board"></main>
<main id="queue" hidden></main>
<main id="gantt" hidden></main>
<footer><span>直接改地址栏 #token=… 可切换身份；点卡片上的按钮推进状态（非法转换会被服务端拒绝）。</span> <span id="mode-hint" class="muted"></span></footer>

<dialog id="dialog">
  <form method="dialog" id="form">
    <h2>新建任务</h2>
    <label>标题<input name="title" required maxlength="120" placeholder="例如：给 B 机演示跨机接续" /></label>
    <label>目标<textarea name="goal" rows="3" placeholder="完成后算达成的标准"></textarea></label>
    <label>优先级
      <select name="priority">
        <option value="normal">普通</option>
        <option value="high">高</option>
        <option value="low">低</option>
      </select>
    </label>
    <div class="row" style="justify-content:flex-end">
      <button value="cancel" class="ghost" formnovalidate>取消</button>
      <button value="ok" class="primary">创建</button>
    </div>
  </form>
</dialog>

<aside id="drawer" aria-hidden="true">
  <header>
    <h2 id="thread-title">任务讨论</h2>
    <div class="sub" id="thread-sub">只追加：谁、哪台设备、哪个渠道、什么时候</div>
    <div class="row" style="margin-top:6px"><button id="toggle-corrections" class="ghost">展开全部更正</button></div>
  </header>
  <div id="thread"></div>
  <div id="composer">
    <div id="reply-chip"><span id="reply-text"></span><button id="reply-cancel" class="ghost">取消</button></div>
    <p id="readonly-hint" class="muted" hidden>只读身份：追加讨论需要在地址栏加 #token=&lt;有写权限的令牌&gt;（本机可用 roam-local）</p>
    <textarea id="entry-body" maxlength="4000" placeholder="写点什么（Ctrl+Enter 提交）"></textarea>
    <div class="row">
      <select id="entry-kind">
        <option value="comment">评论</option>
        <option value="update">进展</option>
        <option value="feedback">反馈</option>
        <option value="decision">结论</option>
        <option value="retract">更正</option>
      </select>
      <button id="entry-send" class="primary">追加</button>
      <button id="drawer-close" class="ghost">关闭</button>
    </div>
  </div>
</aside>

<div class="toast" id="toast"></div>

<script>
const STATES = [
  ['QUEUED', '待办', '--queued'],
  ['RUNNING', '进行中', '--running'],
  ['WAITING', '等待', '--waiting'],
  ['PAUSED', '暂停', '--paused'],
  ['COMPLETED', '已完成', '--completed'],
  ['FAILED', '失败', '--failed'],
  ['CANCELLED', '已取消', '--cancelled'],
];

const ACTIONS = {
  QUEUED: [['RUNNING', '开始'], ['CANCELLED', '取消']],
  RUNNING: [['COMPLETED', '完成'], ['WAITING', '等待'], ['PAUSED', '暂停'], ['CANCELLED', '取消'], ['FAILED', '失败']],
  WAITING: [['RUNNING', '恢复'], ['PAUSED', '暂停'], ['FAILED', '失败'], ['CANCELLED', '取消']],
  PAUSED: [['RUNNING', '恢复'], ['QUEUED', '退回待办'], ['CANCELLED', '取消']],
  COMPLETED: [],
  FAILED: [['QUEUED', '重试']],
  CANCELLED: [],
};

const BASE = location.origin + '/api/roam/v1';
// 标题来自用户输入，插进 HTML 前必须转义
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
// 优先级会被拼进 class 属性：只允许这三个，其余一律按 normal 处理
const PRIO_CLASS = { high: 'high', normal: 'normal', low: 'low' };
const prioClass = (value) => PRIO_CLASS[value] ?? 'normal';
// 服务端渲染页面时会把这个占位符换成只读令牌：没带 #token 时也能看到清单
const BOARD_TOKEN = '__ROAM_BOARD_TOKEN__';
// 服务端告诉我们这个令牌能不能写：readonly / write
const BOARD_MODE = '__ROAM_BOARD_MODE__';
const OIDC_MODE = BOARD_MODE === 'oidc';
const CURRENT_USER = '__ROAM_USER__';
const tokenOf = () => {
  // OIDC 模式没有页面令牌：身份在 HttpOnly 会话 cookie 里，JS 读不到（这是对的）
  if (OIDC_MODE) return '';
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  return hash.get('token') || localStorage.getItem('roam-token') || BOARD_TOKEN;
};

const deviceOf = () => {
  let id = localStorage.getItem('roam-device');
  if (!id) {
    id = 'web-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('roam-device', id);
  }
  return id;
};

const newKey = () =>
  (globalThis.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'web-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

const api = async (path, init = {}) => {
  const token = tokenOf();
  if (token) localStorage.setItem('roam-token', token);
  const method = (init.method || 'GET').toUpperCase();
  let response;
  try {
    response = await fetch(BASE + path, {
    ...init,
    // OIDC 模式：同源请求自动带上 HttpOnly 会话 cookie
    ...(OIDC_MODE ? { credentials: 'same-origin' } : {}),
    headers: {
      'content-type': 'application/json',
      'x-channel': 'web',
      'x-device-id': deviceOf(),
      // 写操作服务端强制要求幂等键；页面以前没带，浏览器里所有写都会 400
      ...(method === 'GET' ? {} : { 'idempotency-key': newKey() }),
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(init.headers || {}),
    },
  });
  } catch (networkError) {
    // 断网/控制面挂了：必须说人话，否则用户以为"刷新了但没变化"
    setOffline(true);
    throw new Error('连不上控制面（' + (networkError && networkError.message ? networkError.message : '网络错误') + '）');
  } finally {
    if (response && response.ok) setOffline(false);
  }

  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!response.ok) {
    const message = body?.error?.message || ('HTTP ' + response.status);
    throw new Error(message + (body?.error?.code ? '（' + body.error.code + '）' : ''));
  }
  return body;
};

/** 离线提示：断网时顶部长条，恢复后自动消失 */
const setOffline = (off) => {
  const bar = document.getElementById('offline');
  if (bar) bar.hidden = !off;
};

// 兜底：任何没被接住的异步错误都要说出来，不能静默
window.addEventListener('unhandledrejection', (event) => {
  const message = String(event?.reason?.message ?? event?.reason ?? '未知错误');
  toast(/连不上|Failed to fetch|NetworkError/i.test(message) ? message : ('操作失败：' + message), true);
});

const toast = (text, isError) => {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.className = 'toast show' + (isError ? ' err' : '');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.className = 'toast'; }, 2600);
};

let tasks = [];

function card(task) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.taskId = task.taskId || task.id || '';

  // 线程视图：一行进度、步骤、静默、结论——都是服务端现算的，页面不重算。
  // 单独一个块：这几行讲的是"这件事现在怎么样了"，和标题/目标分开，人才读得出来。
  const thread = task.thread || null;
  const threadBlock = document.createElement('div');
  threadBlock.className = 'thread-block';
  let threadHasContent = false;

  if (thread && thread.line) {
    const line = document.createElement('p');
    line.className = 'thread-line';
    line.textContent = thread.line;
    threadBlock.appendChild(line);
    threadHasContent = true;
  }

  if (thread && (thread.stepsTotal > 0 || thread.quietMinutes || thread.noNews || (thread.settle && thread.settle.needed))) {
    const meta = document.createElement('div');
    meta.className = 'hint thread-meta';
    const bits = [];
    if (thread.stepsTotal > 0) bits.push('步骤 ' + thread.stepsDone + '/' + thread.stepsTotal);
    if (thread.quietMinutes) bits.push('安静 ' + thread.quietMinutes + ' 分钟');
    if (thread.noNews) bits.push('没有任何新消息');
    if (thread.group === 'resolved') bits.push('已消掉');
    else if (thread.group === 'ready') bits.push('等你看');
    else if (thread.settle && thread.settle.needed) bits.push('等你判断');
    meta.textContent = bits.join(" · ");
    threadBlock.appendChild(meta);
    threadHasContent = true;
  }

  // 消掉/恢复：线程视图里唯一需要人动手的动作
  if (thread) {
    const toggle = document.createElement('button');
    toggle.className = 'ghost';
    toggle.setAttribute('data-thread-resolve', String(task.taskId));
    toggle.textContent = thread.resolved ? '恢复' : '消掉';
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        await api('/tasks/' + encodeURIComponent(task.taskId) + '/thread', {
          method: 'POST',
          body: JSON.stringify(thread.resolved ? { reopen: true } : { resolve: true }),
        });
        await load();
      } finally {
        toggle.disabled = false;
      }
    };
    threadBlock.appendChild(toggle);
    threadHasContent = true;
  }

  if (threadHasContent) el.appendChild(threadBlock);

  const title = document.createElement('h3');
  title.textContent = task.title || '(无标题)';
  el.appendChild(title);

  if (task.goal) {
    const goal = document.createElement('p');
    goal.textContent = task.goal;
    el.appendChild(goal);
  }

  if (Number(task.commentCount) > 0) {
    const badge = document.createElement('div');
    badge.className = 'hint card-comments';
    badge.textContent = '💬 ' + Number(task.commentCount) + ' 条留言';
    el.appendChild(badge);
  }

  const id = document.createElement('div');
  id.className = 'id';
  id.textContent = task.taskId || task.id || '';
  el.appendChild(id);

  const actions = ACTIONS[task.state] || [];
  {
    const row = document.createElement('div');
    row.className = 'row';
    const talk = document.createElement('button');
    talk.className = 'ghost talk';
    talk.id = 'talk-' + (task.taskId || task.id);
    talk.textContent = '讨论';
    talk.onclick = () => openThread(task);
    row.appendChild(talk);
    el.appendChild(row);
  }
  if (actions.length > 0) {
    const row = document.createElement('div');
    row.className = 'row';
    for (const [to, label] of actions) {
      const button = document.createElement('button');
      button.textContent = label;
      button.onclick = async () => {
        button.disabled = true;
        try {
          await api('/tasks/' + encodeURIComponent(task.taskId || task.id) + '/transition', {
            method: 'POST',
            body: JSON.stringify({ to }),
          });
          toast('已推进到 ' + to);
          load();
        } catch (error) {
          toast(error.message, true);
          button.disabled = false;
        }
      };
      row.appendChild(button);
    }
    el.appendChild(row);
  }
  return el;
}

function render() {
  const board = document.getElementById('board');
  board.innerHTML = '';
  for (const [state, label, colorVar] of STATES) {
    const column = document.createElement('section');
    column.className = 'col';

    const heading = document.createElement('h2');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = 'var(' + colorVar + ')';
    heading.appendChild(dot);
    heading.appendChild(document.createTextNode(label));

    const items = tasks.filter((task) => task.state === state);
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = '(' + items.length + ')';
    heading.appendChild(count);
    column.appendChild(heading);

    const cards = document.createElement('div');
    cards.className = 'cards';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '—';
      cards.appendChild(empty);
    } else {
      for (const task of items) cards.appendChild(card(task));
    }
    column.appendChild(cards);
    board.appendChild(column);
  }
}

let currentTaskId = null;
/** 正在回复/更正哪一条；null 表示发新条目 */
let replyTarget = null;
/** 展开了哪些条目的更正（跨自动刷新保留）；null 表示没开"全部展开" */
const expandedCorrections = new Set();
let correctionsAllOpen = false;

function setReplyTarget(target) {
  replyTarget = target;
  const chip = document.getElementById('reply-chip');
  const text = document.getElementById('reply-text');
  const kindSelect = document.getElementById('entry-kind');
  if (!target) {
    chip.classList.remove('show');
    text.textContent = '';
    document.getElementById('entry-body').placeholder = '写点什么（Ctrl+Enter 提交）';
    return;
  }
  const verb = target.mode === 'correct' ? '更正' : '回复';
  text.innerHTML = '';
  const strong = document.createElement('b');
  strong.textContent = '#' + target.seq;
  text.appendChild(document.createTextNode(verb + ' '));
  text.appendChild(strong);
  if (target.mode === 'correct') text.appendChild(document.createTextNode('（会标记为"更正"，原条目保留）'));
  chip.classList.add('show');
  if (target.mode === 'correct') {
    kindSelect.value = 'retract';
  } else if (kindSelect.value === 'retract') {
    kindSelect.value = 'comment';
  }
  document.getElementById('entry-body').placeholder =
    verb + ' #' + target.seq + '：' + (target.preview || '').slice(0, 40);
  document.getElementById('entry-body').focus();
}

const KIND_LABEL = { comment: '评论', update: '进展', feedback: '反馈', decision: '结论', retract: '更正' };

async function openThread(task) {
  currentTaskId = task.taskId || task.id;
  setReplyTarget(null);
  document.getElementById('thread-title').textContent = '讨论 · ' + (task.title || currentTaskId);
  document.getElementById('thread-sub').textContent = '任务 ' + currentTaskId;
  document.getElementById('drawer').classList.add('open');
  document.getElementById('drawer').setAttribute('aria-hidden', 'false');
  document.body.classList.add('drawer-open');
  await loadThread();
  document.getElementById('entry-body').focus();
}

function closeThread() {
  document.getElementById('drawer').classList.remove('open');
  document.getElementById('drawer').setAttribute('aria-hidden', 'true');
  document.body.classList.remove('drawer-open');
  currentTaskId = null;
}

async function loadThread() {
  const box = document.getElementById('thread');
  if (!currentTaskId) return;
  try {
    const body = await api('/tasks/' + encodeURIComponent(currentTaskId) + '/discussion?limit=200');
    const items = body?.data?.items ?? [];
    const seqById = new Map(items.map((item) => [item.entryId, item.seq]));
    box.textContent = '';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '还没有人说过话。';
      box.appendChild(empty);
      return;
    }

    const makeEntry = (item, nested) => {
      const el = document.createElement('div');
      el.className = 'entry ' + (item.kind === 'retract' ? 'retract' : item.kind === 'decision' ? 'decision' : '') +
        (nested ? ' nested' : '');
      el.dataset.seq = String(item.seq);
      const meta = document.createElement('div');
      meta.className = 'meta';
      const who = item.deviceId ? item.author + '@' + item.deviceId : item.author;
      const replyLabel = item.replyTo ? ' · 回应 #' + (seqById.get(item.replyTo) ?? item.replyTo) : '';
      meta.textContent = '#' + item.seq + ' · ' + (KIND_LABEL[item.kind] || item.kind) + ' · ' + who +
        ' · ' + (item.source || 'api') + ' · ' + (item.createdAt || '') + replyLabel;
      const body = document.createElement('div');
      body.className = 'body';
      body.textContent = item.body || '';
      el.appendChild(meta);
      el.appendChild(body);

      const acts = document.createElement('div');
      acts.className = 'acts';
      for (const [mode, label] of [['reply', '回复'], ['correct', '更正']]) {
        const button = document.createElement('button');
        button.className = 'ghost';
        button.dataset.act = mode;
        button.dataset.seq = String(item.seq);
        button.textContent = label;
        button.onclick = () => setReplyTarget({ entryId: item.entryId, seq: item.seq, mode, preview: item.body || '' });
        acts.appendChild(button);
      }
      el.appendChild(acts);
      return el;
    };

    // 更正是"挂在被更正条目下面"的，默认折叠，避免一屏全是更正把主线埋掉
    const correctionsOf = new Map();
    for (const item of items) {
      if (item.correctsSeq === null || item.correctsSeq === undefined) continue;
      const list = correctionsOf.get(item.correctsSeq) ?? [];
      list.push(item);
      correctionsOf.set(item.correctsSeq, list);
    }
    // 回复要挂在被回复那条下面：按 replyTo 建树，深度决定缩进。
    // 树结构算在 /board/model.js（服务端单测用的同一份文件）。
    const nodes = model ? model.nestReplies(items) : items.map((item) => ({ entry: item, depth: 0, parentSeq: null, orphan: false }));

    const renderInto = (host, item, depth, orphan) => {
      const nestedList = correctionsOf.get(item.seq);
      if (item.correctsSeq !== null && item.correctsSeq !== undefined) {
        // 目标不在当前视图（例如只翻了后半段）的更正，单独兜底渲染
        if (!items.some((other) => other.seq === item.correctsSeq)) {
          host.appendChild(makeEntry(item, true));
        }
        return;
      }
      const el = makeEntry(item, depth > 0);
      if (orphan) {
        const tip = document.createElement('div');
        tip.className = 'fixed';
        tip.textContent = '这条是对 #' + (item.replyTo || '?') + ' 的回复，那条不在当前视图里';
        el.appendChild(tip);
      }
      if (nestedList && nestedList.length > 0) {
        el.classList.add('corrected');
        const latest = nestedList[nestedList.length - 1];
        const toggle = document.createElement('button');
        toggle.className = 'corr-toggle ghost';
        toggle.dataset.corr = String(item.seq);
        toggle.textContent = '已被 #' + latest.seq + ' 更正（共 ' + nestedList.length + ' 条）· 展开';
        const list = document.createElement('div');
        list.className = 'corrections';
        list.dataset.corrFor = String(item.seq);
        const wasOpen = correctionsAllOpen || expandedCorrections.has(String(item.seq));
        if (wasOpen) list.classList.add('show');
        toggle.textContent =
          '已被 #' + latest.seq + ' 更正（共 ' + nestedList.length + ' 条）· ' + (wasOpen ? '收起' : '展开');
        for (const correction of nestedList) list.appendChild(makeEntry(correction, true));
        toggle.onclick = () => {
          const open = list.classList.toggle('show');
          if (open) expandedCorrections.add(String(item.seq));
          else expandedCorrections.delete(String(item.seq));
          toggle.textContent =
            '已被 #' + latest.seq + ' 更正（共 ' + nestedList.length + ' 条）· ' + (open ? '收起' : '展开');
        };
        el.appendChild(toggle);
        el.appendChild(list);
        if (nestedList.length > 1) {
          const warn = document.createElement('div');
          warn.className = 'fixed';
          warn.textContent = '这条存在多个更正版本，以序号最大的一条为准';
          el.appendChild(warn);
        }
      }
      host.appendChild(el);
      return el;
    };

    // 每条只渲染一次：先按"回复关系"分组，再从根往下递归。
    // 子层级可以收起/展开（BBS 那种"展开 N 条回复"），状态记在 localStorage。
    const COLLAPSE_KEY = 'roam-collapsed-' + currentTaskId;
    const collapsed = new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]'));
    const saveCollapsed = () => {
      try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed])); } catch (error) { /* 隐私模式下忽略 */ }
    };

    const childrenOf = new Map();
    for (const node of nodes) {
      const key = node.parentSeq === null || node.parentSeq === undefined ? 'root' : String(node.parentSeq);
      const bucket = childrenOf.get(key) ?? [];
      bucket.push(node);
      childrenOf.set(key, bucket);
    }

    const renderTree = (host, key, depth) => {
      for (const node of childrenOf.get(key) ?? []) {
        // 占位楼层（原楼层已删）：只画一行说明，下面的回复照常挂在它里面
        if (node.placeholder) {
          const ghost = document.createElement('div');
          ghost.className = 'ghost-floor';
          ghost.dataset.seq = String(node.entry.seq);
          ghost.textContent = '#' + node.entry.seq + '（原楼层已删除，下面是对它的回复）';
          host.appendChild(ghost);
          const ghostKids = document.createElement('div');
          ghostKids.className = 'replies';
          ghost.appendChild(ghostKids);
          renderTree(ghostKids, String(node.entry.seq), depth + 1);
          continue;
        }
        const el = renderInto(host, node.entry, depth, node.orphan);
        if (!el) continue;
        const kids = childrenOf.get(String(node.entry.seq)) ?? [];
        if (kids.length === 0) continue;
        const descendants = model ? model.descendantsOf(nodes, node.entry.seq) : kids.length;
        const seqKey = String(node.entry.seq);

        const bar = document.createElement('div');
        bar.className = 'foldbar';
        const toggle = document.createElement('button');
        toggle.className = 'ghost';
        toggle.dataset.fold = seqKey;
        const holder = document.createElement('div');
        holder.className = 'replies';
        const paint = () => {
          const closed = collapsed.has(seqKey);
          holder.hidden = closed;
          toggle.textContent = closed
            ? '展开 ' + descendants + ' 条回复'
            : '收起 ' + descendants + ' 条回复';
        };
        toggle.onclick = () => {
          if (collapsed.has(seqKey)) collapsed.delete(seqKey);
          else collapsed.add(seqKey);
          saveCollapsed();
          paint();
        };
        bar.appendChild(toggle);
        el.appendChild(bar);
        el.appendChild(holder);
        paint();
        if (!holder.hidden) renderTree(holder, seqKey, depth + 1);
        else renderTree(holder, seqKey, depth + 1); // 先建好，收起时只是 hidden，展开无需重新请求
        holder.hidden = collapsed.has(seqKey);
        paint();
      }
    };
    renderTree(box, 'root', 0);
    const globalButton = document.getElementById('toggle-corrections');
    if (globalButton) {
      const anyOpen = correctionsAllOpen || expandedCorrections.size > 0;
      globalButton.textContent = anyOpen ? '收起全部更正' : '展开全部更正';
    }
    box.scrollTop = box.scrollHeight;
  } catch (error) {
    box.textContent = '读取讨论失败：' + error.message;
  }
}

async function sendEntry() {
  if (!currentTaskId) return;
  const textarea = document.getElementById('entry-body');
  const body = textarea.value.trim();
  if (!body) { toast('内容不能为空', true); return; }
  const button = document.getElementById('entry-send');
  button.disabled = true;
  try {
    const kind = document.getElementById('entry-kind').value;
    const payload = { body, kind, source: 'web' };
    if (replyTarget) payload.replyTo = replyTarget.entryId;
    await api('/tasks/' + encodeURIComponent(currentTaskId) + '/discussion', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    textarea.value = '';
    toast(replyTarget ? (kind === 'retract' ? '已更正' : '已回复') : '已追加');
    setReplyTarget(null);
    await loadThread();
  } catch (error) {
    // 只读身份最容易踩：内容还留在框里，但要说清怎么才能发出去
    if (/403|PERMISSION_DENIED|task\.write/i.test(String(error.message))) {
      toast('当前身份只能读：在地址栏加 #token=<有写权限的令牌> 再发', true);
    } else {
      toast(error.message, true);
    }
  } finally {
    button.disabled = false;
  }
}

document.getElementById('drawer-close').onclick = closeThread;
document.getElementById('toggle-corrections').onclick = () => {
  const button = document.getElementById('toggle-corrections');
  const anyOpen = correctionsAllOpen || expandedCorrections.size > 0;
  correctionsAllOpen = !anyOpen;
  expandedCorrections.clear();
  button.textContent = correctionsAllOpen ? '收起全部更正' : '展开全部更正';
  loadThread();
};
document.getElementById('reply-cancel').onclick = () => setReplyTarget(null);
document.getElementById('entry-send').onclick = sendEntry;
document.getElementById('entry-body').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); sendEntry(); }
});

async function load() {
  const status = document.getElementById('status');
  try {
    const body = await api('/tasks?limit=200');
    tasks = body?.data?.items ?? [];
    const counts = {};
    for (const task of tasks) counts[task.state] = (counts[task.state] || 0) + 1;
    if (currentTaskId) loadThread();
    const truncated = tasks.length >= 200 ? '（只显示最近 200 条，可能还有更早的）' : '';
    status.textContent = '共 ' + tasks.length + ' 个任务' + truncated + ' · ' +
      Object.entries(counts).map(([k, v]) => (STATES.find(([s]) => s === k)?.[1] || k) + ' ' + v).join(' / ');
    render();
    if (currentView !== 'board') renderInsights();
  } catch (error) {
    status.textContent = '读取失败：' + error.message;
    if (/连不上控制面|Failed to fetch|NetworkError/i.test(String(error.message))) {
      setOffline(true);
      toast('连不上控制面：现在看到的是上次加载的数据', true);
    }
    if (/401|UNAUTHENTICATED/.test(error.message)) {
      status.textContent = BOARD_MODE === 'readonly'
    ? '读不到任务：页面自带的是只读令牌，写操作需要在地址栏加 #token=<有写权限的令牌>'
    : '读不到任务：检查控制面是否可达，或令牌是否失效（页面自带的是可写令牌）';
    }
  }
}

// ---------------------------------------------------------------- 视图切换：看板 / 队列 / 甘特
// 队列与甘特的算法在 /board/model.js（服务端单测用的是同一个文件），页面只负责画。
// 这段代码位于 String.raw 模板里：不许出现反引号与美元大括号，一律用拼接。
let currentView = 'board';
let model = null;
import('/board/model.js')
  .then((mod) => { model = mod; if (currentView !== 'board') renderInsights(); })
  .catch(() => {});

const viewOf = () => (location.hash.match(/view=(queue|gantt)/) ?? [])[1] ?? 'board';

function switchView(view) {
  currentView = view;
  document.getElementById('board').hidden = view !== 'board';
  document.getElementById('queue').hidden = view !== 'queue';
  document.getElementById('gantt').hidden = view !== 'gantt';
  for (const tab of document.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.view === view);
  }
  if (view !== 'board') renderInsights();
}

function renderInsights() {
  if (!model) return;
  const now = Date.now();
  if (currentView === 'queue') renderQueue(now);
  if (currentView === 'gantt') renderGantt(now);
}

function renderQueue(now) {
  const host = document.getElementById('queue');
  const groups = model.buildQueueView(tasks, now).groups;
  if (groups.length === 0) {
    host.innerHTML = '<p class="muted">还没有任务。</p>';
    return;
  }
  const stateName = (state) => (STATES.find((pair) => pair[0] === state) ?? [state, state])[1];
  const parts = [];
  for (const group of groups) {
    const states = Object.entries(group.byState)
      .map((entry) => stateName(entry[0]) + ' ' + entry[1])
      .join(' / ');
    const rows = [];
    if (group.queue.length === 0) {
      rows.push('<div class="qrow"><span></span><span class="muted">没有在办的任务</span><span></span><span></span><span></span></div>');
    } else {
      for (const item of group.queue) {
        const prio = item.priority === 'high' ? '高' : item.priority === 'low' ? '低' : '普通';
        const due = item.dueAt
          ? (item.overdue ? '已逾期 ' : '截止 ') + item.dueAt.slice(5, 16).replace('T', ' ')
          : '—';
        rows.push(
          '<div class="qrow' + (item.overdue ? ' overdue' : '') + '" data-task="' + esc(item.taskId) + '">' +
          '<span class="prio ' + prioClass(item.priority) + '">' + prio + '</span>' +
          '<span class="qtitle">' + esc(item.title) + '</span>' +
          '<span class="state">' + esc(stateName(item.state)) + '</span>' +
          '<span class="state">' + item.ageHours + ' 小时</span>' +
          '<span class="state">' + esc(due) + '</span>' +
          '</div>'
        );
      }
    }
    parts.push(
      '<section class="qgroup"><header><h3>' + esc(group.user) + '</h3>' +
      '<span class="muted">在办 ' + group.open + ' / 共 ' + group.total + ' ｜ ' + esc(states) + '</span></header>' +
      rows.join('') + '</section>'
    );
  }
  host.innerHTML = parts.join('');
  for (const row of host.querySelectorAll('.qrow[data-task]')) {
    row.onclick = () => openThread(row.dataset.task);
  }
}

const GANTT_COLORS = {
  QUEUED: '#5b6b8c', RUNNING: '#2b5cff', WAITING: '#e0a63c', PAUSED: '#9b6bff',
  COMPLETED: '#2f9e5f', FAILED: '#c04545', CANCELLED: '#6b7280',
};

function renderGantt(now) {
  const host = document.getElementById('gantt');
  const view = model.buildGanttView(tasks, { to: now, limit: 80 });
  if (!view.bars || view.bars.length === 0) {
    host.innerHTML = '<p class="muted">还没有可以画的任务。</p>';
    return;
  }
  const rowHeight = 22;
  const top = 28;
  const left = 250;
  const width = 900;
  const right = 70;
  const height = top + view.bars.length * rowHeight + 18;
  const from = Date.parse(view.from);
  const to = Date.parse(view.to);
  const span = Math.max(1, to - from);
  const x = (time) => left + ((time - from) / span) * width;

  const axis = [];
  for (let index = 0; index <= 6; index += 1) {
    const time = from + (span * index) / 6;
    const label = new Date(time).toISOString().slice(5, 16).replace('T', ' ');
    const anchor = index === 6 ? 'end' : 'start';
    const dx = index === 6 ? -3 : 3;
    axis.push(
      '<line x1="' + x(time) + '" y1="' + (top - 10) + '" x2="' + x(time) + '" y2="' + (height - 12) + '" stroke="#1b2130" />' +
      '<text x="' + (x(time) + dx) + '" y="' + (top - 14) + '" text-anchor="' + anchor + '">' + label + '</text>'
    );
  }

  let y = top;
  let lastUser = null;
  const rows = [];
  for (const bar of view.bars) {
    if (bar.user !== lastUser) {
      if (lastUser !== null) {
        rows.push('<line x1="0" y1="' + (y - 2) + '" x2="' + (left + width + right) + '" y2="' + (y - 2) + '" stroke="#1b2130" />');
      }
      rows.push('<text class="glabel" x="6" y="' + (y + 9) + '" fill="#8fa3c8">' + esc(bar.user.slice(0, 28)) + '</text>');
      y += 16;
      lastUser = bar.user;
    }
    const bx = left + (bar.left / 100) * width;
    const bw = Math.max(2, (bar.width / 100) * width);
    const tip = bar.title + ' ｜ ' + bar.state + ' ｜ ' +
      bar.start.slice(5, 16).replace('T', ' ') + ' → ' + bar.end.slice(5, 16).replace('T', ' ');
    rows.push(
      '<text class="glabel" x="14" y="' + (y + 11) + '">' + esc(bar.title.slice(0, 26)) + '</text>' +
      '<rect class="gbar" x="' + bx.toFixed(1) + '" y="' + (y + 2) + '" width="' + bw.toFixed(1) +
      '" height="' + (rowHeight - 8) + '" rx="3" fill="' + (GANTT_COLORS[bar.state] || '#5b6b8c') +
      '" data-task="' + esc(bar.taskId) + '"><title>' + esc(tip) + '</title></rect>'
    );
    y += rowHeight;
  }

  const todayX = now >= from && now <= to ? x(now) : null;
  const outline = todayX === null
    ? ''
    : '<line class="gtoday" x1="' + todayX.toFixed(1) + '" y1="' + (top - 10) + '" x2="' + todayX.toFixed(1) + '" y2="' + (height - 12) + '" />' +
      '<text class="gaxis" x="' + (todayX + 4) + '" y="' + (height - 2) + '" fill="#ff8a8a" font-size="11">现在</text>';
  const legend = Object.keys(GANTT_COLORS).map((state) =>
    '<span class="legend"><i style="background:' + GANTT_COLORS[state] + '"></i>' +
    esc((STATES.find((pair) => pair[0] === state) ?? [state, state])[1]) + '</span>').join('');
  const clipped = view.clipped > 0
    ? '<p class="muted">只画了最早的 80 条，另有 ' + view.clipped + ' 条未画。</p>'
    : '';
  host.innerHTML =
    '<p class="muted">时间口径：起点用认领时间（没认领过用创建时间），终点终态用更新时间、未结束用截止时间或"现在"。一行一个任务，按人分组。</p>' +
    '<div class="legendbar">' + legend + '</div>' +
    '<svg viewBox="0 0 ' + (left + width + right) + ' ' + height + '" role="img" aria-label="任务甘特图">' +
    '<g class="gaxis">' + axis.join('') + '</g>' + rows.join('') + outline + '</svg>' + clipped;

  for (const bar of host.querySelectorAll('.gbar')) {
    bar.onclick = () => openThread(bar.dataset.task);
  }
}

for (const tab of document.querySelectorAll('.tab')) {
  tab.onclick = () => switchView(tab.dataset.view);
}

document.getElementById('refresh').onclick = refreshWithFeedback;

// 刷新失败必须说出来：用户点了"刷新"看到没变化，会以为任务本来就没更新
async function refreshWithFeedback() {
  try {
    await load();
    toast('已刷新');
  } catch (error) {
    toast(String(error?.message ?? '刷新失败'), true);
  }
}
document.getElementById('new').onclick = () => document.getElementById('dialog').showModal();

document.getElementById('form').addEventListener('submit', async (event) => {
  const button = event.submitter;
  if (!button || button.value !== 'ok') return;
  event.preventDefault();
  const data = new FormData(event.target);
  try {
    await api('/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title: String(data.get('title') || '').trim(),
        goal: String(data.get('goal') || '').trim(),
        priority: String(data.get('priority') || 'normal'),
      }),
    });
    document.getElementById('dialog').close();
    event.target.reset();
    toast('已创建');
    load();
  } catch (error) {
    toast(error.message, true);
  }
});

document.getElementById('seed').onclick = async () => {
  try {
    await api('/demo/seed', { method: 'POST', body: JSON.stringify({}) });
    toast('演示数据已灌入');
    load();
  } catch (error) {
    toast('灌数据失败：' + error.message, true);
  }
};

// 身份：从算子板里的 token 反推不出来，所以只显示"有/无令牌"
const usingBoardToken = !new URLSearchParams(location.hash.replace(/^#/, '')).get('token') && !localStorage.getItem('roam-token');
document.getElementById('mode-hint').textContent = OIDC_MODE
  ? '当前页面：公司账号登录（无页面令牌；退出用 /auth/logout）'
  : BOARD_MODE === 'readonly'
  ? '当前页面：只读（写操作需在地址栏加 #token=<写令牌>）'
  : '当前页面：可读可写（用页面自带的看板身份）';
if (OIDC_MODE) {
  document.getElementById('identity').textContent = '身份：' + (CURRENT_USER || '公司账号');
} else if (BOARD_MODE === 'readonly') {
  document.getElementById('identity').textContent = '身份：只读（要写就加 #token=…）';
  document.getElementById('readonly-hint').hidden = false;
  document.getElementById('entry-send').title = '当前只读，需要写令牌';
} else {
  document.getElementById('identity').textContent = usingBoardToken ? '身份：看板共享身份（可读可写）' : '身份：凭令牌（见服务端台账）';
}

load();
switchView(viewOf());
setInterval(load, 4000);
window.addEventListener('hashchange', () => location.reload());
</script>
</body>
</html>`;

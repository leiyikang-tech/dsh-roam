/**
 * 公开分享页（不需要登录）。
 *
 * 三条原则：
 *   1. **只给能公开的**：标题、状态、目标、计划项、产物清单（名字/大小/短哈希）。
 *      不给事件链、不给产物内容、不给内部 id——分享链接是"给他看一眼"，不是"给他接管"。
 *   2. **打不开要说清为什么**：不存在 404、撤销/过期 410，而不是 200 空页面。
 *   3. **不知道谁在看**：不记 IP、不记 UA，只记被看了几次。
 */
export function renderSharedPage(view: {
  task: { title: string; state: string; goal: string | null; assignee: string | null; updatedAt: string };
  planItems: Array<{ title: string; status: string; dueAt: unknown }>;
  artifacts: Array<{ name: string; size: number; sha256: string; createdAt: string }>;
  expiresAt: string;
  uses: number;
  comments?: Array<{ commentId: string; author: string; text: string; at: string }>;
  allowComment?: boolean;
}, token: string): string {
  const esc = (value: unknown): string =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
  const comments = view.comments ?? [];
  const commentHtml = comments.length === 0
    ? '<div class="empty">还没有人留言</div>'
    : comments.map((item) => '<div style="border-top:1px solid #2a2f3a;padding:8px 0"><div class="meta">' + esc(item.author) + ' · ' + String(item.at).replace('T', ' ').slice(0, 16) + '</div><div>' + esc(item.text) + '</div></div>').join('');
  const stateClass = view.task.state === 'COMPLETED' ? 'ok' : view.task.state === 'FAILED' ? 'bad' : 'warn';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${esc(view.task.title)} · 只读分享</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --card:#171a21; --line:#252a34; --ink:#e6e9ef; --dim:#8b93a3; --ok:#3fb950; --warn:#d29922; --bad:#f85149; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.6 -apple-system,"Segoe UI",system-ui,sans-serif; }
  main { max-width:820px; margin:0 auto; padding:32px 20px 60px; }
  .badge { display:inline-block; font-size:12px; padding:2px 10px; border-radius:999px; border:1px solid var(--line); color:var(--dim); }
  .badge.ok { color:var(--ok); border-color:var(--ok); }
  .badge.warn { color:var(--warn); border-color:var(--warn); }
  .badge.bad { color:var(--bad); border-color:var(--bad); }
  h1 { font-size:20px; margin:14px 0 6px; }
  .meta { color:var(--dim); font-size:13px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:16px; margin-top:18px; }
  .card h2 { font-size:13px; color:var(--dim); margin:0 0 10px; font-weight:600; }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:7px 6px; border-bottom:1px solid var(--line); font-size:13px; }
  th { color:var(--dim); font-weight:500; font-size:12px; }
  .empty { color:var(--dim); }
  .note { color:var(--dim); font-size:12px; margin-top:24px; line-height:1.7; }
  code { font-family:ui-monospace,Consolas,monospace; font-size:12px; color:var(--warn); }
</style>
</head>
<body>
<main>
  <span class="badge">只读分享</span>
  <span class="badge ${stateClass}">${esc(view.task.state)}</span>
  <h1>${esc(view.task.title)}</h1>
  <div class="meta">
    ${view.task.assignee ? `负责人：${esc(view.task.assignee)} · ` : ''}更新于 ${esc(view.task.updatedAt.slice(0, 19).replace('T', ' '))}
     · 链接有效至 ${esc(view.expiresAt.slice(0, 19).replace('T', ' '))} · 被查看 ${view.uses} 次
  </div>

  ${view.task.goal ? `<div class="card"><h2>目标</h2><div>${esc(view.task.goal)}</div></div>` : ''}

  <div class="card">
    <h2>计划项（${view.planItems.length}）</h2>
    ${view.planItems.length === 0 ? '<div class="empty">暂无</div>' : `<table>
      <thead><tr><th>待办</th><th>状态</th><th>到期</th></tr></thead>
      <tbody>${view.planItems.map((item) => `<tr><td>${esc(item.title)}</td><td>${esc(item.status)}</td><td class="meta">${esc(item.dueAt ? String(item.dueAt).slice(0, 10) : '-')}</td></tr>`).join('')}</tbody>
    </table>`}
  </div>

  <div class="card">
    <h2>产物（${view.artifacts.length}）</h2>
    ${view.artifacts.length === 0 ? '<div class="empty">暂无</div>' : `<table>
      <thead><tr><th>名称</th><th>大小</th><th>sha256</th></tr></thead>
      <tbody>${view.artifacts.map((item) => `<tr><td>${esc(item.name)}</td><td class="meta">${item.size} B</td><td><code>${esc(item.sha256)}…</code></td></tr>`).join('')}</tbody>
    </table>`}
  </div>

  <div class="card" id="comment-box">
    <h2>讨论${view.allowComment ? '' : '（只读）'}</h2>
    <div id="comments">${commentHtml}</div>
${view.allowComment ? `
      <div style="display:grid;gap:8px;margin-top:10px">
        <input id="c-author" placeholder="你的昵称（必填，别人才知道是谁说的）" maxlength="40" />
        <textarea id="c-text" rows="3" maxlength="500" placeholder="说点什么（500 字以内）"></textarea>
        <div><button id="c-send">发表</button> <span class="meta" id="c-hint"></span></div>
      </div>` : '<div class="empty">组织者没开评论；有意见请直接回给分享链接给你的人。</div>'}
  </div>

  <div class="note">
    这是一个只读页面：不含事件链、不含产物内容，也无法在此修改任何东西。<br />
    链接由任务创建者分享，可随时撤销；过期或被撤销后此页会明确告知。<br />
    页面不记录访问者身份，只累计被查看次数。
  </div>
</main>
<script>
(function(){
  var TOKEN = '';
  var list = document.getElementById("comments");
  function esc(value){ return String(value == null ? "" : value).replace(/[&<>"\']/g, function(c){ return ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","\'":"&#39;"})[c]; }); }
  function paint(items){
    if (!items || items.length === 0) { list.innerHTML = '<div class="empty">还没有人留言</div>'; return; }
    list.innerHTML = items.map(function(item){
      return '<div style="border-top:1px solid #2a2f3a;padding:8px 0">' +
        '<div class="meta">' + esc(item.author) + " · " + String(item.at).replace("T"," ").slice(0,16) + "</div>" +
        '<div>' + esc(item.text) + "</div></div>";
    }).join("");
  }
  function load(){
    fetch(location.pathname + "/comments.json").then(function(r){ return r.json(); }).then(function(body){
      paint(body && body.data ? body.data.items : []);
    }).catch(function(){});
  }
  var send = document.getElementById("c-send");
  if (send) {
    send.onclick = function(){
      var author = document.getElementById("c-author").value.trim();
      var text = document.getElementById("c-text").value.trim();
      var hint = document.getElementById("c-hint");
      if (!author) { hint.textContent = "先填昵称"; return; }
      if (text.length < 2) { hint.textContent = "太短了"; return; }
      fetch(location.pathname + "/comments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ author: author, text: text })
      }).then(function(r){ return r.json().then(function(body){ return { ok: r.ok, body: body }; }); })
        .then(function(result){
          if (!result.ok) { hint.textContent = (result.body && result.body.error ? result.body.error.message : "没发出去"); return; }
          document.getElementById("c-text").value = "";
          hint.textContent = "已发表（其他人会实时看到）";
            if (!stream) load();

        }).catch(function(){ hint.textContent = "网络不对，稍后再试"; });
    };
  }
          // 实时：别人刚说的话直接出现在页面上，不用刷新
  var stream = null;
  function connect(){
    if (typeof EventSource === "undefined") return;
    stream = new EventSource(location.pathname + "/comments.stream");
    stream.addEventListener("comment", function(event){
      var item = null;
      try { item = JSON.parse(event.data); } catch (error) { return; }
      var box = document.getElementById("comments");
      if (!box) return;
      if (box.querySelector(".empty")) box.innerHTML = "";
      var row = document.createElement("div");
      row.style.cssText = "border-top:1px solid #2a2f3a;padding:8px 0";
      var meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = item.author + " · " + String(item.at).replace("T", " ").slice(0, 16);
      var body = document.createElement("div");
      body.textContent = item.text;
      row.appendChild(meta);
      row.appendChild(body);
      box.appendChild(row);
      var hint = document.getElementById("c-hint");
      if (hint) hint.textContent = "有新留言";
    });
    stream.onerror = function(){ if (stream) { stream.close(); stream = null; } setTimeout(connect, 3000); };
  }
  connect();

  load();
})();
</script>

</body>
</html>`;
}

export function renderShareError(status: number, message: string): string {
  const title = status === 410 ? '链接已失效' : '链接打不开';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="robots" content="noindex" />
<title>${title}</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0f1115; color:#e6e9ef;
         font:14px/1.6 -apple-system,"Segoe UI",system-ui,sans-serif; }
  .box { text-align:center; padding:28px 32px; border:1px solid #252a34; border-radius:12px; background:#171a21; }
  h1 { font-size:17px; margin:0 0 8px; }
  p { color:#8b93a3; margin:0; }
</style></head>
<body><div class="box"><h1>${title}</h1><p>${message.replace(/[<>&]/g, '')}</p></div></body></html>`;
}

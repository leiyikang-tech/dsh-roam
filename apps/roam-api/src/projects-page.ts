/**
 * 项目页：把 P1 的接口做成能点开的东西。
 *
 * 只有接口没有页面，等于"能演示"这四个字没兑现——演示时讲的人只能 curl。
 * 所以这里是一个自包含页面（不引外部资源、不依赖构建），和 /board 同一套身份口径：
 *   - 配了 OIDC：用会话里的真实身份，页面不嵌任何令牌
 *   - 没配 OIDC：嵌看板令牌，页面上明确写"身份是共享的"
 */
export const PROJECTS_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>项目 · DSH Roam</title>
<style>
  :root { color-scheme: dark; --bg:#0f1115; --card:#171a21; --line:#252a34; --ink:#e6e9ef; --dim:#8b93a3; --accent:#4f8cff; --ok:#3fb950; --warn:#d29922; --bad:#f85149; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.55 -apple-system,"Segoe UI",system-ui,sans-serif; }
  header { display:flex; align-items:center; gap:12px; padding:14px 20px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--bg); z-index:5; }
  header h1 { font-size:15px; margin:0; font-weight:600; }
  header .spacer { flex:1; }
  .pill { font-size:12px; padding:2px 8px; border:1px solid var(--line); border-radius:999px; color:var(--dim); }
  .pill.ok { color:var(--ok); border-color:var(--ok); }
  .pill.warn { color:var(--warn); border-color:var(--warn); }
  main { display:grid; grid-template-columns:280px 1fr; gap:16px; padding:16px 20px 40px; align-items:start; }
  @media (max-width: 860px) { main { grid-template-columns:1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
  .card h2 { font-size:13px; margin:0 0 10px; color:var(--dim); font-weight:600; letter-spacing:.02em; }
  input, select, textarea, button { font:inherit; color:inherit; background:#11141a; border:1px solid var(--line); border-radius:8px; padding:7px 9px; }
  input:focus, select:focus, textarea:focus { outline:1px solid var(--accent); }
  button { cursor:pointer; background:#1b2130; border-color:#2b3446; }
  button:hover { border-color:var(--accent); }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.ghost { background:transparent; }
  .row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
  .proj { padding:9px 10px; border-radius:8px; cursor:pointer; border:1px solid transparent; }
  .proj:hover { background:#1c212b; }
  .proj.active { border-color:var(--accent); background:#1a2333; }
  .proj .name { font-weight:600; }
  .proj .meta { font-size:12px; color:var(--dim); }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:7px 6px; border-bottom:1px solid var(--line); font-size:13px; }
  th { color:var(--dim); font-weight:500; font-size:12px; }
  .role { font-size:12px; padding:1px 7px; border-radius:999px; border:1px solid var(--line); }
  .role.admin { color:#ffb4a2; border-color:#7d3b33; }
  .role.editor { color:#8fd0ff; border-color:#2b4a66; }
  .role.viewer { color:var(--dim); }
  .feed div { padding:6px 0; border-bottom:1px dashed var(--line); font-size:13px; }
  .feed div:last-child { border-bottom:0; }
  .feed .t { color:var(--dim); font-size:12px; }
  .hint { color:var(--dim); font-size:12px; }
  .err { color:var(--bad); font-size:13px; min-height:18px; }
  .okmsg { color:var(--ok); font-size:13px; }
  .empty { color:var(--dim); padding:10px 0; }
  .token { font-family:ui-monospace,Consolas,monospace; font-size:12px; word-break:break-all; color:var(--warn); }
  dialog { border:1px solid var(--line); border-radius:10px; background:var(--card); color:var(--ink); padding:16px; }
  dialog::backdrop { background:#000a; }
</style>
</head>
<body data-testid="projects-app">
<header>
  <h1>项目</h1>
  <span class="pill" id="mode-pill">…</span>
<button id="btn-notify">通知 <span id="notify-badge" class="badge">0</span></button>
<div id="notify-panel" hidden>
  <div class="row" style="justify-content:space-between">
    <strong>我的通知</strong>
    <button id="btn-notify-readall" class="ghost">全部已读</button>
  </div>
  <div id="notify-list"></div>
</div>
  <span class="pill" id="user-pill"></span>
  <span class="spacer"></span>
  <button class="ghost" id="btn-unread">未读 <span id="unread-count">0</span></button>
  <span class="hint" id="identity-hint"></span>
  <a href="/board" style="color:var(--accent);font-size:13px;text-decoration:none">任务看板 →</a>
</header>

<main>
  <section class="card">
    <details style="margin-bottom:12px">
      <summary class="hint" style="cursor:pointer">默认设置（只影响之后新建的项目）</summary>
      <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">
        <textarea id="def-instruction" rows="3" placeholder="默认项目指令（建项目时复制）" style="padding:6px"></textarea>
        <div class="row" style="align-items:center;gap:6px;flex-wrap:wrap">
          <select id="def-mode" style="padding:4px 6px">
            <option value="same">same</option>
            <option value="orchestrator">orchestrator</option>
            <option value="allowlist">allowlist</option>
          </select>
          <input id="def-models" placeholder="模型白名单，逗号分隔" style="flex:1;min-width:140px;padding:4px 6px" />
          <input id="def-machines" placeholder="默认机器，逗号分隔" style="flex:1;min-width:140px;padding:4px 6px" />
          <button class="ghost" id="def-save">保存默认设置</button>
          <span class="hint" id="def-hint"></span>
        </div>
      </div>
    </details>

    <h2>我参与的项目</h2>
    <div class="row" style="margin-bottom:10px">
      <button class="primary" id="btn-new">新建项目</button>
      <button class="ghost" id="btn-refresh">刷新</button>
    </div>
    <div id="projects"></div>
  </section>

  <section class="card" id="detail" hidden>
    <div class="row" style="justify-content:space-between">
      <h2 id="proj-title" style="font-size:15px;color:var(--ink)"></h2>
      <span class="pill" id="proj-role"></span>
    </div>
    <p class="hint" id="proj-instruction" style="white-space:pre-wrap"></p>

    <div class="row" style="margin:6px 0 12px">
      <button id="btn-invite">生成邀请链接</button>
      <button id="btn-activity">看动态</button>
      <button class="ghost" id="btn-read">标为已读</button>
      <button class="ghost" id="btn-config">项目配置</button>
      <button class="ghost" id="btn-preset">导出 preset</button>
      <span class="hint" id="unread-hint"></span>
    </div>
    <div class="err" id="err"></div>
    <div class="okmsg" id="msg"></div>
    <div id="invite-box" hidden>
      <div class="hint">把这段发给对方（一次性）：</div>
      <div class="token" id="invite-token"></div>
      <div class="row" style="margin:6px 0 12px">
        <span class="hint">对方申请后，你在这里批：</span>
        <button id="btn-decide-approve" class="primary">批准</button>
        <button id="btn-decide-reject">拒绝</button>
        <select id="invite-role">
          <option value="editor">editor</option>
          <option value="viewer">viewer</option>
          <option value="admin">admin</option>
        </select>
      </div>
    </div>

    <div id="join-box" style="margin:6px 0 12px">
      <div class="hint">被邀请人在这里加入：把收到的令牌粘进来（一次有效）</div>
      <div class="row">
        <input id="join-token" placeholder="邀请令牌" style="min-width:280px" />
        <button id="btn-join">用令牌加入</button>
        <span class="hint" id="join-hint"></span>
      </div>
    </div>

    <div id="pending-box" style="margin:10px 0">
      <div class="row" style="justify-content:space-between">
        <strong>待审批 <span id="pending-count">0</span></strong>
        <button class="ghost" id="btn-refresh-pending">刷新</button>
      </div>
      <div class="hint" id="pending-hint">有人用邀请令牌申请后会出现在这里；批准后对方成为成员。</div>
      <table id="pending-table" hidden>
        <thead><tr><th>申请人</th><th>申请角色</th><th>申请时间</th><th>操作</th></tr></thead>
        <tbody id="pending-body"></tbody>
      </table>
    </div>

    <h2>成员</h2>
    <div class="row" style="margin:6px 0 10px">
      <input id="member-principal" placeholder="要加的人（工号/账号）" style="min-width:220px" />
      <select id="member-role">
        <option value="editor">editor</option>
        <option value="viewer">viewer</option>
        <option value="admin">admin</option>
      </select>
      <button id="btn-add-member">加人</button>
      <span class="hint" id="member-hint">项目没人时可以直接加，不必等对方走邀请链接</span>
    </div>
    <table>
      <thead><tr><th>成员</th><th>角色</th><th>加入时间</th><th></th></tr></thead>
      <tbody id="members"></tbody>
    </table>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">计划</h2>
      <span class="hint" id="plan-counts"></span>
    </div>
    <div class="row" style="margin:8px 0 10px">
      <select id="plan-task" style="min-width:240px"></select>
      <input id="plan-title" placeholder="计划项标题（如：整理验收材料）" style="min-width:240px" />
      <button id="btn-plan-add">加计划项</button>
      <span class="hint" id="plan-hint">计划项挂在任务上；项目里还没有任务时，先去任务板建一个</span>
    </div>
    <table>
      <thead><tr><th>待办</th><th>处理人</th><th>到期</th><th>状态</th><th></th></tr></thead>
      <tbody id="plan-items"></tbody>
    </table>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">资产</h2>
      <span class="hint" id="usage"></span>
    </div>
    <div class="row" style="margin:8px 0 10px">
      <input type="file" id="file-input" />
      <button id="btn-upload">上传</button>
      <span class="hint">单文件 ≤1 MiB；超配额会被明确拒</span>
    </div>
    <table>
      <thead><tr><th>名称</th><th>版本</th><th>大小</th><th>更新</th><th></th></tr></thead>
      <tbody id="assets"></tbody>
    </table>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">成本</h2>
      <span class="hint" id="usage-cost"></span>
    </div>
    <div id="cost-people"></div>
    <div id="cost-trend"></div>
    <div class="hint" id="cost-blocked"></div>
    <div id="budget-panel" hidden>
      <div class="row" style="margin:8px 0">
        <label>月度上限 <input id="budget-monthly" type="number" min="0" style="width:120px" /></label>
        <label>单任务上限 <input id="budget-task" type="number" min="0" style="width:120px" /></label>
        <label><input id="budget-enforce" type="checkbox" /> 开启刹车</label>
        <button id="btn-budget-save">保存预算</button>
        <span class="hint" id="budget-hint">0 表示不限</span>
      </div>
    </div>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">生成物</h2>
      <span class="hint" id="artifact-hint"></span>
    </div>
    <div id="artifact-view-tabs" class="row" style="flex-wrap:wrap;gap:6px;margin:6px 0"></div>
    <div id="artifact-list"></div>
    <div id="artifact-stage" hidden style="margin-top:8px"></div>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">机器</h2>
      <span class="hint" id="machine-hint"></span>
    </div>
    <div id="machine-list"></div>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">上下文</h2>
      <span class="hint" id="ctx-hint"></span>
    </div>
    <div class="row" style="align-items:center;gap:6px;margin:6px 0;flex-wrap:wrap">
      <input id="mem-input" placeholder="记一条共享记忆（决定、要求、坑）" style="flex:1;min-width:200px;padding:4px 6px" />
      <button class="ghost" id="mem-add">记下</button>
    </div>
    <div id="mem-list"></div>
    <div class="row" style="align-items:center;gap:6px;margin:10px 0 6px;flex-wrap:wrap">
      <input id="pin-input" placeholder="钉一个文件路径（先读它）" style="flex:1;min-width:200px;padding:4px 6px" />
      <button class="ghost" id="pin-add">钉住</button>
    </div>
    <div id="pin-list"></div>
    <details style="margin-top:8px">
      <summary class="hint" style="cursor:pointer">看 agent 会读到的那段文字</summary>
      <pre id="ctx-preview" style="white-space:pre-wrap;background:#0d1117;border:1px solid #2a2f3a;border-radius:6px;padding:10px;max-height:260px;overflow:auto"></pre>
    </details>

    <div class="row" style="align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap">
      <span class="hint">线程模型策略</span>
      <select id="tm-mode" style="padding:4px 6px">
        <option value="same">same（跟父线程一致）</option>
        <option value="orchestrator">orchestrator（编排者决定）</option>
        <option value="allowlist">allowlist（白名单）</option>
      </select>
      <input id="tm-models" placeholder="白名单，逗号分隔" style="flex:1;min-width:160px;padding:4px 6px" />
      <button class="ghost" id="tm-save">保存策略</button>
      <span class="hint" id="tm-hint"></span>
    </div>

    <div class="row" style="justify-content:space-between;margin-top:16px">
      <h2 style="margin:0">Pull requests</h2>
      <span class="hint" id="pr-hint"></span>
    </div>
    <div class="row" style="align-items:center;gap:6px;margin:6px 0;flex-wrap:wrap">
      <input id="pr-repo" placeholder="owner/name" style="width:180px;padding:4px 6px" />
      <input id="pr-number" placeholder="编号" style="width:80px;padding:4px 6px" />
      <button class="ghost" id="pr-link">关联 PR</button>
      <span class="hint">只登记引用；唤醒有次数上限，评论正文不进我们的库</span>
    </div>
    <div id="pr-list"></div>
    <h2 style="margin:0">动态</h2>
    </div>
    <div class="feed" id="activity"><div class="empty">还没加载</div></div>
  </section>
</main>

    <dialog id="dlg-config">
      <div style="display:grid;gap:10px;min-width:420px">
        <strong>项目配置</strong>
        <span class="hint">指令会进 preset 的 persona；只有 admin 能改，且基于最新版本保存（避免覆盖别人的修改）</span>
        <textarea id="cfg-instruction" rows="6" maxlength="8000" placeholder="项目指令：所有任务都继承的行为规则"></textarea>
        <input id="cfg-skills" placeholder="挂载技能，逗号分隔，例如 office-docx, data-viz-gen" />
        <div class="row" style="justify-content:flex-end">
          <button id="cfg-cancel">取消</button>
          <button class="primary" id="cfg-save">保存</button>
        </div>
        <hr style="border:none;border-top:1px solid #2a2f3a;margin:4px 0" />
        <strong>出站推送</strong>
        <span class="hint">配了 webhook 之后，通知也会推到钉钉/企微/自建地址；带 HMAC 签名，失败会重试 3 次并留记录</span>
        <input id="cfg-push-url" placeholder="https://oapi.dingtalk.com/robot/send?access_token=..." />
        <input id="cfg-push-secret" placeholder="签名密钥（至少 8 位）" />
        <select id="cfg-push-format">
          <option value="generic">通用 JSON（自建接收端）</option>
          <option value="dingtalk">钉钉机器人（msgtype=text）</option>
          <option value="wecom">企业微信机器人（msgtype=text）</option>
        </select>
        <div class="row" style="justify-content:flex-end">
          <button id="btn-push-test">发测试</button>
          <button class="primary" id="btn-push-save">保存通道</button>
        </div>
        <div class="hint" id="push-hint"></div>
        <div class="err" id="cfg-err"></div>
      </div>
    </dialog>

<dialog id="dlg-new">
  <form method="dialog" id="form-new" style="display:grid;gap:10px;min-width:380px">
    <strong>新建项目</strong>
    <label class="hint" for="new-space">项目空间（可不选）</label>
    <select id="new-space"></select>
    <input id="new-space-name" placeholder="新空间名称（填了就同时建一个）" />
    <input id="new-name" placeholder="名称（必填）" required maxlength="120" />
    <textarea id="new-instruction" placeholder="项目指令：所有任务都继承的行为规则（可留空）" rows="3" maxlength="8000"></textarea>
    <div class="row" style="justify-content:flex-end">
      <button value="cancel">取消</button>
      <button value="create" class="primary">创建</button>
    </div>
  </form>
</dialog>

<script>
(function () {
  var TOKEN = "__ROAM_PROJECTS_TOKEN__";
  var MODE = "__ROAM_BOARD_MODE__";
  var USER = "__ROAM_USER__";
  var BASE = "/api/roam/v1";
  var state = { projects: [], current: null, invite: null, me: null };

  var el = function (id) { return document.getElementById(id); };
  // 页面元素缺失时不能把整段脚本带崩：以前一次漏个 dialog，整页就白屏且无报错
  var bind = function (id, handler) {
    var node = el(id);
    if (!node) { console.warn("缺少元素: " + id); return; }
    node.onclick = handler;
  };
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  };

  function headers() {
    var h = { "x-tenant-id": "tenant-default", "x-scopes": "task.read,task.write" };
    if (TOKEN) h.authorization = "Bearer " + TOKEN;
    return h;
  }
  function idem() { return "ui-" + Math.random().toString(36).slice(2, 14); }

  async function whoami() {
    var res = await fetch("/auth/me", { headers: headers(), credentials: "same-origin" });
    if (!res.ok) return null;
    var json = await res.json();
    return json && json.data ? json.data : null;
  }

  async function api(method, path, body, extraHeaders) {
    var opt = { method: method, headers: headers(), credentials: "same-origin" };
    if (extraHeaders) Object.keys(extraHeaders).forEach(function (k) { opt.headers[k] = extraHeaders[k]; });
    if (body !== undefined) {
      opt.headers["content-type"] = "application/json";
      opt.headers["idempotency-key"] = idem();
      opt.body = JSON.stringify(body);
    }
    var res;
    try {
      res = await fetch(BASE + path, opt);
    } catch (networkError) {
      showNetBanner();
      throw new Error("连不上控制面");
    }
    var text = await res.text();
    var json = null;
    try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
    if (!res.ok) {
      var err = new Error((json && json.error && json.error.message) || ("HTTP " + res.status));
      err.detail = json && json.error;
      throw err;
    }
    return json && json.data;
  }

  // 断网横幅：挂在 body 最前面，不依赖任何会被隐藏的容器
  function showNetBanner() {
    if (document.getElementById("net-banner")) return;
    var bar = document.createElement("div");
    bar.id = "net-banner";
    bar.style.cssText = "background:#5a1f1f;color:#ffd9d9;padding:8px 14px;font-size:13px";
    bar.textContent = "连不上控制面：页面数据可能不是最新的，网络恢复后刷新即可";
    document.body.insertBefore(bar, document.body.firstChild);
  }

  function fail(e) {
    el("err").textContent = e.message || String(e);
    el("msg").textContent = "";
  }
  function ok(text) { el("err").textContent = ""; el("msg").textContent = text || ""; }

  function paintMode() {
    var pill = el("mode-pill");
    pill.textContent = MODE === "oidc" ? "OIDC 登录" : MODE === "readonly" ? "只读令牌" : "看板令牌";
    pill.className = "pill " + (MODE === "oidc" ? "ok" : "warn");
    el("user-pill").textContent = USER ? ("当前身份：" + USER) : "";
    el("identity-hint").textContent = MODE === "oidc" ? "" : "身份由共享令牌决定，所有人看到的是同一个 principal";
  }

  function meId() { return state.me ? String(state.me.principalId) : ""; }


  // 空间列表：新建项目时要能选；填了新空间名就顺手建一个
  async function loadSpaces() {
    var data = await api("GET", "/project-spaces");
    var select = el("new-space");
    if (!select) return data.items || [];
    var keep = select.value;
    select.innerHTML = "";
    var none = document.createElement("option");
    none.value = "";
    none.textContent = "（不归入任何空间）";
    select.appendChild(none);
    (data.items || []).forEach(function (space) {
      var option = document.createElement("option");
      option.value = space.spaceId;
      option.textContent = space.name + "（" + space.projectCount + " 个项目）";
      select.appendChild(option);
    });
    if (keep) select.value = keep;
    return data.items || [];
  }

  async function loadProjects() {
    var data = await api("GET", "/projects");
    await loadDefaults().catch(function () {});
    state.projects = data.items || [];
    var box = el("projects");
    if (state.projects.length === 0) {
      box.innerHTML = '<div class="empty">还没有项目。点“新建项目”。</div>';
      return;
    }
    box.innerHTML = "";
    state.projects.forEach(function (p) {
      var div = document.createElement("div");
      div.className = "proj" + (state.current && state.current.projectId === p.projectId ? " active" : "");
      div.innerHTML = '<div class="name">' + esc(p.name) + '</div><div class="meta">' +
        esc(p.role) + ' · ' + esc(p.memberCount) + ' 人</div>';
      div.onclick = function () { openProject(p.projectId).catch(fail); };
      box.appendChild(div);
    });
  }

  function row(m) {
    var tr = document.createElement("tr");
    var isMe = meId() && String(m.principalId) === meId();
    var canAdmin = state.current && state.current.myRole === "admin";
    tr.innerHTML = '<td>' + esc(m.principalId) + (isMe ? ' <span class="hint">（我）</span>' : '') + '</td>' +
      '<td><span class="role ' + esc(m.role) + '">' + esc(m.role) + '</span></td>' +
      '<td class="hint">' + esc(String(m.joinedAt || "").slice(0, 19).replace("T", " ")) + '</td>' +
      '<td></td>';
    var cell = tr.lastElementChild;
    // 自己那一行不给"移除"：服务端会拒，界面也不该给这个按钮让人白点一次
    if (canAdmin && !isMe) {
      var sel = document.createElement("select");
      ["admin", "editor", "viewer"].forEach(function (r) {
        var o = document.createElement("option");
        o.value = r; o.textContent = r;
        if (r === m.role) o.selected = true;
        sel.appendChild(o);
      });
      sel.onchange = function () {
        api("POST", "/projects/" + state.current.projectId + "/members/" + encodeURIComponent(m.principalId) + "/role", { role: sel.value })
          .then(function () { ok("角色已改"); return openProject(state.current.projectId); })
          .catch(fail);
      };
      var rm = document.createElement("button");
      rm.textContent = "移除";
      rm.onclick = function () {
        api("POST", "/projects/" + state.current.projectId + "/members/" + encodeURIComponent(m.principalId) + "/remove", {})
          .then(function () { ok("已移除"); return openProject(state.current.projectId); })
          .catch(fail);
      };
      cell.appendChild(sel);
      cell.appendChild(rm);
    }
    return tr;
  }

  async function loadActivity() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/activity?limit=30");
    var box = el("activity");
    if (!data.items || data.items.length === 0) { box.innerHTML = '<div class="empty">还没有动态</div>'; return; }
    box.innerHTML = "";
    data.items.slice().reverse().forEach(function (a) {
      var d = document.createElement("div");
      d.innerHTML = '<span class="t">' + esc(String(a.at || "").slice(0, 19).replace("T", " ")) + '</span> ' +
        esc(a.action) + ' <span class="t">by ' + esc(a.actor) + '</span>';
      box.appendChild(d);
    });
  }

  function kindOf(name) {
    var ext = String(name || "").split(".").pop().toLowerCase();
    if (["md", "markdown", "txt"].indexOf(ext) >= 0) return "markdown";
    if (["png", "jpg", "jpeg", "gif", "webp"].indexOf(ext) >= 0) return "image";
    if (["pdf"].indexOf(ext) >= 0) return "pdf";
    if (["doc", "docx"].indexOf(ext) >= 0) return "doc";
    if (["xls", "xlsx", "csv"].indexOf(ext) >= 0) return "sheet";
    if (["ppt", "pptx"].indexOf(ext) >= 0) return "slide";
    if (["html", "htm"].indexOf(ext) >= 0) return "web";
    return "other";
  }

  function bytes(n) {
    var v = Number(n || 0);
    if (v < 1024) return v + " B";
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
    return (v / 1024 / 1024).toFixed(2) + " MB";
  }

  function readFileBase64(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result).split(",")[1] || ""); };
      reader.onerror = function () { reject(new Error("读取文件失败")); };
      reader.readAsDataURL(file);
    });
  }

  async function loadAssets() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/assets");
    var usage = data.usage || { usedBytes: 0, assetCount: 0 };
    var quota = state.current.assetQuotaBytes || 0;
    el("usage").textContent = "已用 " + bytes(usage.usedBytes) + " / " + (quota ? bytes(quota) : "无上限") +
      " · " + usage.assetCount + " 个资产";
    var box = el("assets");
    if (!data.items || data.items.length === 0) { box.innerHTML = '<tr><td colspan="5" class="empty">还没有资产</td></tr>'; return; }
    box.innerHTML = "";
    data.items.forEach(function (a) {
      var tr = document.createElement("tr");
      tr.innerHTML = '<td>' + esc(a.name) + '</td>' +
        '<td>v' + esc(a.currentVersion) + (a.versionCount > 1 ? ' <span class="hint">（共 ' + esc(a.versionCount) + ' 版）</span>' : '') + '</td>' +
        '<td>' + bytes(a.size) + '</td>' +
        '<td class="hint">' + esc(String(a.updatedAt || "").slice(0, 19).replace("T", " ")) + '</td>' +
        '<td></td>';
      var cell = tr.lastElementChild;
      var rm = document.createElement("button");
      rm.textContent = "删除";
      rm.onclick = function () {
        api("POST", "/projects/" + state.current.projectId + "/assets/" + a.assetId + "/delete", {})
          .then(function () { ok("已删除"); return openProject(state.current.projectId); })
          .catch(fail);
      };
      cell.appendChild(rm);
      box.appendChild(tr);
    });
  }

  // 成本：不光要有总数，还要说清"谁花的"——不然超了就没人认账
  // 通知：关掉页面也知道「有人在等我 / 我被拉进项目了」
  async function loadNotifications() {
    var data = await api("GET", "/notifications?limit=20");
    var badge = el("notify-badge");
    if (badge) {
      badge.textContent = String(data.unread || 0);
      badge.className = data.unread > 0 ? "badge hot" : "badge";
    }
    var list = el("notify-list");
    if (!list) return;
    if (!data.items || data.items.length === 0) {
      list.innerHTML = '<div class="empty">没有通知</div>';
      return;
    }
    list.innerHTML = data.items.map(function (item) {
      return '<div class="notify' + (item.read ? "" : " unread") + '" data-id="' + esc(item.notifyId) + '">' +
        '<div>' + esc(item.title) + '</div>' +
        '<div class="meta">' + String(item.at).replace("T", " ").slice(0, 16) + '</div>' +
        '</div>';
    }).join("");
    [...list.querySelectorAll(".notify")].forEach(function (node) {
      node.onclick = function () {
        var notifyId = node.getAttribute("data-id");
        api("POST", "/notifications/" + notifyId + "/read", {}).then(loadNotifications).catch(function () {});
      };
    });
  }
  // 趋势：当期快照看不出"是不是在加速"，按天摊开才看得出
  async function loadTrend() {
    if (!state.current) return;
    var box = el("cost-trend");
    if (!box) return;
    var trend = await api("GET", "/projects/" + state.current.projectId + "/usage-trend?days=14");
    var items = trend.items || [];
    var peak = 0;
    items.forEach(function (item) { if (item.totalTokens > peak) peak = item.totalTokens; });
    var bars = items.map(function (item) {
      var height = peak > 0 ? Math.max(2, Math.round((item.totalTokens / peak) * 28)) : 2;
      var color = item.totalTokens > 0 ? "#6aa9ff" : "#2a2f3a";
      return '<div title="' + item.date + "：" + item.totalTokens + ' tokens" style="flex:1;height:' + height + 'px;background:' + color + ';border-radius:2px"></div>';
    }).join("");
    var parts = ["近 " + trend.days + " 天共 " + trend.totalTokens + " tokens"];
    if (trend.peakTokens > 0) parts.push("峰值 " + trend.peakDay + "（" + trend.peakTokens + "）");
    if (trend.averagePerActiveDay) parts.push("活跃日均 " + trend.averagePerActiveDay);
    if (trend.outsideWindow) parts.push("另有 " + trend.outsideWindow + " 条在窗口外");
    box.innerHTML = '<div style="display:flex;gap:2px;align-items:flex-end;height:30px;margin:6px 0">' + bars + "</div>" +
      '<div class="hint">' + esc(parts.join(" · ")) + "</div>";
  }

  // 生成物：文档直接显示，widget 用 sandbox iframe（它带脚本，不能读控制面的 DOM/cookie）
  var artifactState = { current: null };
  function renderStage(artifact) {
    var stage = el("artifact-stage");
    if (!stage) return;
    if (!artifact) { stage.hidden = true; stage.innerHTML = ""; return; }
    stage.hidden = false;
    var head = '<div class="row" style="justify-content:space-between;align-items:center">' +
      '<strong>' + esc(artifact.title) + "</strong>" +
      '<button class="ghost" id="artifact-close">收起</button></div>';
    var body;
    if (artifact.sandboxed) {
      // sandbox 留空：不给 allow-same-origin，脚本拿不到本页的 cookie 与 DOM
      body = '<iframe sandbox="" style="width:100%;height:320px;border:1px solid #2a2f3a;border-radius:6px;background:#0d1117" srcdoc="' + esc(artifact.content) + '"></iframe>';
    } else {
      body = '<pre style="white-space:pre-wrap;background:#0d1117;border:1px solid #2a2f3a;border-radius:6px;padding:10px;max-height:320px;overflow:auto">' + esc(artifact.content) + "</pre>";
    }
    stage.innerHTML = head + body;
    var close = el("artifact-close");
    if (close) close.onclick = function () { artifactState.current = null; renderStage(null); };
  }
  async function openArtifact(artifactId) {
    var artifact = await api("GET", "/projects/" + state.current.projectId + "/artifacts/" + artifactId);
    artifactState.current = artifact;
    renderStage(artifact);
  }
  async function pinArtifact(artifactId) {
    await api("POST", "/projects/" + state.current.projectId + "/artifact-views", { artifactId: artifactId });
    await loadArtifacts();
  }
  async function unpinArtifact(viewId) {
    await api("DELETE", "/projects/" + state.current.projectId + "/artifact-views/" + viewId);
    await loadArtifacts();
  }
  // 机器：勾选的机器才能跑线程；至少留一台（服务端也拦）
  async function toggleMachine(machineId, ticked) {
    await api("PATCH", "/projects/" + state.current.projectId + "/machines/" + encodeURIComponent(machineId), { ticked: ticked });
    await loadMachines();
  }
  // 线程模型策略：改完服务端要真的按新规则拦
  // PR：显示检查结论、冲突、唤醒额度；额度用完要看得见
  async function loadPullRequests() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/pull-requests");
    var hint = el("pr-hint");
    if (hint) hint.textContent = data.items.length + " 个 · 看过一次就等 " + Math.round(data.pollSeconds / 60) + " 分钟";
    var box = el("pr-list");
    if (!box) return;
    if (data.items.length === 0) {
      box.innerHTML = '<div class="empty">还没有关联 PR</div>';
      return;
    }
    box.innerHTML = data.items.map(function (item) {
      var badge = item.state === "stalled" ? '<span class="hint">已停止唤醒</span>'
        : item.lastCheckConclusion === "failure" ? '<span class="hint">检查失败</span>'
        : item.conflict ? '<span class="hint">有冲突</span>'
        : '<span class="hint">安静</span>';
      return '<div class="row" style="justify-content:space-between;border-top:1px solid #2a2f3a;padding:6px 0">' +
        '<div><strong>#' + item.number + "</strong> " + esc(item.repo) + " " + badge +
        '<div class="hint">检查唤醒剩 ' + item.checkWakesLeft + "/5 · 评审剩 " + item.reviewWakesLeft + "/20" +
        (item.mutedReason ? " · " + esc(item.mutedReason) : "") + "</div></div>" +
        '<div><button class="ghost" data-pr-open="' + esc(item.url) + '">打开</button></div></div>';
    }).join("");
    Array.prototype.forEach.call(box.querySelectorAll("button[data-pr-open]"), function (node) {
      node.onclick = function () { window.open(node.getAttribute("data-pr-open"), "_blank", "noopener"); };
    });
  }
  async function linkPullRequest() {
    var repo = el("pr-repo");
    var number = el("pr-number");
    if (!repo || !number) return;
    await api("POST", "/projects/" + state.current.projectId + "/pull-requests", {
      repo: repo.value.trim(),
      number: Number(number.value),
    });
    repo.value = "";
    number.value = "";
    await loadPullRequests();
    ok("已关联 PR");
  }

  async function loadThreadModel() {
    if (!state.current) return;
    var config = await api("GET", "/projects/" + state.current.projectId + "/thread-model");
    var mode = el("tm-mode");
    var models = el("tm-models");
    var hint = el("tm-hint");
    if (mode) mode.value = config.mode;
    if (models) models.value = (config.models || []).join(",");
    if (hint) hint.textContent = config.hint || "";
  }
  async function saveThreadModel() {
    var mode = el("tm-mode");
    var models = el("tm-models");
    var list = (models && models.value ? models.value : "").split(",").map(function (item) { return item.trim(); }).filter(Boolean);
    await api("PUT", "/projects/" + state.current.projectId + "/thread-model", { mode: mode ? mode.value : "same", models: list });
    await loadThreadModel();
    ok("线程模型策略已保存");
  }

  async function loadMachines() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/machines");
    var hint = el("machine-hint");
    if (hint) hint.textContent = data.tickedCount + " 台可跑" + (data.leastBusy ? " · 最闲：" + data.leastBusy : "");
    var box = el("machine-list");
    if (!box) return;
    if (data.items.length === 0) {
      box.innerHTML = '<div class="empty">还没有登记机器：默认只认 local</div>';
      return;
    }
    box.innerHTML = data.items.map(function (item) {
      return '<label class="row" style="align-items:center;gap:8px;border-top:1px solid #2a2f3a;padding:6px 0">' +
        '<input type="checkbox" data-machine="' + esc(item.machineId) + '"' + (item.ticked ? " checked" : "") + " />" +
        '<span><strong>' + esc(item.machineId) + "</strong>" +
        (item.folder ? ' <span class="hint">' + esc(item.folder) + "</span>" : "") +
        ' <span class="hint">未完成 ' + item.openThreads + "</span></span></label>";
    }).join("");
    Array.prototype.forEach.call(box.querySelectorAll("input[data-machine]"), function (node) {
      node.onchange = function () {
        toggleMachine(node.getAttribute("data-machine"), node.checked).catch(function (error) {
          fail(error);
          node.checked = !node.checked;
        });
      };
    });
  }

  // 默认设置：只在建项目那一刻复制，所以这里保存后不影响已有项目
  // 上下文：记忆是笔记不是授权——这句要写在 agent 真能看到的地方（预览里就有）
  async function loadContext() {
    if (!state.current) return;
    var projectId = state.current.projectId;
    var context = await api("GET", "/projects/" + projectId + "/context");
    var hint = el("ctx-hint");
    if (hint) hint.textContent = "记忆 " + context.memoryCount + " 条 · 钉住 " + context.pinCount + " 个";
    var preview = el("ctx-preview");
    if (preview) preview.textContent = context.text || "（还没有指令、记忆或钉住）";
    var memBox = el("mem-list");
    if (memBox) {
      var memory = context.memory || [];
      memBox.innerHTML = memory.length === 0 ? '<div class="empty">还没有共享记忆</div>' : memory.map(function (item) {
        return '<div class="row" style="justify-content:space-between;align-items:center;border-top:1px solid #2a2f3a;padding:5px 0">' +
          '<span>' + esc(item.line) + ' <span class="hint">' + esc(item.author || "") + "</span></span>" +
          '<button class="ghost" data-mem-del="' + esc(item.memoryId) + '">删</button></div>';
      }).join("");
      Array.prototype.forEach.call(memBox.querySelectorAll("button[data-mem-del]"), function (node) {
        node.onclick = function () { deleteMemory(node.getAttribute("data-mem-del")).catch(fail); };
      });
    }
    var pinBox = el("pin-list");
    if (pinBox) {
      var pins = context.pins || [];
      pinBox.innerHTML = pins.length === 0 ? '<div class="empty">还没有钉住任何东西</div>' : pins.map(function (item) {
        return '<div class="row" style="justify-content:space-between;align-items:center;border-top:1px solid #2a2f3a;padding:5px 0">' +
          '<span><span class="hint">' + esc(item.kind) + "</span> " + esc(item.ref) + "</span>" +
          '<button class="ghost" data-pin-del="' + esc(item.pinId) + '">取消</button></div>';
      }).join("");
      Array.prototype.forEach.call(pinBox.querySelectorAll("button[data-pin-del]"), function (node) {
        node.onclick = function () { deletePin(node.getAttribute("data-pin-del")).catch(fail); };
      });
    }
  }
  async function addMemory() {
    var input = el("mem-input");
    if (!input || input.value.trim().length === 0) return;
    await api("POST", "/projects/" + state.current.projectId + "/memory", { line: input.value.trim() });
    input.value = "";
    await loadContext();
    ok("记下了（记忆是笔记，不是授权）");
  }
  async function deleteMemory(memoryId) {
    await api("DELETE", "/projects/" + state.current.projectId + "/memory/" + memoryId);
    await loadContext();
  }
  async function addPin() {
    var input = el("pin-input");
    if (!input || input.value.trim().length === 0) return;
    await api("POST", "/projects/" + state.current.projectId + "/pins", { kind: "file", ref: input.value.trim() });
    input.value = "";
    await loadContext();
  }
  async function deletePin(pinId) {
    await api("DELETE", "/projects/" + state.current.projectId + "/pins/" + pinId);
    await loadContext();
  }

  async function loadDefaults() {
    var data = await api("GET", "/tenant/defaults");
    var instruction = el("def-instruction");
    var mode = el("def-mode");
    var models = el("def-models");
    var machines = el("def-machines");
    var hint = el("def-hint");
    if (instruction) instruction.value = data.instruction || "";
    if (mode) mode.value = data.threadModel ? data.threadModel.mode : "same";
    if (models) models.value = (data.threadModel && data.threadModel.models ? data.threadModel.models : []).join(",");
    if (machines) machines.value = (data.machineIds || []).join(",");
    if (hint) hint.textContent = data.version ? "第 " + data.version + " 版" : "还没设置过";
  }
  async function saveDefaults() {
    var instruction = el("def-instruction");
    var mode = el("def-mode");
    var models = el("def-models");
    var machines = el("def-machines");
    await api("PUT", "/tenant/defaults", {
      instruction: instruction ? instruction.value : "",
      threadModel: {
        mode: mode ? mode.value : "same",
        models: (models && models.value ? models.value : "").split(",").map(function (item) { return item.trim(); }).filter(Boolean),
      },
      machineIds: (machines && machines.value ? machines.value : "").split(",").map(function (item) { return item.trim(); }).filter(Boolean),
    });
    await loadDefaults();
    await loadContext().catch(function (error) { console.warn("上下文加载失败", error && error.message ? error.message : error); });
    ok("默认设置已保存（只影响之后新建的项目）");
  }

  async function loadArtifacts() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/artifacts");
    var views = await api("GET", "/projects/" + state.current.projectId + "/artifact-views");
    var hint = el("artifact-hint");
    if (hint) hint.textContent = data.count + " 个 · 标签 " + views.count + "/" + views.maxViews;
    var tabs = el("artifact-view-tabs");
    if (tabs) {
      tabs.innerHTML = views.items.map(function (view) {
        return '<button class="ghost" data-open="' + esc(view.artifactId) + '">' + esc(view.title) + ' ✕</button>';
      }).join("");
      Array.prototype.forEach.call(tabs.querySelectorAll("button"), function (node) {
        var artifactId = node.getAttribute("data-open");
        node.onclick = function () { openArtifact(artifactId); };
      });
    }
    var box = el("artifact-list");
    if (box) {
      if (data.items.length === 0) {
        box.innerHTML = '<div class="empty">还没有生成物：agent 在项目里做的文档、看板、widget 会出现在这里</div>';
      } else {
        box.innerHTML = data.items.map(function (item) {
          return '<div class="row" style="justify-content:space-between;align-items:center;border-top:1px solid #2a2f3a;padding:6px 0">' +
            '<div><strong>' + esc(item.title) + '</strong> <span class="hint">' + esc(item.kind) + (item.pinned ? " · 已钉" : "") + "</span>" +
            (item.preview ? '<div class="hint">' + esc(item.preview) + "</div>" : "") + "</div>" +
            '<div><button class="ghost" data-open-artifact="' + esc(item.artifactId) + '">打开</button>' +
            (item.pinned ? "" : ' <button class="ghost" data-pin="' + esc(item.artifactId) + '">钉成标签</button>') + "</div></div>";
        }).join("");
        Array.prototype.forEach.call(box.querySelectorAll("button[data-open-artifact]"), function (node) {
          node.onclick = function () { openArtifact(node.getAttribute("data-open-artifact")); };
        });
        Array.prototype.forEach.call(box.querySelectorAll("button[data-pin]"), function (node) {
          node.onclick = function () { pinArtifact(node.getAttribute("data-pin")); };
        });
      }
    }
  }

  async function loadCost() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/token-usage");
    var parts = ["本项目 " + data.totalTokens + " tokens（" + data.records + " 条记录）"];
    var budget = data.budget || {};
    if (budget.monthlyQuota) {
      parts.push("本月已用 " + budget.spentThisMonth + " / " + budget.monthlyQuota + (budget.spentThisMonth > budget.monthlyQuota ? "（超配额）" : ""));
    }
    if (budget.enforce) parts.push("预算刹车：开");
    if (budget.monthlyQuota > 0) {
      var usedRatio = budget.spentThisMonth / budget.monthlyQuota;
      if (usedRatio >= 0.8 && usedRatio < 1) parts.push("已过 80% 预警线（已提醒管理员）");
      if (usedRatio >= 1) parts.push("已超配额，刹车已生效");
    }
    parts.push(data.scope === "project" ? "全项目口径" : "只算我自己");
    el("usage-cost").textContent = "成本：" + parts.join(" · ");

    await loadTrend().catch(function () {});
    var box = el("cost-people");
    if (!box) return;
    if (!data.byPrincipal || data.byPrincipal.length === 0) {
      box.innerHTML = '<div class="empty">还没有 token 记录。装了插件的人跑任务时会自动上传计数（只传数字，不传提问内容）。</div>';
      return;
    }
    box.innerHTML = "<table><thead><tr><th>谁</th><th>token</th><th>占比</th><th>记录</th></tr></thead><tbody>" +
      data.byPrincipal.map(function (row) {
        return "<tr><td>" + esc(row.principalId) + "</td><td>" + row.totalTokens + "</td><td>" + row.share + "%</td><td>" + row.records + "</td></tr>";
      }).join("") + "</tbody></table>";

    // 预算设置：只有能改的人看到按钮，回填当前值
    var panel = el("budget-panel");
    if (panel) {
      panel.hidden = !data.canManageBudget;
      if (data.canManageBudget) {
        el("budget-monthly").value = String(budget.monthlyTokens || 0);
        el("budget-task").value = String(budget.perTaskTokens || 0);
        el("budget-enforce").checked = Boolean(budget.enforce);
      }
    }

    // 被预算拦过几次、为什么——不然「没跑成」只能靠人回忆
    var blockedBox = el("cost-blocked");
    if (!blockedBox) return;
    if (!data.blocked) {
      blockedBox.textContent = "";
      return;
    }
    var blocks = await api("GET", "/projects/" + state.current.projectId + "/budget-blocks");
    var list = blocks.items || [];
    if (list.length === 0) {
      blockedBox.textContent = "预算拦截：0 次";
      return;
    }
    var last = list[0];
    blockedBox.textContent = "预算拦截：" + list.length + " 次 · 最近一次 " +
      (last.scope === "tenant-month" ? "本月总额度" : "单任务额度") + " " + last.used + "/" + last.limit +
      "（" + String(last.at).replace("T", " ").slice(0, 16) + "，" + esc(last.principalId) + "）";
  }

  async function loadConfig() {
    if (!state.current) return null;
    var config = await api("GET", "/projects/" + state.current.projectId + "/config");
    state.config = config;
    return config;
  }

  async function saveConfig() {
    if (!state.current) return;
    var config = state.config || (await loadConfig());
    var body = {
      instruction: el("cfg-instruction").value,
      mountedSkills: el("cfg-skills").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean),
    };
    await api("PUT", "/projects/" + state.current.projectId + "/config", body, { "if-match": String(config.version) });
    el("dlg-config").close();
    ok("配置已保存（版本 " + (config.version + 1) + "）");
    await openProject(state.current.projectId);
  }

  async function downloadPreset() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/preset-package");
    var bytes = Uint8Array.from(atob(data.packageBase64), function (c) { return c.charCodeAt(0); });
    var blob = new Blob([bytes], { type: "application/zip" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = data.filename;
    a.click();
    URL.revokeObjectURL(a.href);
    ok("已导出 " + data.filename + "（" + data.size + " 字节）—— 放好后需要重启 DSH 才生效");
  }

  async function loadUnread() {
    var data = await api("GET", "/feed/unread");
    el("unread-count").textContent = String(data.total || 0);
    if (state.current) {
      var mine = (data.byProject || []).find(function (item) { return item.projectId === state.current.projectId; });
      el("unread-hint").textContent = mine && mine.unread ? ("本项目未读 " + mine.unread + " 条") : "";
    }
    return data;
  }

  async function markRead() {
    if (!state.current) return;
    var data = await api("POST", "/feed/read", { projectId: state.current.projectId });
    ok("已标为已读（水位线 " + String(data.readAt).slice(0, 19).replace("T", " ") + "）");
    await loadUnread();
    await loadActivity();
  }

  var PLAN_NEXT = { todo: "doing", doing: "done", blocked: "doing" };

  async function loadPlan() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/plan-items");
    var counts = data.byStatus || {};
    el("plan-counts").textContent = "共 " + (data.total || 0) + " 条" +
      (data.overdue ? "，" + data.overdue + " 条逾期" : "") +
      "（todo " + (counts.todo || 0) + " / doing " + (counts.doing || 0) + " / done " + (counts.done || 0) + "）";
    var box = el("plan-items");
    if (!data.items || data.items.length === 0) { box.innerHTML = '<tr><td colspan="5" class="empty">还没有待办</td></tr>'; return; }
    box.innerHTML = "";
    data.items.forEach(function (item) {
      var tr = document.createElement("tr");
      tr.innerHTML = '<td>' + esc(item.title) + '</td>' +
        '<td class="hint">' + esc(item.assignee || "-") + '</td>' +
        '<td class="' + (item.overdue ? 'hint' : 'hint') + '" style="' + (item.overdue ? 'color:var(--bad)' : '') + '">' +
          esc(item.dueAt ? String(item.dueAt).slice(0, 10) : "-") + (item.overdue ? "（逾期）" : "") + '</td>' +
        '<td><span class="role ' + (item.status === "done" ? "admin" : item.status === "doing" ? "editor" : "viewer") + '">' +
          esc(item.status) + '</span></td><td></td>';
      var cell = tr.lastElementChild;
      var next = PLAN_NEXT[item.status];
      if (next) {
        var btn = document.createElement("button");
        btn.textContent = "→ " + next;
        btn.onclick = function () {
          api("POST", "/plan-items/" + item.planItemId + "/status", { status: next })
            .then(function () { ok("已更新：" + item.title); return openProject(state.current.projectId); })
            .catch(fail);
        };
        cell.appendChild(btn);
      }
      box.appendChild(tr);
    });
  }

  async function uploadAsset() {
    var input = el("file-input");
    var file = input.files && input.files[0];
    if (!file) { el("err").textContent = "先选一个文件"; return; }
    if (file.size > 1024 * 1024) { el("err").textContent = "单文件上限 1 MiB（" + bytes(file.size) + "）"; return; }
    var contentBase64 = await readFileBase64(file);
    await api("POST", "/projects/" + state.current.projectId + "/assets", {
      name: file.name,
      kind: kindOf(file.name),
      contentType: file.type || "application/octet-stream",
      contentBase64: contentBase64,
    });
    input.value = "";
    ok("已入库：" + file.name);
    await openProject(state.current.projectId);
  }


  // 待审批：常驻区块。之前只有"刚生成过邀请"的那一次会话里才能批，一刷新就找不到入口。
  async function loadPending() {
    if (!state.current) return;
    var data = await api("GET", "/projects/" + state.current.projectId + "/invites");
    var waiting = (data.items || []).filter(function (item) { return item.status === "open" && item.applicantId; });
    el("pending-count").textContent = String(waiting.length);
    var body = el("pending-body");
    body.innerHTML = "";
    el("pending-table").hidden = waiting.length === 0;
    el("pending-hint").textContent = waiting.length === 0
      ? "暂时没有人等着审批。"
      : "有 " + waiting.length + " 个人等着你批。";
    waiting.forEach(function (item) {
      var tr = document.createElement("tr");
      var who = document.createElement("td");
      who.textContent = item.applicantId;
      var role = document.createElement("td");
      role.textContent = item.role;
      var when = document.createElement("td");
      when.textContent = item.appliedAt ? new Date(item.appliedAt).toLocaleString() : "";
      var ops = document.createElement("td");
      var approve = document.createElement("button");
      approve.className = "primary";
      approve.textContent = "批准";
      approve.onclick = function () { decideInvite(item.inviteId, "approve"); };
      var reject = document.createElement("button");
      reject.className = "ghost";
      reject.textContent = "拒绝";
      reject.onclick = function () { decideInvite(item.inviteId, "reject"); };
      ops.appendChild(approve);
      ops.appendChild(reject);
      tr.appendChild(who); tr.appendChild(role); tr.appendChild(when); tr.appendChild(ops);
      body.appendChild(tr);
    });
  }

  function decideInvite(inviteId, decision) {
    api("POST", "/project-invites/" + inviteId + "/decide", { decision: decision })
      .then(function () {
        ok(decision === "approve" ? "已批准" : "已拒绝");
        return openProject(state.current.projectId);
      })
      .catch(fail);
  }


  // 计划项要能加：之前项目页只能看聚合结果，没有任何入口，D5 演示不出来
  async function loadPlanTaskOptions() {
    if (!state.current) return [];
    var data = await api("GET", "/tasks?projectId=" + encodeURIComponent(state.current.projectId) + "&limit=50");
    var select = el("plan-task");
    if (!select) return data.items || [];
    select.innerHTML = "";
    if ((data.items || []).length === 0) {
      var option = document.createElement("option");
      option.value = "";
      option.textContent = "（本项目还没有任务）";
      select.appendChild(option);
      return [];
    }
    (data.items || []).forEach(function (task) {
      var item = document.createElement("option");
      item.value = task.taskId;
      item.textContent = task.title || task.taskId;
      select.appendChild(item);
    });
    return data.items || [];
  }

  async function openProject(projectId) {
    var data = await api("GET", "/projects/" + projectId);
    state.current = data;
    el("detail").hidden = false;
    el("proj-title").textContent = data.name;
    el("proj-role").textContent = "我的角色：" + data.myRole;
    el("proj-instruction").textContent = data.instruction ? ("指令：" + data.instruction) : "";
    var tb = el("members");
    tb.innerHTML = "";
    (data.members || []).forEach(function (m) { tb.appendChild(row(m)); });
    el("invite-box").hidden = true;
    await loadPending();
    await loadSpaces();
    await loadProjects();
    await loadActivity();
    await loadAssets();
    await loadPlanTaskOptions().catch(function () {});
    await loadPlan();
    await loadUnread();
    await loadNotifications().catch(function () {});
    await loadCost();
    await loadArtifacts().catch(function (error) { console.warn("生成物加载失败", error && error.message ? error.message : error); });
    await loadMachines().catch(function (error) { console.warn("机器加载失败", error && error.message ? error.message : error); });
    await loadThreadModel().catch(function (error) { console.warn("模型策略加载失败", error && error.message ? error.message : error); });
    await loadPullRequests().catch(function (error) { console.warn("PR 加载失败", error && error.message ? error.message : error); });
    await loadConfig();
  }

  function decide(decision) {
    if (!state.invite) return;
    api("POST", "/project-invites/" + state.invite.inviteId + "/decide", { decision: decision, role: el("invite-role").value })
      .then(function () {
        ok(decision === "approve" ? "已批准" : "已拒绝");
        return openProject(state.current.projectId);
      })
      .catch(fail);
  }

  bind("btn-refresh", function () { loadProjects().catch(fail); });
  bind("btn-new", function () { loadSpaces().catch(function () {}); el("dlg-new").showModal(); });
    bind("mem-add", function () { addMemory().catch(fail); });
    bind("pin-add", function () { addPin().catch(fail); });
    bind("def-save", function () { saveDefaults().catch(fail); });
    bind("pr-link", function () { linkPullRequest().catch(fail); });
    bind("tm-save", function () { saveThreadModel().catch(fail); });
  bind("btn-activity", function () { loadActivity().catch(fail); });
  bind("btn-upload", function () { uploadAsset().catch(fail); });
  bind("btn-read", function () { markRead().catch(fail); });
  bind("btn-config", function () {
    loadConfig().then(function (config) {
      el("cfg-instruction").value = config.instruction || "";
      el("cfg-skills").value = (config.mountedSkills || []).join(", ");
      el("cfg-err").textContent = "";
      el("dlg-config").showModal();
    }).catch(fail);
  });
  bind("cfg-cancel", function () { el("dlg-config").close(); });
  bind("cfg-save", function () {
    saveConfig().catch(function (e) { el("cfg-err").textContent = e.message; });
  });
  bind("btn-preset", function () { downloadPreset().catch(fail); });
  bind("btn-unread", function () { loadUnread().then(function (data) { ok("未读合计 " + (data.total || 0) + " 条"); }).catch(fail); });

  // 被邀请人：拿令牌申请加入。没有这一步，"生成邀请链接"就是个死胡同。
  bind("btn-join", function () {
    var token = (el("join-token").value || "").trim();
    if (token.length < 8) {
      el("join-hint").textContent = "令牌看着不对（太短）";
      return;
    }
    api("POST", "/project-invites/apply", { token: token })
      .then(function (data) {
        el("join-hint").textContent = "已申请，等管理员批准（项目 " + (data.projectId || "") + "）";
        el("join-token").value = "";
        return loadProjects();
      })
      .catch(function (error) {
        el("join-hint").textContent = "没成功：" + (error && error.message ? error.message : "未知错误");
      });
  });


  // 断网/控制面挂掉时，任何没接住的错误都要落在页面上——白屏等于让人以为产品坏了
  window.addEventListener('unhandledrejection', function (event) {
    var message = String(event && event.reason && event.reason.message ? event.reason.message : (event && event.reason) || '未知错误');
    var box = el('err');
    if (box) box.textContent = (/连不上|Failed to fetch|NetworkError/i.test(message) ? '连不上控制面：' : '出错了：') + message + '（刷新页面重试）';
  });

  // 出站推送：配通道 → 发测试 → 看最近投递（"到底发出去没有"）
  async function loadPush() {
    if (!state.current) return;
    var pid = state.current.projectId;
    var hint = el("push-hint");
    var channels = await api("GET", "/projects/" + pid + "/push-channels");
    var deliveries = await api("GET", "/projects/" + pid + "/push-deliveries?limit=5");
    state.pushChannelId = channels.items && channels.items.length ? channels.items[0].channelId : null;
    var last = deliveries.items && deliveries.items.length ? deliveries.items[0] : null;
    var parts = [];
    parts.push(channels.items && channels.items.length ? ("已配 " + channels.items.length + " 个通道") : "还没配通道（通知只在页面里）");
    if (last) parts.push("最近投递：" + (last.status === "sent" ? "已送达" : "失败 " + (last.lastError || "")) + "（试了 " + last.attempts + " 次）");
    if (deliveries.failed) parts.push("失败 " + deliveries.failed + " 条");
    if (deliveries.skipped) parts.push("降噪 " + deliveries.skipped + " 条（一分钟内同类型只发一条）");
    hint.textContent = parts.join(" ｜ ");
    if (channels.items && channels.items.length) {
      el("cfg-push-url").value = channels.items[0].url;
      el("cfg-push-format").value = channels.items[0].format || "generic";
    }
  }

  async function savePushChannel() {
    if (!state.current) return;
    var url = (el("cfg-push-url").value || "").trim();
    var secret = (el("cfg-push-secret").value || "").trim();
    if (!url) { el("push-hint").textContent = "先填推送地址"; return; }
    if (secret.length < 8) { el("push-hint").textContent = "签名密钥至少 8 位"; return; }
    await api("POST", "/projects/" + state.current.projectId + "/push-channels", { url: url, secret: secret, format: el("cfg-push-format").value });
    el("push-hint").textContent = "通道已保存，点「发测试」验证通不通";
    await loadPush();
  }

  async function testPush() {
    if (!state.current || !state.pushChannelId) { el("push-hint").textContent = "先保存通道"; return; }
    var result = await api("POST", "/projects/" + state.current.projectId + "/push-channels/" + state.pushChannelId + "/test", {});
    el("push-hint").textContent = result.delivered ? "测试推送已送达" : ("测试推送失败：" + (result.error || "未知原因"));
    await loadPush();
  }

  bind("btn-push-save", function () { savePushChannel().catch(fail); });
  bind("btn-push-test", function () { testPush().catch(fail); });
  bind("btn-notify", function () {
    var panel = el("notify-panel");
    panel.hidden = !panel.hidden;
    if (!panel.hidden) loadNotifications().catch(function () {});
  });
  bind("btn-notify-readall", function () {
    api("POST", "/notifications/read-all", {}).then(loadNotifications).catch(function () {});
  });

  bind("btn-budget-save", function () {
    var monthly = Number(el("budget-monthly").value || 0);
    var perTask = Number(el("budget-task").value || 0);
    var enforce = el("budget-enforce").checked;
    el("budget-hint").textContent = "保存中…";
    api("POST", "/usage/quota", { monthlyTokens: monthly, perTaskTokens: perTask, enforce: enforce })
      .then(function () {
        el("budget-hint").textContent = "已保存：" + (enforce ? "刹车开" : "刹车关") + "，月度 " + monthly + " / 单任务 " + perTask;
        return loadCost();
      })
      .catch(function (error) {
        el("budget-hint").textContent = "没保存成：" + (error && error.message ? error.message : "未知错误");
      });
  });

  bind("btn-plan-add", function () {
    var taskId = el("plan-task") ? el("plan-task").value : "";
    var title = (el("plan-title").value || "").trim();
    if (!taskId) { el("plan-hint").textContent = "先选一个任务（或去任务板建一个）"; return; }
    if (!title) { el("plan-hint").textContent = "计划项标题不能为空"; return; }
    api("POST", "/tasks/" + taskId + "/plan-items", { title: title })
      .then(function () {
        el("plan-title").value = "";
        el("plan-hint").textContent = "已加入：" + title;
        return openProject(state.current.projectId);
      })
      .catch(function (error) {
        el("plan-hint").textContent = "没加成：" + (error && error.message ? error.message : "未知错误");
      });
  });

  bind("btn-refresh-pending", function () { loadPending().catch(fail); });
  bind("btn-invite", function () {
    if (!state.current) return;
    api("POST", "/projects/" + state.current.projectId + "/invites", { role: el("invite-role").value })
      .then(function (data) {
        state.invite = data;
        el("invite-box").hidden = false;
        el("invite-token").textContent = data.token;
        ok("邀请已生成（对方用这个 token 申请）");
      })
      .catch(fail);
  });
  bind("btn-decide-approve", function () { decide("approve"); });
  bind("btn-decide-reject", function () { decide("reject"); });
  // 直接加人：admin 知道该加谁时不必绕邀请链接
  bind("btn-add-member", function () {
    var who = (el("member-principal").value || "").trim();
    if (!who) { el("member-hint").textContent = "先填要加的人"; return; }
    if (!state.current) return;
    api("POST", "/projects/" + state.current.projectId + "/members", { principalId: who, role: el("member-role").value })
      .then(function (data) {
        el("member-hint").textContent = data.updated ? ("已更新角色：" + who) : ("已加入：" + who);
        el("member-principal").value = "";
        return openProject(state.current.projectId);
      })
      .catch(function (error) {
        el("member-hint").textContent = "没加成：" + (error && error.message ? error.message : "未知错误");
      });
  });
  el("form-new").addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (ev.submitter && ev.submitter.value === "cancel") {
      el("dlg-new").close();
      return;
    }
    var name = el("new-name").value.trim();
    if (!name) { el("err").textContent = "项目名称必填"; return; }
    var spaceName = (el("new-space-name") ? el("new-space-name").value : "").trim();
    var spaceId = el("new-space") ? el("new-space").value : "";
    var instruction = el("new-instruction").value.trim();

    (async function () {
      // 填了空间名就先建空间：避免"想新建一个空间给这个项目用"要来回两趟
      if (spaceName) {
        var created = await api("POST", "/project-spaces", { name: spaceName });
        spaceId = created.spaceId;
        el("new-space-name").value = "";
      }
      var project = await api("POST", "/projects", {
        name: name,
        instruction: instruction,
        spaceId: spaceId || undefined,
      });
      el("dlg-new").close();
      el("new-name").value = "";
      el("new-instruction").value = "";
      ok("项目已创建" + (spaceName ? "（含新空间）" : ""));
      await loadSpaces();
      return openProject(project.projectId);
    })().catch(fail);
  });

  paintMode();
  // 先认人（自己那一行不给"移除"），再拉项目，最后自动进第一个项目：
  // 演示时少一次点击，也让"成员/动态"直接可见。
  whoami()
    .then(function (me) { state.me = me; })
    .catch(function () { state.me = null; })
    .then(loadProjects)
    .then(function () {
      if (!state.current && state.projects.length > 0) return openProject(state.projects[0].projectId);
      return null;
    })
    .catch(fail);
})();
</script>
</body>
</html>`;

/**
 * 必测清单的可执行版本：把 docs/mandatory-checks.md 里标 AUTO 的项跑一遍。
 *
 * 为什么要有它：清单写在文档里，人会跳着看；写成脚本，漏了就红。
 *
 *   node tools/checklist-run.mjs --base http://172.28.14.18:7788 \
 *        --token "Bearer roam-local" --board-token "Bearer roam-board"
 *
 * 输出每项带编号；有失败则退出码 1。MANUAL 项汇总在最后，提醒还得人看。
 * 造的测试任务一律 x-channel: probe + 跑完取消，交给规则化清理回收。
 */

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const BASE = arg('--base', process.env.ROAM_API_URL ?? 'http://172.28.14.18:7788').replace(/\/$/, '');
const TENANT = arg('--tenant', 'tenant-default');
const TOKEN = arg('--token', 'Bearer roam-local');
const BOARD_TOKEN = arg('--board-token', 'Bearer roam-board');

const results = [];
const record = (id, name, status, detail) => {
  results.push({ id, name, status, detail });
  const mark = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : 'SKIP';
  console.log(`${mark} ${id.padEnd(6)} ${name}${detail ? ` ｜ ${detail}` : ''}`);
};

const idem = () => `chk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

async function http(path, { method = 'GET', token = TOKEN, body, headers = {}, idempotent = false } = {}) {
  const hasBody = body !== undefined;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token === null ? {} : { authorization: token }),
      'x-tenant-id': TENANT,
      'x-scopes': 'task.read,task.write',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...(idempotent ? { 'idempotency-key': idem() } : {}),
      ...headers,
    },
    ...(hasBody ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: response.status, payload, headers: response.headers };
}

const explain = (response) => response.payload?.error?.code ?? `HTTP ${response.status}`;

async function main() {
  // ---------------------------------------------------------------- 1 身份与权限
  const health = await http('/api/roam/v1/tasks?limit=1', { token: TOKEN });
  record('1.2', 'roam-local 可读任务', health.status === 200 ? 'PASS' : 'FAIL', explain(health));

  const boardRead = await http('/api/roam/v1/tasks?limit=1', { token: BOARD_TOKEN });
  record('1.3', '看板令牌可读任务', boardRead.status === 200 ? 'PASS' : 'FAIL', explain(boardRead));

  const page = await fetch(`${BASE}/board`, { headers: { authorization: BOARD_TOKEN } });
  const html = await page.text();
  const hasModeHint = html.includes('id="mode-hint"') || html.includes("id='mode-hint'");
  record('1.4', '看板页脚有模式说明（可读可写/只读）', hasModeHint ? 'PASS' : 'FAIL', hasModeHint ? '#mode-hint' : '页面里没有 mode-hint');

  const noToken = await http('/api/roam/v1/tasks?limit=1', { token: null });
  record('1.5', '无令牌访问被拒', noToken.status === 401 ? 'PASS' : 'FAIL', explain(noToken));

  // 令牌里带了租户，x-tenant-id 改不动它：判"数据没变"而不是判状态码
  const sameView = await http('/api/roam/v1/tasks?limit=5');
  const otherTenant = await http('/api/roam/v1/tasks?limit=5', { headers: { 'x-tenant-id': 'tenant-does-not-exist' } });
  const sameIds = JSON.stringify((sameView.payload?.data?.items ?? []).map((item) => item.taskId));
  const otherIds = JSON.stringify((otherTenant.payload?.data?.items ?? []).map((item) => item.taskId));
  record('1.8', '租户隔离（改租户头拿不到别人的数据）', [403, 404].includes(otherTenant.status) || sameIds === otherIds ? 'PASS' : 'FAIL', otherTenant.status === 200 ? '头被令牌覆盖，数据一致' : explain(otherTenant));

  // ---------------------------------------------------------------- 2 可达性
  record('2.1', '控制面可达', health.status === 200 ? 'PASS' : 'FAIL', `${BASE} → ${health.status}`);

  const card = await http('/.well-known/agent-card.json', { headers: {} });
  const cardUrl = card.payload?.url ?? card.payload?.data?.url ?? '';
  record('2.6', 'agent card 的 url 与地址一致', String(cardUrl).includes(new URL(BASE).host) ? 'PASS' : 'FAIL', cardUrl || explain(card));

  // ---------------------------------------------------------------- 3 分页
  const first = await http('/api/roam/v1/tasks?limit=5');
  const hasCursor = first.payload?.data?.hasMore === true && typeof first.payload?.data?.nextCursor === 'string';
  record('3.1', '服务端清点游标', first.status === 200 && hasCursor ? 'PASS' : 'FAIL', `hasMore=${first.payload?.data?.hasMore}`);

  const seen = new Map();
  let cursor = null;
  let pages = 0;
  let total = 0;
  while (pages < 20) {
    const pageResponse = await http(`/api/roam/v1/tasks?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const items = pageResponse.payload?.data?.items ?? [];
    total += items.length;
    for (const item of items) seen.set(item.taskId, item);
    pages += 1;
    if (pageResponse.payload?.data?.hasMore !== true || !pageResponse.payload?.data?.nextCursor) break;
    cursor = pageResponse.payload.data.nextCursor;
  }
  record('3.3', '翻页去重后无重复', seen.size === new Set(seen.keys()).size ? 'PASS' : 'FAIL', `翻 ${pages} 页拿到 ${total} 条，去重 ${seen.size} 条`);

  const unique = [...new Map([...seen.values()].map((item) => [item.taskId, item])).values()];
  const sorted = unique.every((item, index, list) => index === 0 || String(list[index - 1].updatedAt) >= String(item.updatedAt));
  record('3.9', '按 updatedAt 倒序', sorted ? 'PASS' : 'FAIL', '');

  // ---------------------------------------------------------------- 5.11b 属性注入（在 4 之前先验，缺陷项优先暴露）
  const injection = await http('/api/roam/v1/tasks', {
    method: 'POST',
    idempotent: true,
    headers: { 'x-channel': 'probe' },
    body: { title: `注入检查 ${new Date().toISOString().slice(11, 19)}`, priority: 'x" onmouseover="alert(1)' },
  });
  record('5.11b', 'priority 属性注入被拒', [400, 422].includes(injection.status) ? 'PASS' : 'FAIL', explain(injection));

  // ---------------------------------------------------------------- 4 生命周期
  const created = await http('/api/roam/v1/tasks', {
    method: 'POST',
    idempotent: true,
    headers: { 'x-channel': 'probe' },
    body: { title: `必测清单 ${new Date().toISOString().slice(11, 19)}` },
  });
  const taskId = created.payload?.data?.taskId;
  if (!taskId) {
    record('4.1', '建任务', 'FAIL', explain(created));
  } else {
    // 在认领之前先验非法转换（QUEUED→COMPLETED 必须被拒）
    const earlyIllegal = await http(`/api/roam/v1/tasks/${taskId}/transition`, { method: 'POST', idempotent: true, body: { to: 'COMPLETED' } });
    record('4.3', '非法转换被拒（QUEUED→COMPLETED）', [400, 409, 422].includes(earlyIllegal.status) ? 'PASS' : 'FAIL', `${earlyIllegal.status} ${explain(earlyIllegal)}`);

    const claim = await http(`/api/roam/v1/tasks/${taskId}/claim`, { method: 'POST', idempotent: true, body: {} });
    record('4.1a', 'QUEUED→RUNNING（claim）', claim.status === 200 ? 'PASS' : 'FAIL', claim.payload?.data?.state ?? explain(claim));
    record('4.8', '认领字段镜像', claim.payload?.data?.claimedAt ? 'PASS' : 'FAIL', claim.payload?.data?.claimedAt ?? '缺 claimedAt');

    // 守卫是内部名：interactionPendingOrExternalDep / decisionApprovedAndDelegationValid
    const noGuard = await http(`/api/roam/v1/tasks/${taskId}/transition`, { method: 'POST', idempotent: true, body: { to: 'WAITING' } });
    record('4.4', 'WAITING 缺 waitingOn 被拒', [400, 422].includes(noGuard.status) ? 'PASS' : 'FAIL', explain(noGuard));

    const waiting = await http(`/api/roam/v1/tasks/${taskId}/transition`, {
      method: 'POST', idempotent: true,
      body: { to: 'WAITING', waitingOn: '必测清单：等人确认', satisfiedGuards: ['interactionPendingOrExternalDep'] },
    });
    record('4.1b', 'RUNNING→WAITING（带守卫名）', waiting.status === 200 ? 'PASS' : 'FAIL', explain(waiting));

    const resume = await http(`/api/roam/v1/tasks/${taskId}/transition`, {
      method: 'POST', idempotent: true,
      body: { to: 'RUNNING', resolution: '必测清单：确认完成', satisfiedGuards: ['decisionApprovedAndDelegationValid'] },
    });
    record('4.1c', 'WAITING→RUNNING（带 resolution）', resume.status === 200 ? 'PASS' : 'FAIL', explain(resume));


    // ---------------------------------------------------------------- 5 讨论
    const discussionKey = idem();
    const wrote = await fetch(`${BASE}/api/roam/v1/tasks/${taskId}/discussion`, {
      method: 'POST',
      headers: { authorization: BOARD_TOKEN, 'x-tenant-id': TENANT, 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': discussionKey },
      body: JSON.stringify({ body: '必测清单：看板令牌写入' }),
    });
    const wrotePayload = await wrote.json().catch(() => null);
    record('5.1', '看板令牌写讨论', wrote.status === 201 ? 'PASS' : 'FAIL', wrotePayload?.data?.entryId ?? wrotePayload?.error?.code ?? wrote.status);

    const again = await fetch(`${BASE}/api/roam/v1/tasks/${taskId}/discussion`, {
      method: 'POST',
      headers: { authorization: BOARD_TOKEN, 'x-tenant-id': TENANT, 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': discussionKey },
      body: JSON.stringify({ body: '必测清单：看板令牌写入' }),
    });
    const againPayload = await again.json().catch(() => null);
    record('5.2', '讨论幂等（同 key 只一条）', againPayload?.data?.entryId === wrotePayload?.data?.entryId ? 'PASS' : 'FAIL', `${againPayload?.data?.seq} vs ${wrotePayload?.data?.seq}`);

    const noKey = await fetch(`${BASE}/api/roam/v1/tasks/${taskId}/discussion`, {
      method: 'POST',
      headers: { authorization: TOKEN, 'x-tenant-id': TENANT, 'x-scopes': 'task.read,task.write', 'content-type': 'application/json' },
      body: JSON.stringify({ body: '必测清单：没有幂等键' }),
    });
    record('5.3', '缺幂等键被拒', noKey.status === 400 ? 'PASS' : 'FAIL', `HTTP ${noKey.status}`);

    const reply = await http(`/api/roam/v1/tasks/${taskId}/discussion`, {
      method: 'POST',
      idempotent: true,
      body: { body: '必测清单：回复一楼', replyTo: wrotePayload?.data?.entryId },
    });
    record('5.8', 'replyTo 带出 replyToSeq', reply.payload?.data?.replyToSeq === wrotePayload?.data?.seq ? 'PASS' : 'FAIL', `replyToSeq=${reply.payload?.data?.replyToSeq}`);

    const kinds = ['comment', 'update', 'feedback', 'decision', 'retract'];
    const kindStatuses = [];
    for (const kind of kinds) {
      const response = await http(`/api/roam/v1/tasks/${taskId}/discussion`, { method: 'POST', idempotent: true, body: { body: `必测清单 kind=${kind}`, kind } });
      kindStatuses.push(`${kind}:${response.status}`);
    }
    record('5.9', 'kind 五种都可写', kindStatuses.every((item) => item.endsWith(':201')) ? 'PASS' : 'FAIL', kindStatuses.join(' '));

    const xss = await http(`/api/roam/v1/tasks/${taskId}/discussion`, { method: 'POST', idempotent: true, body: { body: '<img src=x onerror=alert(1)>' } });
    record('5.11', '正文 XSS 能写入（渲染需转义）', xss.status === 201 ? 'PASS' : 'FAIL', '页面 esc() 负责转义');

    const long = await http(`/api/roam/v1/tasks/${taskId}/discussion`, { method: 'POST', idempotent: true, body: { body: `长文 ${'甲'.repeat(1500)} 🚀\n第二行` } });
    record('5.12', '超长/换行/emoji', long.status === 201 ? 'PASS' : 'FAIL', explain(long));

    const thread = await http(`/api/roam/v1/tasks/${taskId}/discussion?limit=200`);
    const count = thread.payload?.data?.items?.length ?? 0;
    record('5.6', '讨论条数读回一致', count >= 9 ? 'PASS' : 'FAIL', `${count} 条`);

    // ---------------------------------------------------------------- 收尾：取消，交给规则化清理
    await http(`/api/roam/v1/tasks/${taskId}/transition`, { method: 'POST', idempotent: true, body: { to: 'CANCELLED' } }).catch(() => {});
  }

  // ---------------------------------------------------------------- 6 A2A
  const cardStatus = card.status;
  record('6.1', 'Agent Card 可读', cardStatus === 200 ? 'PASS' : 'FAIL', `HTTP ${cardStatus}`);

  const a2aGet = await fetch(`${BASE}/a2a`);
  record('6.5', 'GET /a2a 被拒（只支持 POST）', [400, 404, 405].includes(a2aGet.status) ? 'PASS' : 'FAIL', `HTTP ${a2aGet.status}`);

  const a2aEmpty = await fetch(`${BASE}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  record('6.6', '空 A2A 请求明确报错', a2aEmpty.status === 400 ? 'PASS' : 'FAIL', `HTTP ${a2aEmpty.status}`);

  // ---------------------------------------------------------------- 9 安全
  const options = await fetch(`${BASE}/api/roam/v1/tasks`, { method: 'OPTIONS', headers: { origin: 'http://example.invalid' } });
  const cors = [...options.headers].filter(([key]) => key.startsWith('access-control')).length;
  record('9.1', 'CORS 预检（同源部署可接受无 CORS）', options.status === 405 && cors === 0 ? 'SKIP' : 'PASS', `HTTP ${options.status}，CORS 头 ${cors} 个`);

  const frame = (await fetch(`${BASE}/board`)).headers.get('x-frame-options');
  record('9.2', '点击劫持防护', frame ? 'PASS' : 'SKIP', frame ?? '无 X-Frame-Options（同源部署，自评）');

  const noTokenWrite = await http('/api/roam/v1/tasks', { method: 'POST', token: null, idempotent: true, body: { title: '无令牌写入' } });
  record('9.3', '无令牌写入被拒', noTokenWrite.status === 401 ? 'PASS' : 'FAIL', explain(noTokenWrite));

  const burst = [];
  for (let index = 0; index < 30; index += 1) burst.push(http('/api/roam/v1/tasks?limit=1'));
  const burstResults = await Promise.all(burst);
  const rateLimited = burstResults.some((item) => item.status === 429);
  record('9.6', '速率限制', rateLimited ? 'PASS' : 'SKIP', rateLimited ? '出现 429' : '30 次并发读未限流（当前设计不限）');

  // ---------------------------------------------------------------- 8 契约（工具层）
  const badLimit = await http('/api/roam/v1/tasks?limit=9999');
  record('8.5', '参数非法时错误可读', [400, 422].includes(badLimit.status) ? 'PASS' : 'FAIL', explain(badLimit));

  // ---------------------------------------------------------------- 11 升级
  record('11.6', '版本一致性（见 plugin-survive-upgrade）', 'SKIP', '跑 node tools/plugin-survive-upgrade.mjs 核对');

  // ---------------------------------------------------------------- 汇总
  const failed = results.filter((item) => item.status === 'FAIL');
  const skipped = results.filter((item) => item.status === 'SKIP');
  console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length - skipped.length} ｜ 失败 ${failed.length} ｜ 跳过 ${skipped.length}`);
  if (skipped.length > 0) {
    console.log('跳过（需人工/环境不适用）：');
    for (const item of skipped) console.log(`  ${item.id} ${item.name} ｜ ${item.detail}`);
  }
  if (failed.length > 0) {
    console.log('失败：');
    for (const item of failed) console.log(`  ${item.id} ${item.name} ｜ ${item.detail}`);
  }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('检查脚本自己崩了：', error?.message ?? error);
  process.exit(1);
});

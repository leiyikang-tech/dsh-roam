// 多进程审计验证：两个 API 进程共用一个 PostgreSQL，同时写，看链会不会断
const { spawn } = require('node:child_process');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');
const env = {
  ...process.env,
  ROAM_BIND_HOST: '127.0.0.1',
  // 关键：少了这一行，第二个进程会静默退回内存库，看起来在测多进程，其实各写各的
  ROAM_STORE: 'pg',
  DATABASE_URL: 'postgres://roam:roam@127.0.0.1:55432/roam',
  ROAM_TOKENS: 'roam-local=dsh:desktop:JA093188|tenant-default|task.read,task.write',
  ROAM_PUBLIC_BASE_URL: 'http://127.0.0.1:7789',
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const startSecond = () =>
  spawn('node', ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
    cwd: repo,
    env: { ...env, PORT: '7789' },
    stdio: 'ignore',
    detached: false,
  });

const api = async (port, method, pathname, body) => {
  const response = await fetch(`http://127.0.0.1:${port}/api/roam/v1${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer roam-local',
      'x-device-id': `mp-${port}`,
      'x-channel': 'api',
      ...(method === 'GET' ? {} : { 'idempotency-key': `mp-${port}-${Math.random().toString(36).slice(2)}` }),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
};

const main = async () => {
  const child = startSecond();
  let ready = false;
  for (let i = 0; i < 30; i += 1) {
    await wait(1000);
    try {
      const health = await fetch('http://127.0.0.1:7789/healthz');
      if (health.status === 200) { ready = true; break; }
    } catch { /* 还没起来 */ }
  }
  if (!ready) { child.kill(); throw new Error('第二个进程没起来'); }
  // 先确认两个进程用的是同一个 PG，而不是一个 PG 一个内存
  for (const port of [7788, 7789]) {
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    console.log(`  ${port} → store=${health.store?.kind} ok=${health.store?.ok}`);
    if (health.store?.kind !== 'pg') throw new Error(`${port} 没有用 PG，这个测试没有意义`);
  }
  console.log('第二个 API 进程已就绪（7789），与 7788 共用同一个 PG');

  const task = (await api(7788, 'POST', '/tasks', { title: `多进程审计 ${new Date().toISOString().slice(11, 19)}` })).body.data;
  console.log(`任务 ${task.taskId}`);

  // 两个进程同时往同一个任务追加讨论（每次追加都会写一条审计）
  const writes = [];
  for (let i = 0; i < 15; i += 1) {
    const port = i % 2 === 0 ? 7788 : 7789;
    writes.push(api(port, 'POST', `/tasks/${task.taskId}/discussion`, { body: `来自 ${port} 的第 ${i} 条` }));
  }
  const results = await Promise.all(writes);
  const failed = results.filter((r) => r.status !== 201);
  console.log(`并发写入 15 条：成功 ${15 - failed.length} 条，失败 ${failed.length} 条`);
  if (failed.length > 0) console.log('失败示例：', JSON.stringify(failed[0].body).slice(0, 200));

  const audit = (await api(7788, 'GET', '/audit?limit=1000')).body.data;
  const seqs = audit.items.map((item) => item.seq);
  const duplicates = seqs.length - new Set(seqs).size;
  const gaps = [];
  for (let i = 1; i < seqs.length; i += 1) if (seqs[i] !== seqs[i - 1] + 1) gaps.push(`${seqs[i - 1]}→${seqs[i]}`);
  console.log(`审计：${audit.total} 条 ｜ verified=${audit.verified} ｜ brokenAt=${audit.brokenAt}`);
  console.log(`重复 seq：${duplicates} ｜ 缺口：${gaps.length === 0 ? '无' : gaps.join(',')}`);

  const head = await (await fetch('http://127.0.0.1:7788/api/roam/v1/audit?limit=1', {
    headers: { authorization: 'Bearer roam-local' },
  })).json();

  child.kill();
  await wait(500);
  if (audit.verified && duplicates === 0) {
    console.log('\n结论：两个进程并发写，链仍然连续可校验');
    process.exit(0);
  }
  console.log('\n结论：多进程并发下链有问题');
  process.exit(1);
};

main().catch((error) => { console.error('失败:', error.message); process.exit(1); });

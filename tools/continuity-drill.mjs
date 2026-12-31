#!/usr/bin/env node
/**
 * 任务接续演练：真起一个服务，模拟"设备 A 干一半 → 设备 B 接着干"，
 * 把 15 项判断逐条打印 OK/FAIL —— 这是 docs/mandatory-checks.md 第十三节的自动化部分。
 *
 *   node tools/continuity-drill.mjs
 *
 * 全程约 40 秒（要等一次租约过期，不能省：租约没过期就不该允许换设备）。
 */
import { spawn } from "node:child_process";

const PORT = 7799;
const BASE = `http://127.0.0.1:${PORT}/api/roam/v1`;
const env = { ...process.env, ROAM_TOKENS: "tok-demo=alice|tenant-cont|task.read,task.write", PORT: String(PORT), ROAM_STORE: "memory" };
const server = spawn(process.execPath, ["--experimental-strip-types", "apps/roam-api/src/index.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stdout.on("data", () => {});
server.stderr.on("data", (chunk) => process.stderr.write(chunk));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, path, body, device) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: "Bearer tok-demo",
      "x-tenant-id": "tenant-cont",
      "x-scopes": "task.read,task.write",
      "x-device-id": device,
      "idempotency-key": `demo-${Math.random().toString(36).slice(2, 12)}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 就留 null */ }
  return { status: res.status, json, text };
};

const ok = (label, condition, detail = "") => {
  console.log(`  ${condition ? "OK  " : "FAIL"} ${label}${detail ? " ｜ " + detail : ""}`);
  if (!condition) process.exitCode = 1;
};

try {
  // 等服务起来
  for (let i = 0; i < 60; i += 1) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/healthz`); if (r.ok) break; } catch { /* 继续等 */ }
    await sleep(250);
  }

  const created = await call("POST", "/tasks", { title: "接续演练任务" }, "device-A");
  ok("建任务", created.status === 201, `HTTP ${created.status}`);
  const taskId = created.json.data.taskId;

  const claimA = await call("POST", `/tasks/${taskId}/claim`, { leaseSeconds: 30 }, "device-A");
  const epochA = claimA.json.data.leaseEpoch;
  ok("设备 A 认领", claimA.status === 200 && epochA === 1, `epoch=${epochA}`);

  const ev1 = await call("POST", `/tasks/${taskId}/events`, {
    events: [
      { eventId: "a-1", type: "tool.call", payload: { cmd: "npm test" } },
      { eventId: "a-2", type: "tool.result", payload: { exit: 0 } },
    ],
    epoch: epochA,
  }, "device-A");
  ok("设备 A 写两条事件", ev1.status === 200 && ev1.json.data.appended === 2, `seq=${ev1.json.data.lastSeq}`);

  const replay = await call("POST", `/tasks/${taskId}/events`, {
    events: [{ eventId: "a-1", type: "tool.call", payload: { cmd: "npm test" } }],
    epoch: epochA,
  }, "device-A");
  ok("重放不重复写", replay.json.data.appended === 0 && replay.json.data.duplicates.includes("a-1"));

  const content = Buffer.from("# 中间结论\n第二步跑通\n", "utf8");
  const sha = (await import("node:crypto")).createHash("sha256").update(content).digest("hex");
  const art = await call("POST", `/tasks/${taskId}/artifacts`, {
    name: "mid.md", kind: "output", contentType: "text/markdown", sha256: sha, contentBase64: content.toString("base64"), epoch: epochA,
  }, "device-A");
  ok("设备 A 上传产物", art.status === 200, `size=${art.json.data.size}`);

  const badArt = await call("POST", `/tasks/${taskId}/artifacts`, {
    name: "bad.md", sha256: "0".repeat(64), contentBase64: content.toString("base64"), epoch: epochA,
  }, "device-A");
  ok("sha256 不符被拒", badArt.status === 400, `HTTP ${badArt.status}`);

  const cp = await call("POST", `/tasks/${taskId}/checkpoint`, { seq: 2, note: "换机器继续", artifactIds: [art.json.data.artifactId], epoch: epochA }, "device-A");
  ok("设备 A 写断点", cp.status === 200 && cp.json.data.resumePoint.seq === 2);

  // 设备 B：同一个人，另一台机器（不需要 takeover，但需要等租约过期）
  console.log("  … 等租约过期（30s）");
  await sleep(31_000);
  const claimB = await call("POST", `/tasks/${taskId}/claim`, { leaseSeconds: 600 }, "device-B");
  const epochB = claimB.json.data?.leaseEpoch;
  ok("设备 B 认领（同人换设备）", claimB.status === 200 && epochB > epochA, `epoch ${epochA} → ${epochB}`);

  const stale = await call("POST", `/tasks/${taskId}/events`, { events: [{ eventId: "a-3", type: "tool.call" }], epoch: epochA }, "device-A");
  ok("设备 A 用旧 epoch 写入被拒", stale.status === 409, `HTTP ${stale.status}`);

  const state = await call("GET", `/tasks/${taskId}`, null, "device-B");
  ok("设备 B 读到断点", state.json.data.resumePoint.seq === 2);

  const catchUp = await call("GET", `/tasks/${taskId}/events?after=2`, null, "device-B");
  ok("断点后无遗漏且链自洽", catchUp.json.data.items.length === 0 && catchUp.json.data.integrity.ok === true);

  const manifests = await call("GET", `/tasks/${taskId}/artifacts`, null, "device-B");
  const mine = manifests.json.data.items.find((item) => item.artifactId === art.json.data.artifactId);
  ok("产物清单可读且不带内容", Boolean(mine) && mine.contentBase64 === undefined, `sha=${String(mine?.sha256).slice(0, 12)}…`);

  const download = await call("GET", `/tasks/${taskId}/artifacts/${art.json.data.artifactId}`, null, "device-B");
  const back = Buffer.from(download.json.data.contentBase64, "base64");
  const backSha = (await import("node:crypto")).createHash("sha256").update(back).digest("hex");
  ok("下载内容指纹一致", backSha === sha);

  const resume = await call("POST", `/tasks/${taskId}/events`, { events: [{ eventId: "b-1", type: "tool.call", payload: { by: "device-B" } }], epoch: epochB }, "device-B");
  ok("设备 B 从 seq 3 续写", resume.status === 200 && resume.json.data.items[0].seq === 3, `seq=${resume.json.data.items[0]?.seq}`);

  const final = await call("GET", `/tasks/${taskId}/events`, null, "device-B");
  ok("全过程一条链、可校验", final.json.data.total === 3 && final.json.data.integrity.ok === true, `total=${final.json.data.total}`);

  console.log(`\n  演练任务：${taskId}`);
} finally {
  server.kill();
}

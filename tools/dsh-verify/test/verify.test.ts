import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, toMarkdown, validateSeams } from '../src/check.ts';
import type { Evidence, Seam, SeamFile } from '../src/check.ts';

const here = dirname(fileURLToPath(import.meta.url));
const seamsPath = join(here, '../src/seams.json');
const realFile = JSON.parse(readFileSync(seamsPath, 'utf8')) as SeamFile;

const asarEvidence: Evidence = {
  sourceKind: 'asar',
  repoUrl: 'file:///D:/Users/Ja093188/AppData/Local/DSH%20Desktop/resources/app.asar',
  branch: 'install/1.2.41',
  asarSha256: '51841695b0028379eeb07f034c583596102067ca80dd2f17cf8e6be373d777d3',
  filePath: 'packages/core/session/src/index.ts',
  symbol: 'ctx.sessions.create',
  testFile: 'docs/g2/01-session-store.md',
  runCommand: 'node tools/g2-scan.mjs "ctx.sessions"',
  result: '通过：seam 存在',
  capturedAt: '2026-12-27T19:12:46Z',
  reviewer: 'DSH Roam 主线',
  status: 'VERIFIED',
  verdict: 'PARTIAL',
};

const gitEvidence: Evidence = {
  sourceKind: 'git',
  repoUrl: 'https://example.com/dsh',
  branch: 'master',
  commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  filePath: 'packages/session/src/provider.ts',
  symbol: 'ctx.sessions.create',
  testFile: 'packages/session/test/provider.test.ts',
  runCommand: 'pnpm test packages/session',
  result: '12 passed, 0 failed',
  capturedAt: '2026-12-25T02:00:00Z',
  reviewer: 'DSH 平台负责人',
  status: 'VERIFIED',
  verdict: 'SUPPORTED',
};

function makeSeam(over: Partial<Seam> = {}): Seam {
  return {
    id: 'session-provider',
    name: 'Session Provider',
    blocksContracts: ['API-SS-SESSION'],
    blocksRequirements: ['SS-01'],
    questions: ['q1', 'q2', 'q3'],
    answers: [
      '答案一：创建走 ctx.sessions.create，错误语义是 id 重复与 cwd 非绝对路径。',
      '答案二：回放按连续 seq，不是 afterSeq/eventId 两套口径。',
      '答案三：fork 用 seed + header lineage，运行态不继承。',
    ],
    owner: 'DSH 平台负责人',
    evidence: { ...asarEvidence },
    ...over,
  };
}

const fileOf = (seams: Seam[]): SeamFile => ({ generatedFor: 'test', reference: 'test', seams });

describe('DSH 核验表', () => {
  test('仓库核验表结构完整：5 个 seam，问题与答案一一对应', () => {
    assert.equal(realFile.seams.length, 5);
    for (const seam of realFile.seams) {
      assert.ok(seam.questions.length >= 3, `${seam.id} 至少要提出 3 个待核验问题`);
      assert.equal(seam.answers?.length, seam.questions.length, `${seam.id} 答案数必须等于问题数`);
      assert.ok(seam.blocksContracts.length >= 1);
      assert.ok(seam.blocksRequirements.length >= 1);
      assert.ok(seam.owner.length > 0);
    }
    const ids = realFile.seams.map((s) => s.id);
    assert.deepEqual(ids, ['session-provider', 'session-stream-input', 'tool-guard-approval', 'ui-slot', 'host-sandbox-pty']);
  });

  test('G2 已通过：5/5 核验完成且无表单问题', () => {
    const report = summarize(realFile);
    assert.deepEqual(report.issues, []);
    assert.equal(report.verified, 5);
    assert.equal(report.pending, 0);
    assert.equal(report.blocked, 0);
    assert.equal(report.ready, true);
    assert.deepEqual(report.blockedContracts, []);
  });

  test('DSH 支持度缺口被如实列出，而不是含糊成"已支持"', () => {
    const report = summarize(realFile);
    const gapIds = report.gaps.map((gap) => gap.seamId).sort();
    assert.ok(gapIds.includes('session-provider'), '归档无独立 seam，应列为缺口');
    assert.ok(gapIds.includes('tool-guard-approval'), '跨设备审批无 seam，应列为缺口');
    assert.ok(gapIds.includes('host-sandbox-pty'), '节点注册与心跳无 seam，应列为缺口');
    assert.ok(!gapIds.includes('session-stream-input'), '事件流是 SUPPORTED，不应算缺口');
  });

  test('证据齐备时判定 VERIFIED', () => {
    assert.deepEqual(validateSeams(fileOf([makeSeam()])), []);
    assert.equal(summarize(fileOf([makeSeam()])).ready, true);
  });

  test('asar 来源必须给 64 位 sha256；给了 40 位 commit 也不行', () => {
    const missing = validateSeams(fileOf([makeSeam({ evidence: { ...asarEvidence, asarSha256: '' } })]));
    assert.equal(missing[0].field, 'asarSha256');

    const wrongLength = validateSeams(fileOf([makeSeam({ evidence: { ...asarEvidence, asarSha256: 'abc123' } })]));
    assert.equal(wrongLength[0].field, 'asarSha256');
  });

  test('git 来源必须给 40 位 commitSha（缺了不算核验）', () => {
    const issues = validateSeams(fileOf([makeSeam({ evidence: { ...gitEvidence, commitSha: '' } })]));
    assert.equal(issues[0].field, 'commitSha');
    assert.deepEqual(validateSeams(fileOf([makeSeam({ evidence: { ...gitEvidence } })])), []);
  });

  test('缺少关键要素或没写 verdict 都不算核验通过', () => {
    const noFile = validateSeams(fileOf([makeSeam({ evidence: { ...asarEvidence, testFile: '' } })]));
    assert.equal(noFile[0].field, 'testFile');

    const noVerdict = validateSeams(fileOf([makeSeam({ evidence: { ...asarEvidence, verdict: undefined } })]));
    assert.equal(noVerdict[0].field, 'verdict');
  });

  test('已核验但没逐条回答问题，同样判为表单问题', () => {
    const issues = validateSeams(fileOf([makeSeam({ answers: ['只有一个答案'] })]));
    assert.equal(issues[0].field, 'answers');
    assert.match(issues[0].message, /1\/3/);
  });

  test('时间必须可解析、结论必须可判定', () => {
    const issues = validateSeams(
      fileOf([makeSeam({ evidence: { ...asarEvidence, capturedAt: '昨天', result: '看起来没问题' } })]),
    );
    const fields = issues.map((i) => i.field).sort();
    assert.deepEqual(fields, ['capturedAt', 'result']);
  });

  test('未核验的 seam 会列出阻塞契约（用于禁止提前实现）', () => {
    const report = summarize(
      fileOf([
        makeSeam({ evidence: { ...asarEvidence, status: 'BLOCKED', verdict: undefined } }),
        makeSeam({ id: 'ui-slot', blocksContracts: ['API-PL-UI'] }),
      ]),
    );
    assert.deepEqual(report.blockedContracts, ['API-SS-SESSION']);
    assert.equal(report.blocked, 1);
    assert.equal(report.verified, 1);
    assert.equal(report.ready, false);
  });

  test('证据文件必须真实存在（防止"表填了、证据没了"）', () => {
    const repoRoot = join(here, '../../..');
    for (const seam of realFile.seams) {
      const evidencePath = join(repoRoot, seam.evidence.testFile);
      assert.ok(existsSync(evidencePath), `${seam.id} 的证据文件不存在：${seam.evidence.testFile}`);
      const content = readFileSync(evidencePath, 'utf8');
      assert.ok(content.length > 400, `${seam.id} 的证据文件内容过少，不像真证据`);
    }
  });

  test('Markdown 输出包含状态总表、逐项答案与支持度缺口', () => {
    const md = toMarkdown(realFile);
    assert.match(md, /# DSH 源码核验表（G2 门禁）/);
    assert.match(md, /G2 通过/);
    assert.match(md, /DSH 支持度缺口/);
    assert.match(md, /## session-provider/);
    assert.match(md, /\*\*答\*\*/);
    assert.match(md, /安装包 sha256/);
  });
});

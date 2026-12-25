import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, toMarkdown, validateSeams } from '../src/check.ts';
import type { Seam, SeamFile } from '../src/check.ts';

const here = dirname(fileURLToPath(import.meta.url));
const seamsPath = join(here, '../src/seams.json');
const realFile = JSON.parse(readFileSync(seamsPath, 'utf8')) as SeamFile;

const verifiedEvidence = {
  repoUrl: 'https://github.com/YX-NAS/DSH',
  branch: 'master',
  commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  filePath: 'packages/session/src/provider.ts',
  symbol: 'ctx.sessions.create',
  testFile: 'packages/session/test/provider.test.ts',
  runCommand: 'pnpm test packages/session',
  result: '12 passed, 0 failed',
  capturedAt: '2026-12-25T02:00:00Z',
  reviewer: 'DSH 平台负责人',
  status: 'VERIFIED' as const,
};

function makeSeam(over: Partial<Seam> = {}): Seam {
  return {
    id: 'session-provider',
    name: 'Session Provider',
    blocksContracts: ['API-SS-SESSION'],
    blocksRequirements: ['SS-01'],
    questions: ['q1'],
    owner: 'DSH 平台负责人',
    evidence: { ...verifiedEvidence },
    ...over,
  };
}

describe('DSH 核验表', () => {
  test('仓库内置核验表结构完整（5 个 seam，均含问题清单与阻塞契约）', () => {
    assert.equal(realFile.seams.length, 5);
    for (const seam of realFile.seams) {
      assert.ok(seam.questions.length >= 3, `${seam.id} 至少要提出 3 个待核验问题`);
      assert.ok(seam.blocksContracts.length >= 1);
      assert.ok(seam.blocksRequirements.length >= 1);
      assert.ok(seam.owner.length > 0);
    }
    const ids = realFile.seams.map((s) => s.id);
    assert.deepEqual(ids, ['session-provider', 'session-stream-input', 'tool-guard-approval', 'ui-slot', 'host-sandbox-pty']);
  });

  test('初始状态不是 READY（G2 尚未通过）', () => {
    const report = summarize(realFile);
    assert.equal(report.ready, false);
    assert.equal(report.verified, 0);
    assert.equal(report.pending, 5);
    assert.ok(report.blockedContracts.includes('API-SS-SESSION'));
    assert.deepEqual(validateSeams(realFile), [], 'PENDING 状态不应产生表单错误');
  });

  test('六要素齐备时判定 VERIFIED 且 READY', () => {
    const file: SeamFile = {
      generatedFor: 'test',
      reference: 'test',
      seams: [makeSeam()],
    };
    assert.deepEqual(validateSeams(file), []);
    const report = summarize(file);
    assert.equal(report.ready, true);
    assert.equal(report.verified, 1);
  });

  test('缺少任一要素不得标记 VERIFIED', () => {
    const file: SeamFile = {
      generatedFor: 't',
      reference: 't',
      seams: [makeSeam({ evidence: { ...verifiedEvidence, testFile: '' } })],
    };
    const issues = validateSeams(file);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].field, 'testFile');
  });

  test('commitSha 必须 40 位、时间必须可解析、结论必须可判定', () => {
    const file: SeamFile = {
      generatedFor: 't',
      reference: 't',
      seams: [
        makeSeam({
          evidence: {
            ...verifiedEvidence,
            commitSha: 'HEAD',
            capturedAt: '昨天',
            result: '看起来没问题',
          },
        }),
      ],
    };
    const fields = validateSeams(file).map((i) => i.field).sort();
    assert.deepEqual(fields, ['capturedAt', 'commitSha', 'result']);
  });

  test('未核验的 seam 会列出阻塞契约（用于禁止提前实现）', () => {
    const file: SeamFile = {
      generatedFor: 't',
      reference: 't',
      seams: [
        makeSeam({ evidence: { ...verifiedEvidence, status: 'BLOCKED' } }),
        makeSeam({ id: 'ui-slot', blocksContracts: ['API-PL-UI'], evidence: { ...verifiedEvidence } }),
      ],
    };
    const report = summarize(file);
    assert.deepEqual(report.blockedContracts, ['API-SS-SESSION']);
    assert.equal(report.blocked, 1);
    assert.equal(report.verified, 1);
    assert.equal(report.ready, false);
  });

  test('Markdown 输出包含状态总表与逐项问题', () => {
    const md = toMarkdown(realFile);
    assert.match(md, /# DSH 源码核验表（G2 门禁）/);
    assert.match(md, /未通过 G2/);
    assert.match(md, /## session-provider/);
    assert.match(md, /必须回答的问题/);
  });
});

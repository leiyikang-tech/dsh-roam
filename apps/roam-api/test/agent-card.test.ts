/**
 * Agent Card 必须说真话。
 *
 * 真实问题（2026-12-30 探测）：卡片里写的是 oauth2，给了 authorize/token 两个地址，
 * 但这两个地址都是 404。按 A2A 规范跟着卡片走的对端会先去拿令牌，然后卡死。
 * 现在默认声明 bearer（对应 ROAM_TOKENS 静态令牌），只有真配了授权服务器才写 oauth2。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';

const cardOf = async (server: ReturnType<typeof buildServer>) => {
  const res = await server.inject({ method: 'GET', url: '/.well-known/agent-card.json' });
  assert.equal(res.statusCode, 200);
  return res.json();
};

test('默认卡片声明 http bearer，不再谎报 oauth2 端点', async () => {
  const card = await cardOf(buildServer());
  assert.equal(card.protocolVersion, '1.0');
  assert.equal((card.securitySchemes as Record<string, unknown>).oauth2, undefined, '没实现授权服务器就不该出现 oauth2');
  assert.equal(card.securitySchemes.bearer.type, 'http');
  assert.equal(card.securitySchemes.bearer.scheme, 'bearer');
  assert.deepEqual(card.security, [{ bearer: [] }]);
});

test('卡片声明的每个 URL 都必须真的存活（不给自己发 404 的地址）', async () => {
  const server = buildServer();
  const card = await cardOf(server);
  const paths = [new URL(card.url).pathname];
  for (const scheme of Object.values(card.securitySchemes) as any[]) {
    for (const flow of Object.values(scheme.flows ?? {}) as any[]) {
      for (const key of ['authorizationUrl', 'tokenUrl']) {
        if (typeof flow[key] === 'string') paths.push(new URL(flow[key]).pathname);
      }
    }
  }
  for (const path of paths) {
    const res = await server.inject({ method: 'POST', url: path, payload: {} });
    assert.notEqual(res.statusCode, 404, `卡片声明了 ${path}，实际 404`);
  }
});

test('真的配了授权服务器时，卡片才写 oauth2 且指向它', async () => {
  const { buildAgentCard } = await import('../../../packages/a2a/src/index.ts');
  const card = buildAgentCard({
    name: 'DSH Roam',
    description: 'x',
    url: 'http://peer.test/a2a',
    version: '0.1.29',
    skillIds: ['task.receive'],
    auth: 'oauth2',
    authorizationServer: 'https://auth.example.com',
  });
  const scheme = card.securitySchemes.oauth2 as { type: string; flows: { authorizationCode: { tokenUrl: string } } };
  assert.equal(scheme.type, 'oauth2');
  assert.match(scheme.flows.authorizationCode.tokenUrl, /^https:\/\/auth\.example\.com/);
});

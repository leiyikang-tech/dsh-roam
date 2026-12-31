/**
 * 项目容器 / 成员邀请 / 角色权限：这一层是"协作平台"的地基，
 * 所以用例的重点不是"能不能建项目"，而是"谁能改谁、最后一个 admin 会不会被弄没"。
 *
 * 五份材料里 WorkBuddy 明确承认 D3 整域空白、D4 只有一句"角色叠加决定"，
 * 这里的用例就是把它那句空话变成可执行的规格。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { resolveProjectPermission } from '../../../packages/domain/src/project.ts';

const TOKENS =
  'tok-alice=alice|tenant-prj|task.read,task.write; ' +
  'tok-bob=bob|tenant-prj|task.read,task.write; ' +
  'tok-carol=carol|tenant-prj|task.read,task.write; ' +
  'tok-other-tenant=dave|tenant-other|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T07:00:00.000Z') });
};

const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-prj',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `prj-${Math.random().toString(36).slice(2, 12)}`,
  ...extra,
});

async function makeProject(server: ReturnType<typeof buildServer>, token = 'tok-alice') {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers(token),
    payload: { name: '投标评审团', instruction: '所有结论都要给依据' },
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.projectId as string;
}

test('建项目：创建者自动是 admin，能读到自己和成员', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-alice') });
  assert.equal(detail.statusCode, 200, detail.body);
  const data = detail.json().data;
  assert.equal(data.name, '投标评审团');
  assert.equal(data.myRole, 'admin');
  assert.equal(data.members.length, 1);
  assert.equal(data.members[0].principalId, 'alice');
});

test('非成员读不到项目（403/422，不是 200 空壳）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const peek = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-bob') });
  assert.ok([403, 422].includes(peek.statusCode), `实际 ${peek.statusCode}`);
  assert.ok(['POLICY_DENIED', 'PERMISSION_DENIED'].includes(peek.json().error.code));
});

test('跨租户读不到别人的项目', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const peek = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-other-tenant') });
  assert.equal(peek.statusCode, 404, peek.body);
});

test('邀请两段式：任何成员能发链接，但只有 admin 能放人', async () => {
  const server = app();
  const projectId = await makeProject(server);

  // alice（admin）邀 bob 进来当 viewer，先让 bob 成为成员
  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'viewer' },
  });
  assert.equal(invite.statusCode, 201, invite.body);
  const inviteId = invite.json().data.inviteId as string;

  const applied = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/apply`,
    headers: headers('tok-bob'),
    payload: { note: '我负责财务测算' },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json().data.applicantId, 'bob');

  // bob 还不是成员：读项目应当被拒
  const beforeApprove = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-bob') });
  assert.ok([403, 422].includes(beforeApprove.statusCode), '批准前不能进');

  const decided = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/decide`,
    headers: headers('tok-alice'),
    payload: { decision: 'approve' },
  });
  assert.equal(decided.statusCode, 200, decided.body);

  const after = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-bob') });
  assert.equal(after.statusCode, 200, after.body);
  assert.equal(after.json().data.myRole, 'viewer');
});

test('viewer 不能审批、不能改角色（角色矩阵不是摆设）', async () => {
  const server = app();
  const projectId = await makeProject(server);

  // 把 bob 拉成 viewer
  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'viewer' },
  });
  const inviteId = invite.json().data.inviteId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${inviteId}/apply`, headers: headers('tok-bob'), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/decide`,
    headers: headers('tok-alice'),
    payload: { decision: 'approve' },
  });

  const second = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-bob'),
    payload: { role: 'editor' },
  });
  assert.equal(second.statusCode, 201, '任何成员都能发邀请');

  const secondId = second.json().data.inviteId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${secondId}/apply`, headers: headers('tok-carol'), payload: {} });

  const byViewer = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${secondId}/decide`,
    headers: headers('tok-bob'),
    payload: { decision: 'approve' },
  });
  assert.ok([403, 422].includes(byViewer.statusCode), `viewer 不该能批：${byViewer.statusCode}`);

  const roleByViewer = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members/bob/role`,
    headers: headers('tok-bob'),
    payload: { role: 'admin' },
  });
  assert.ok([403, 422].includes(roleByViewer.statusCode), 'viewer 不能给自己升 admin');
});

test('最后一个 admin 不能被降级，也不能被移除', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const demote = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members/alice/role`,
    headers: headers('tok-alice'),
    payload: { role: 'editor' },
  });
  assert.equal(demote.statusCode, 409, demote.body);
  assert.match(demote.json().error.message, /最后一名/);

  const remove = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members/alice/remove`,
    headers: headers('tok-alice'),
    payload: {},
  });
  assert.equal(remove.statusCode, 409, remove.body);
});

test('加第二个 admin 后，第一个就能被降级（不变量是"至少一个"）', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'admin' },
  });
  const inviteId = invite.json().data.inviteId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${inviteId}/apply`, headers: headers('tok-bob'), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/decide`,
    headers: headers('tok-alice'),
    payload: { decision: 'approve' },
  });

  const demote = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members/alice/role`,
    headers: headers('tok-alice'),
    payload: { role: 'editor' },
  });
  assert.equal(demote.statusCode, 200, demote.body);
  assert.equal(demote.json().data.role, 'editor');

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-bob') });
  const admins = detail.json().data.members.filter((m: { role: string }) => m.role === 'admin');
  assert.equal(admins.length, 1);
  assert.equal(admins[0].principalId, 'bob');
});

test('移除成员后立刻失去访问权；自己不能把自己移出', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'editor' },
  });
  const inviteId = invite.json().data.inviteId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${inviteId}/apply`, headers: headers('tok-bob'), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/decide`,
    headers: headers('tok-alice'),
    payload: { decision: 'approve' },
  });

  const self = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members/alice/remove`,
    headers: headers('tok-alice'),
    payload: {},
  });
  assert.equal(self.statusCode, 409, self.body);

  const kicked = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members/bob/remove`,
    headers: headers('tok-alice'),
    payload: {},
  });
  assert.equal(kicked.statusCode, 200, kicked.body);

  const after = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}`, headers: headers('tok-bob') });
  assert.ok([403, 422].includes(after.statusCode), '被移除后不能再读');
});

test('动态：建项目、发邀请、审批、改角色都留痕', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'editor' },
  });
  const inviteId = invite.json().data.inviteId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${inviteId}/apply`, headers: headers('tok-bob'), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/decide`,
    headers: headers('tok-alice'),
    payload: { decision: 'approve' },
  });

  const activity = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/activity`,
    headers: headers('tok-alice'),
  });
  const actions = activity.json().data.items.map((item: { action: string }) => item.action);
  for (const expected of ['project.created', 'project.invite.created', 'project.invite.applied', 'project.invite.approved']) {
    assert.ok(actions.includes(expected), `动态里缺 ${expected}：${actions.join(', ')}`);
  }
});

test('我的项目列表：只列我参与的，且带角色与人数', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const mine = await server.inject({ method: 'GET', url: '/api/roam/v1/projects', headers: headers('tok-alice') });
  assert.equal(mine.statusCode, 200, mine.body);
  assert.equal(mine.json().data.total, 1);
  assert.equal(mine.json().data.items[0].projectId, projectId);
  assert.equal(mine.json().data.items[0].role, 'admin');
  assert.equal(mine.json().data.items[0].memberCount, 1);

  const others = await server.inject({ method: 'GET', url: '/api/roam/v1/projects', headers: headers('tok-bob') });
  assert.equal(others.json().data.total, 0, '不参与就不该看见');
});

test('权限矩阵是纯函数：叠加规则可单测（不靠"看代码觉得对"）', () => {
  // 项目动作：admin 独占管理权
  assert.equal(resolveProjectPermission({ projectRole: 'admin', action: 'project.admin' }).allowed, true);
  assert.equal(resolveProjectPermission({ projectRole: 'editor', action: 'project.admin' }).allowed, false);
  assert.equal(resolveProjectPermission({ projectRole: 'viewer', action: 'project.admin' }).allowed, false);

  // 读：三档都能读
  for (const role of ['admin', 'editor', 'viewer'] as const) {
    assert.equal(resolveProjectPermission({ projectRole: role, action: 'project.read' }).allowed, true, role);
  }

  // 写任务：viewer 不行；但 viewer 若是该任务的认领者，可以写这一个任务
  assert.equal(resolveProjectPermission({ projectRole: 'viewer', action: 'task.write' }).allowed, false);
  const asAssignee = resolveProjectPermission({ projectRole: 'viewer', taskRole: 'assignee', action: 'task.write' });
  assert.equal(asAssignee.allowed, true);
  assert.equal(asAssignee.effective, 'editor');

  // 但"被抬到 editor"不能外溢成项目动作
  assert.equal(resolveProjectPermission({ projectRole: 'viewer', taskRole: 'assignee', action: 'project.write' }).allowed, false);
  assert.equal(resolveProjectPermission({ projectRole: 'viewer', taskRole: 'assignee', action: 'project.admin' }).allowed, false);

  // 非成员：默认全拒，唯一例外是该任务的认领者
  assert.equal(resolveProjectPermission({ projectRole: null, action: 'project.read' }).allowed, false);
  assert.equal(resolveProjectPermission({ projectRole: null, taskRole: 'assignee', action: 'task.write' }).allowed, true);
  assert.equal(resolveProjectPermission({ projectRole: null, taskRole: 'collaborator', action: 'task.write' }).allowed, false);
});

test('项目页能打开：token 模式下渲染外壳并注入令牌', async () => {
  const server = app();
  const page = await server.inject({ method: 'GET', url: '/projects-ui' });
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.headers['content-type'] ?? '', /text\/html/);
  assert.match(page.body, /data-testid="projects-app"/);
  assert.equal(page.body.includes('__ROAM_PROJECTS_TOKEN__'), false, '占位符必须被替换');
  assert.match(page.body, /var TOKEN = "[^"]+"/);
  assert.match(page.body, /\/projects\//, '页面要真的调项目接口');
});

test('项目页：配了 OIDC 且没会话 → 跳登录（不是把令牌漏出去）', async () => {
  process.env.ROAM_TOKENS = TOKENS;
  process.env.ROAM_OIDC_ISSUER = 'https://idp.example.com';
  process.env.ROAM_OIDC_CLIENT_ID = 'roam-test';
  process.env.ROAM_OIDC_CLIENT_SECRET = 'secret';
  process.env.ROAM_OIDC_REDIRECT_URI = 'https://roam.example.com/auth/callback';
  process.env.ROAM_SESSION_SECRET = 'session-secret-at-least-16-chars';
  process.env.ROAM_PUBLIC_BASE_URL = 'https://roam.example.com';
  try {
    const server = buildServer({ clock: new FixedClock('2026-12-31T07:00:00.000Z') });
    const page = await server.inject({ method: 'GET', url: '/projects-ui' });
    assert.equal(page.statusCode, 302, page.body.slice(0, 200));
    assert.match(String(page.headers.location), /\/auth\/login\?next=\/projects-ui/);
    assert.equal(page.body.includes('roam-board'), false, '跳转响应里不能带令牌');
  } finally {
    for (const key of ['ROAM_OIDC_ISSUER', 'ROAM_OIDC_CLIENT_ID', 'ROAM_OIDC_CLIENT_SECRET', 'ROAM_OIDC_REDIRECT_URI', 'ROAM_SESSION_SECRET', 'ROAM_PUBLIC_BASE_URL']) {
      delete process.env[key];
    }
  }
});


test('用邀请令牌申请加入（页面上的"用令牌加入"走的就是这条）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'editor' },
  });
  const token = invite.json().data.token as string;

  // 另一人（bob）拿令牌申请
  const applied = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/project-invites/apply',
    headers: headers('tok-bob'),
    payload: { token },
  });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json().data.applicantId, 'bob');

  // 本人重复申请：幂等 200（刷新页面重试不该报错）
  const again = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/project-invites/apply',
    headers: headers('tok-bob'),
    payload: { token },
  });
  assert.equal(again.statusCode, 200);

  // 换个人拿同一条令牌：409。否则谁都能覆盖申请，最后批的是谁说不清
  const hijack = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/project-invites/apply',
    headers: headers('tok-carol'),
    payload: { token },
  });
  assert.equal(hijack.statusCode, 409);

  // 乱填令牌 404，不能当成"加入成功"
  const bogus = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/project-invites/apply',
    headers: headers('tok-bob'),
    payload: { token: 'not-a-real-token' },
  });
  assert.equal(bogus.statusCode, 404);
});


test('待审批列表：管理员能看到谁在等，且不泄漏令牌', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const invite = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/invites`, headers: headers('tok-alice'), payload: { role: 'viewer' } });
  const token = invite.json().data.token as string;

  const before = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/invites`, headers: headers('tok-alice') });
  assert.equal(before.statusCode, 200);
  assert.equal(before.json().data.pending, 0, '还没人申请时 pending 应为 0');

  await server.inject({ method: 'POST', url: '/api/roam/v1/project-invites/apply', headers: headers('tok-bob'), payload: { token } });

  const after = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/invites`, headers: headers('tok-alice') });
  assert.equal(after.json().data.pending, 1, '有人申请后 pending 应为 1');
  assert.equal(after.json().data.items[0].applicantId, 'bob');
  assert.equal(after.json().data.items[0].token, null, '列表不能返回令牌');

  // 非管理员看不到（403），避免申请人名单外泄
  const outsider = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/invites`, headers: headers('tok-carol') });
  assert.equal(outsider.statusCode, 403);
});

test('申请会写进项目动态（审批人靠它知道有人等着）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const invite = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/invites`, headers: headers('tok-alice'), payload: { role: 'viewer' } });
  await server.inject({ method: 'POST', url: '/api/roam/v1/project-invites/apply', headers: headers('tok-bob'), payload: { token: invite.json().data.token } });

  const activity = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/activity`, headers: headers('tok-alice') });
  const actions = (activity.json().data.items ?? []).map((item: { action: string }) => item.action);
  assert.ok(actions.includes('invite.applied'), `动态里应含 invite.applied，实际 ${actions.join(',')}`);
});


test('项目空间：建空间、把项目挂进去、列表带项目数', async () => {
  const server = app();
  const space = await server.inject({ method: 'POST', url: '/api/roam/v1/project-spaces', headers: headers('tok-alice'), payload: { name: '交付一队' } });
  assert.equal(space.statusCode, 201, space.body);
  const spaceId = space.json().data.spaceId as string;

  const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-alice'), payload: { name: '空间里的项目', spaceId } });
  assert.equal(project.statusCode, 201);

  const list = await server.inject({ method: 'GET', url: '/api/roam/v1/project-spaces', headers: headers('tok-alice') });
  const found = list.json().data.items.find((item: { spaceId: string }) => item.spaceId === spaceId);
  assert.equal(found.projectCount, 1, '空间下应有 1 个项目');
});

test('直接加人：admin 能把人加进来，已在组里则改角色', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const added = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/members`, headers: headers('tok-alice'), payload: { principalId: 'dave', role: 'viewer' } });
  assert.equal(added.statusCode, 201, added.body);
  assert.equal(added.json().data.updated, false);

  const members = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/members`, headers: headers('tok-alice') });
  assert.ok(members.json().data.items.some((item: { principalId: string }) => item.principalId === 'dave'));

  // 再加一次是改角色，不是报错（否则"加人"按钮对已有成员就是坏的）
  const again = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/members`, headers: headers('tok-alice'), payload: { principalId: 'dave', role: 'editor' } });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().data.updated, true);

  // 非 admin 不能加人
  const byViewer = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/members`, headers: headers('tok-bob'), payload: { principalId: 'eve', role: 'viewer' } });
  assert.equal(byViewer.statusCode, 403);
});
test('站内通知：加人通知到本人，申请通知到 admin，且只能读自己的', async () => {
  const server = app();
  const projectId = await makeProject(server);

  // alice 把 carol 加进项目 → carol 应该收到一条
  const added = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/members`, headers: headers('tok-alice'), payload: { principalId: 'carol', role: 'viewer' } });
  assert.equal(added.statusCode, 201, added.body);

  const carolNotes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers('tok-carol') });
  assert.equal(carolNotes.statusCode, 200, carolNotes.body);
  assert.equal(carolNotes.json().data.unread, 1, carolNotes.body);
  assert.match(carolNotes.json().data.items[0].title, /加入项目/);

  // bob 用邀请链接申请 → alice（admin）收到"有人申请加入"
  const invite = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/invites`, headers: headers('tok-alice'), payload: { role: 'viewer' } });
  assert.equal(invite.statusCode, 201, invite.body);
  const applied = await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${invite.json().data.inviteId}/apply`, headers: headers('tok-bob'), payload: {} });
  assert.ok(applied.statusCode < 300, `申请应成功，实际 ${applied.statusCode} ${applied.body}`);

  const aliceNotes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers('tok-alice') });
  assert.ok(aliceNotes.json().data.items.some((item: { title: string }) => /申请加入/.test(item.title)), aliceNotes.body);

  // 别人的通知不能靠 id 猜：bob 去标 carol 的那条 → 404
  const carolNoteId = carolNotes.json().data.items[0].notifyId;
  const stolen = await server.inject({ method: 'POST', url: `/api/roam/v1/notifications/${carolNoteId}/read`, headers: headers('tok-bob'), payload: {} });
  assert.equal(stolen.statusCode, 404, '别人的通知应当当作不存在');

  // 自己标已读 → 未读归零
  const read = await server.inject({ method: 'POST', url: `/api/roam/v1/notifications/${carolNoteId}/read`, headers: headers('tok-carol'), payload: {} });
  assert.equal(read.statusCode, 200, read.body);
  const after = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications?unread=1', headers: headers('tok-carol') });
  assert.equal(after.json().data.unread, 0, after.body);
});

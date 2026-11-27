import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWatchService } from '../../src/tickets/lib/watch/service.js';
import { createWatchStore } from '../../src/tickets/lib/watch/store.js';
import { resolveScope } from '../../src/tickets/lib/watch/graph.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jwt(expSeconds) {
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `h.${payload}.s`;
}

function tokenDir({ expired = false } = {}) {
  const dir = tmpDir('cp-watch-token-');
  const exp = Math.floor(Date.now() / 1000) + (expired ? -3600 : 3600);
  fs.writeFileSync(
    path.join(dir, 'token.json'),
    JSON.stringify({
      token: jwt(exp),
      cookies: [
        { domain: '.teambition.com', name: 'TB_ACCESS_TOKEN', value: 'x' },
        { domain: '.teambition.com', name: 'TEAMBITION_SESSIONID', value: 'y' },
      ],
    }),
    { mode: 0o600 },
  );
  return dir;
}

function task(id, overrides = {}) {
  return {
    _id: id,
    _projectId: 'p1',
    content: overrides.title ?? `Task ${id}`,
    updated: overrides.updated ?? '2026-11-27T01:00:00.000Z',
    created: '2026-11-01T00:00:00.000Z',
    isDone: overrides.isDone ?? false,
    accomplished: null,
    taskflowstatus: { name: overrides.stage ?? '待测试' },
    customfields: [],
    commentsCount: overrides.commentsCount ?? 0,
    attachmentsCount: 0,
    objectlinksCount: 0,
    subtaskCount: { total: 0, done: 0 },
    note: '',
    progress: 0,
    priority: 0,
    executor: { name: overrides.executor ?? '张三' },
    dueDate: null,
    _taskId: null,
    ancestorIds: [],
    ...(overrides.raw ?? {}),
  };
}

function makeEnv() {
  const state = {
    tasks: { a: task('a', { title: '根任务' }), b: task('b', { title: '另一个' }) },
    activities: { a: [], b: [] },
    subtasks: { a: [], b: [] },
    links: { a: [], b: [] },
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const clean = String(url).split('?')[0];
    const m = /\/tasks\/([0-9a-z]+)\/(activities|subtasks|objectlinks)$/.exec(clean);
    if (m) {
      const [, id, kind] = m;
      const value = kind === 'activities' ? state.activities[id] : kind === 'subtasks' ? state.subtasks[id] : state.links[id];
      return { status: 200, ok: true, json: async () => ({ result: value ?? [] }) };
    }
    if (clean.includes('/customfields')) return { status: 200, ok: true, json: async () => ({ result: [] }) };
    const t = /\/tasks\/([0-9a-z]+)$/.exec(clean);
    if (t) {
      const raw = state.tasks[t[1]];
      if (!raw) return { status: 404, ok: false, json: async () => ({}) };
      return { status: 200, ok: true, json: async () => raw };
    }
    return { status: 200, ok: true, json: async () => ({ result: [] }) };
  };
  return { state, calls, fetchImpl };
}

function fakeAgent(id = 's1') {
  const calls = [];
  return {
    id,
    session: { id },
    calls,
    followup(message) {
      calls.push(message);
    },
  };
}

test('service：创建监控 → 改阶段/加评论 → 通知会话 → 无变化不再打扰', async () => {
  const dir = tmpDir('cp-watch-state-');
  const store = createWatchStore({ dir });
  const env = makeEnv();
  const service = createWatchService(null, { store, fetchImpl: env.fetchImpl });
  const agent = fakeAgent();

  const created = await service.createWatch({
    rootId: 'a',
    tokenDir: tokenDir(),
    scope: resolveScope({ preset: 'standard' }),
    intervalMinutes: 5,
    notify: { kind: 'session' },
    agent,
  });

  assert.equal(created.status, 'ok');
  assert.equal(Object.keys(created.watch.snapshot.nodes).length, 1);
  assert.equal(created.watch.rootTitle, '根任务');

  env.state.tasks.a.taskflowstatus = { name: '处理中' };
  env.state.tasks.a.updated = '2026-11-27T03:00:00.000Z';
  env.state.tasks.a.commentsCount = 1;
  env.state.activities.a = [
    { _id: 'c1', action: 'activity.comment', created: '2026-11-27T03:00:00.000Z', creator: { name: '王五' }, content: { comment: '已拿到日志' } },
  ];

  const first = await service.checkRecord(created.watch, { notify: true });
  assert.equal(first.status, 'ok');
  assert.equal(first.diff.changed, true);
  assert.equal(first.delivered, 'session');
  assert.equal(agent.calls.length, 1);
  const text = agent.calls[0].content[0].text;
  assert.match(text, /阶段：待测试 → 处理中/);
  assert.match(text, /已拿到日志/);

  const second = await service.checkRecord(created.watch, { notify: true });
  assert.equal(second.diff.changed, false);
  assert.equal(agent.calls.length, 1, '无变化不应再通知');
});

test('service：没有活着的会话时写未读队列，可标记已读', async () => {
  const dir = tmpDir('cp-watch-state-');
  const store = createWatchStore({ dir });
  const env = makeEnv();
  const service = createWatchService(null, { store, fetchImpl: env.fetchImpl });

  const created = await service.createWatch({
    rootId: 'b',
    tokenDir: tokenDir(),
    scope: resolveScope({ preset: 'standard' }),
    intervalMinutes: 5,
    notify: { kind: 'session' },
  });

  env.state.tasks.b.taskflowstatus = { name: '已完成' };
  env.state.tasks.b.isDone = true;
  env.state.tasks.b.updated = '2026-11-27T04:00:00.000Z';

  const result = await service.checkRecord(created.watch, { notify: true });
  assert.equal(result.delivered, 'pending');
  assert.equal(result.watch.pending.length, 1);
  assert.match(result.watch.pending[0].text, /完成状态/);

  await service.markPendingRead(result.watch.id);
  const after = await service.get(result.watch.id);
  assert.equal(after.pending[0].read, true);
});

test('service：登录凭据缺失时返回 needs_auth，不抛异常', async () => {
  const dir = tmpDir('cp-watch-state-');
  const store = createWatchStore({ dir });
  const env = makeEnv();
  const service = createWatchService(null, { store, fetchImpl: env.fetchImpl });

  const created = await service.createWatch({
    rootId: 'a',
    tokenDir: tmpDir('cp-watch-no-token-'),
    scope: resolveScope({ preset: 'standard' }),
    intervalMinutes: 5,
    notify: { kind: 'session' },
  });
  assert.equal(created.status, 'needs_auth');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { collectSnapshot, resolveScope } from '../../src/tickets/lib/watch/graph.js';

function task(id, overrides = {}) {
  return {
    _id: id,
    _projectId: 'p1',
    content: overrides.title ?? `Task ${id}`,
    updated: overrides.updated ?? '2026-11-27T01:00:00.000Z',
    created: '2026-11-01T00:00:00.000Z',
    isDone: overrides.isDone ?? false,
    accomplished: overrides.accomplished ?? null,
    taskflowstatus: { name: overrides.stage ?? '待测试' },
    customfields: [],
    commentsCount: overrides.commentsCount ?? 0,
    attachmentsCount: overrides.attachmentsCount ?? 0,
    objectlinksCount: overrides.objectlinksCount ?? (overrides.links?.length ?? 0),
    subtaskCount: { total: overrides.subtasks?.length ?? 0, done: 0 },
    note: overrides.note ?? '',
    progress: overrides.progress ?? 0,
    priority: 0,
    executor: { name: overrides.executor ?? '张三' },
    dueDate: null,
    _taskId: overrides.parentId ?? null,
    ancestorIds: [],
    ...(overrides.raw ?? {}),
  };
}

/**
 * 一个最小的假 TB：任务、评论、子任务、关联都从 fixtures 读。
 */
function fakeClient({ tasks, activities = {}, subtasks = {}, links = {} }) {
  const calls = { task: 0, activities: 0, subtasks: 0, objectlinks: 0, defs: 0 };
  return {
    calls,
    async defs() {
      calls.defs += 1;
      return {};
    },
    async task(id) {
      calls.task += 1;
      if (!tasks[id]) throw new Error(`https://tb/tasks/${id} -> 404`);
      return tasks[id];
    },
    async activities(id) {
      calls.activities += 1;
      return activities[id] ?? [];
    },
    async subtasks(id) {
      calls.subtasks += 1;
      return subtasks[id] ?? [];
    },
    async objectlinks(id) {
      calls.objectlinks += 1;
      return links[id] ?? [];
    },
  };
}

test('graph：根 → 子任务 → 关联，按 BFS 去重，环不死循环', async () => {
  const tasks = { a: task('a'), s: task('s'), b: task('b') };
  const client = fakeClient({
    tasks,
    subtasks: { a: [{ _id: 's', content: '子任务 S', isDone: false }] },
    links: {
      a: [{ _id: 'l1', _linkedId: 'b', linkedType: 'task', title: '关联 B' }],
      s: [{ _id: 'l2', _linkedId: 'a', linkedType: 'task', title: '回到 A' }],
      b: [{ _id: 'l3', _linkedId: 'a', linkedType: 'task', title: '回到 A' }],
    },
  });

  const snapshot = await collectSnapshot({
    client,
    rootId: 'a',
    scope: resolveScope({ preset: 'standard', depth: 3, maxNodes: 20 }),
  });

  assert.deepEqual(snapshot.order, ['a', 's', 'b']);
  assert.equal(snapshot.nodes.s.relation, 'subtask');
  assert.equal(snapshot.nodes.b.relation, 'link');
  assert.equal(snapshot.truncated, false);
});

test('graph：depth 限制只展开指定层数', async () => {
  const tasks = { a: task('a'), s: task('s'), ss: task('ss') };
  const client = fakeClient({
    tasks,
    subtasks: {
      a: [{ _id: 's', content: 'S', isDone: false }],
      s: [{ _id: 'ss', content: 'SS', isDone: false }],
    },
  });

  const snapshot = await collectSnapshot({
    client,
    rootId: 'a',
    scope: resolveScope({ preset: 'quick', depth: 1, maxNodes: 20 }),
  });

  assert.deepEqual(snapshot.order, ['a', 's']);
});

test('graph：maxNodes 截断并标记 truncated', async () => {
  const tasks = { a: task('a'), b: task('b'), c: task('c') };
  tasks.a.objectlinksCount = 3;
  const client = fakeClient({
    tasks,
    links: {
      a: [
        { _id: 'l1', _linkedId: 'b', linkedType: 'task', title: 'B' },
        { _id: 'l2', _linkedId: 'c', linkedType: 'task', title: 'C' },
        { _id: 'l3', _linkedId: 'd', linkedType: 'task', title: 'D' },
      ],
    },
  });

  const snapshot = await collectSnapshot({
    client,
    rootId: 'a',
    scope: resolveScope({ preset: 'standard', depth: 2, maxNodes: 2 }),
  });

  assert.equal(snapshot.order.length, 2);
  assert.equal(snapshot.truncated, true);
});

test('graph：第二次相同 updated 只抓 detail，不深抓 activities/subtasks/links', async () => {
  const tasks = { a: task('a'), s: task('s') };
  const client = fakeClient({
    tasks,
    subtasks: { a: [{ _id: 's', content: 'S', isDone: false }] },
    links: { a: [{ _id: 'l1', _linkedId: 's', linkedType: 'task', title: 'S' }] },
  });

  const scope = resolveScope({ preset: 'standard', depth: 2, maxNodes: 20 });
  const first = await collectSnapshot({ client, rootId: 'a', scope });
  const deepCalls = client.calls.activities + client.calls.subtasks + client.calls.objectlinks;
  assert.ok(deepCalls > 0, '首轮应深抓');

  client.calls.activities = client.calls.subtasks = client.calls.objectlinks = client.calls.task = 0;
  const second = await collectSnapshot({ client, rootId: 'a', prev: first, scope });

  assert.equal(client.calls.task, 2, '两个节点各 1 次 detail');
  assert.equal(client.calls.activities, 0, '没变化不抓评论');
  assert.equal(client.calls.subtasks, 0, '没变化不抓子任务');
  assert.equal(client.calls.objectlinks, 0, '没变化不抓关联');
  assert.deepEqual(second.order, first.order);
});

test('graph：关联变化后会补抓并纳入新节点', async () => {
  const tasks = { a: task('a'), b: task('b') };
  const client = fakeClient({
    tasks,
    links: { a: [{ _id: 'l1', _linkedId: 'b', linkedType: 'task', title: 'B' }] },
  });
  const scope = resolveScope({ preset: 'standard', depth: 2, maxNodes: 20 });
  const first = await collectSnapshot({ client, rootId: 'a', scope });

  tasks.a.objectlinksCount = 2;
  tasks.a.updated = '2026-11-27T02:00:00.000Z';
  client.links = undefined;
  // 替换 objectlinks 返回值
  client.objectlinks = async () => [
    { _id: 'l1', _linkedId: 'b', linkedType: 'task', title: 'B' },
    { _id: 'l2', _linkedId: 'c', linkedType: 'task', title: 'C' },
  ];
  tasks.c = task('c');

  const second = await collectSnapshot({ client, rootId: 'a', prev: first, scope });
  assert.deepEqual(second.order, ['a', 'b', 'c']);
  assert.equal(second.nodes.c.relation, 'link');
});

test('tb client：objectlinks 兼容裸数组与 {result} 两种返回', async () => {
  const { createTbClient } = await import('../../src/tb/live.js');
  const bodies = [
    [{ _id: 'l1', _linkedId: 'b', linkedType: 'task' }],
    { result: [{ _id: 'l2', _linkedId: 'c', linkedType: 'task' }] },
  ];
  let call = 0;
  const client = createTbClient({
    cookie: 'x',
    fetchImpl: async () => ({ status: 200, ok: true, json: async () => bodies[call++] }),
  });
  const first = await client.objectlinks('a');
  assert.equal(first.length, 1);
  assert.equal(first[0]._linkedId, 'b');
  const second = await client.objectlinks('a');
  assert.equal(second.length, 1);
  assert.equal(second[0]._linkedId, 'c');
});

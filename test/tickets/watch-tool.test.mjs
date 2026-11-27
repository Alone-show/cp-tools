import test from 'node:test';
import assert from 'node:assert/strict';

import { ticketWatchToolFor } from '../../src/tickets/lib/watch/tool.js';

const ROOT = 'a'.repeat(24);

function fakeWatch(overrides = {}) {
  return {
    id: 'w_1234abcd',
    rootId: ROOT,
    rootTitle: '根任务',
    rootUniqueId: 9001,
    rootUrl: `https://www.tb/task/${ROOT}`,
    active: true,
    intervalMinutes: 5,
    scope: { preset: 'standard', depth: 2, maxNodes: 30, includeParents: false },
    notify: { kind: 'session', sessionId: 's1' },
    snapshot: { nodes: { [ROOT]: { relation: 'root', title: '根任务' } }, truncated: false },
    pending: [],
    ...overrides,
  };
}

function makeService(initial = []) {
  const records = [...initial];
  const calls = { create: [], update: [], check: [], stop: [], agent: [] };
  return {
    records,
    calls,
    async list() {
      return records;
    },
    async get(id) {
      return records.find((item) => item.id === id) ?? null;
    },
    async createWatch(options) {
      calls.create.push(options);
      return { status: 'ok', watch: fakeWatch() };
    },
    async update(id, patch) {
      calls.update.push({ id, patch });
      const watch = records.find((item) => item.id === id) ?? fakeWatch();
      Object.assign(watch, patch);
      return { status: 'ok', watch };
    },
    async checkRecord(watch) {
      calls.check.push(watch.id);
      return { status: 'ok', watch, diff: { changed: false, changes: [] } };
    },
    async stopWatch(id, opts) {
      calls.stop.push({ id, opts });
      return { status: 'ok', watch: fakeWatch({ id }), purged: opts?.purge === true };
    },
    registerAgent(id, agent) {
      calls.agent.push({ id, agent });
    },
    async markPendingRead() {
      return { status: 'ok' };
    },
  };
}

function ctx() {
  return { get: () => undefined, effect: (fn) => (fn(), () => {}), logger: { warn() {} } };
}

const inv = (args, agent = { id: 's1', session: { id: 's1' } }) => ({ args, exec: { agent } });

test('ticket_watch create：解析链接、默认标准预设、回会话', async () => {
  const service = makeService();
  const tool = ticketWatchToolFor(ctx(), service, { getDshIm: () => undefined });
  const result = await tool.execute(
    { action: 'create', task: `https://www.teambition.com/task/${ROOT}` },
    { agent: { id: 's1', session: { id: 's1' } } },
  );

  assert.equal(result.status, 'ok');
  assert.match(result.text, /已关注/);
  assert.equal(service.calls.create.length, 1);
  assert.equal(service.calls.create[0].rootId, ROOT);
  assert.equal(service.calls.create[0].scope.depth, 2);
  assert.equal(service.calls.create[0].notify.kind, 'session');
});

test('ticket_watch create：同一根任务复用已有监控，不重复创建', async () => {
  const service = makeService([fakeWatch()]);
  const tool = ticketWatchToolFor(ctx(), service, { getDshIm: () => undefined });
  const result = await tool.execute(
    { action: 'create', task: ROOT, intervalMinutes: 15 },
    { agent: { id: 's1', session: { id: 's1' } } },
  );

  assert.equal(result.status, 'ok');
  assert.match(result.text, /已有监控/);
  assert.equal(service.calls.create.length, 0);
  assert.equal(service.calls.update[0].patch.intervalMinutes, 15);
});

test('ticket_watch create：非法 notify 直接拒绝，不创建', async () => {
  const service = makeService();
  const tool = ticketWatchToolFor(ctx(), service, { getDshIm: () => undefined });
  const result = await tool.execute(
    { action: 'create', task: ROOT, notify: 'telegram:xxx' },
    { agent: { id: 's1', session: { id: 's1' } } },
  );
  assert.equal(result.status, 'bad_input');
  assert.match(result.hint, /session/);
  assert.equal(service.calls.create.length, 0);
});

test('ticket_watch channels：没有 dshIm 时明确说明只能用会话', async () => {
  const tool = ticketWatchToolFor(ctx(), makeService(), { getDshIm: () => undefined });
  const result = await tool.execute({ action: 'channels' }, { agent: { id: 's1', session: { id: 's1' } } });
  assert.equal(result.status, 'ok');
  assert.match(result.text, /IM 直投：不可用/);
});

test('ticket_watch stop：默认只停不删', async () => {
  const service = makeService([fakeWatch()]);
  const tool = ticketWatchToolFor(ctx(), service, { getDshIm: () => undefined });
  const result = await tool.execute(
    { action: 'stop', watch: 'w_1234abcd' },
    { agent: { id: 's1', session: { id: 's1' } } },
  );
  assert.equal(result.status, 'ok');
  assert.match(result.text, /已停止/);
  assert.deepEqual(service.calls.stop[0], { id: 'w_1234abcd', opts: { purge: false } });
});

test('ticket_watch：没有 watch 时给出明确提示', async () => {
  const tool = ticketWatchToolFor(ctx(), makeService(), { getDshIm: () => undefined });
  const result = await tool.execute({ action: 'update' }, { agent: { id: 's1', session: { id: 's1' } } });
  assert.equal(result.status, 'bad_input');
  assert.match(result.hint, /w_/);
});

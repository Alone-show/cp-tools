import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWatchStore } from '../../src/tickets/lib/watch/store.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function record(id, rootId = 'a'.repeat(24)) {
  return {
    version: 1,
    id,
    rootId,
    rootTitle: '测试任务',
    active: true,
    createdAt: '2026-11-27T00:00:00.000Z',
    intervalMinutes: 5,
    notify: { kind: 'session', sessionId: 's1' },
  };
}

test('store：save/get/list/remove 往返', async () => {
  const dir = tmpDir('cp-watch-store-');
  const store = createWatchStore({ dir });

  const id = store.newId();
  assert.match(id, /^w_[0-9a-f]{8}$/);
  await store.save(record(id));

  const got = await store.get(id);
  assert.equal(got.rootId, 'a'.repeat(24));
  assert.equal(got.version, 1);

  const list = await store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, id);

  assert.equal(await store.remove(id), true);
  assert.equal(await store.get(id), null);
});

test('store：坏 JSON 被隔离，不影响其它记录', async () => {
  const dir = tmpDir('cp-watch-store-');
  const store = createWatchStore({ dir });
  const id = store.newId();
  await store.save(record(id));

  fs.writeFileSync(path.join(dir, 'w_deadbeef.json'), '{ not-json', { mode: 0o600 });
  const list = await store.list();

  assert.equal(list.length, 1);
  assert.equal(fs.existsSync(path.join(dir, 'w_deadbeef.json')), false);
  const quarantined = fs.readdirSync(dir).filter((name) => name.includes('w_deadbeef.json.corrupt-'));
  assert.equal(quarantined.length, 1);
});

test('store：拒绝非法 id，避免路径穿越', async () => {
  const dir = tmpDir('cp-watch-store-');
  const store = createWatchStore({ dir });
  assert.equal(await store.get('../etc/passwd'), null);
  assert.equal(await store.remove('../../tmp/x'), false);
});

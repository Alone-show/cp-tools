import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  collectAttachments,
  downloadAttachment,
  noteFields,
  parseTaskRef,
  pickFileName,
  readTask,
} from '../../src/tb/task.js';
import { renderTask, ticketTaskToolFor } from '../../src/tickets/lib/task.js';

const ALLOWED_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title',
]);

function walkSchema(node, label, violations) {
  if (!node || typeof node !== 'object') {
    violations.push(`${label} 不是 schema 对象`);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (!ALLOWED_KEYWORDS.has(key)) violations.push(`${label}.${key} 不是支持的 keyword`);
    if (key === 'properties') {
      for (const [prop, child] of Object.entries(value)) walkSchema(child, `${label}.properties.${prop}`, violations);
    } else if (key === 'items') {
      walkSchema(value, `${label}.items`, violations);
    } else if (key === 'oneOf') {
      value.forEach((child, i) => walkSchema(child, `${label}.oneOf[${i}]`, violations));
    }
  }
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseTaskRef：链接/裸 id 认得出，#任务号与垃圾输入明确拒绝', () => {
  assert.deepEqual(parseTaskRef('https://www.teambition.com/task/6afd6e070c25a87c842d29c7'), {
    id: '6afd6e070c25a87c842d29c7',
  });
  assert.deepEqual(parseTaskRef('https://www.teambition.com/task/6AFD6E070C25A87C842D29C7?from=board'), {
    id: '6afd6e070c25a87c842d29c7',
  });
  assert.deepEqual(parseTaskRef('  6afd6e070c25a87c842d29c7 '), { id: '6afd6e070c25a87c842d29c7' });

  const unique = parseTaskRef('#9105');
  assert.equal(unique.error, 'bad_input');
  assert.match(unique.hint, /uniqueId/);
  assert.equal(parseTaskRef('').error, 'bad_input');
  assert.equal(parseTaskRef('https://example.com/task/abc').error, 'bad_input');
});

test('noteFields：从正文抽基础信息，不猜废话', () => {
  const note = [
    '## 基础信息',
    '',
    '- **机型名称**：SPRING2  ',
    '- **SN**：  ',
    '- **系统类别**：A  ',
    '- **OS版本**：CP_SPRING2_A_V1.14_LCD7-10_W1B0_LPDDR_CN_MDM_20241218  ',
    '- **优先级**：P1-紧急  ',
    '',
    '## 背景',
    '随便一句话',
  ].join('\n');
  const fields = noteFields(note);
  assert.equal(fields['机型名称'], 'SPRING2');
  assert.equal(fields['OS版本'], 'CP_SPRING2_A_V1.14_LCD7-10_W1B0_LPDDR_CN_MDM_20241218');
  assert.equal(fields['优先级'], 'P1-紧急');
  assert.equal(fields['SN'], '');
  assert.deepEqual(noteFields('没有基础信息'), {});
});

test('pickFileName：name 自带扩展名优先，ext 脏值不乱补', () => {
  // TB 会把 apk 的 ext 解析成 1、URL 尾巴多出 .apk.1，但 name 是完整的
  assert.equal(pickFileName({ name: 'seeder24_3.4.6_release.apk', ext: '1' }), 'seeder24_3.4.6_release.apk');
  assert.equal(pickFileName({ name: 'logcat1', ext: 'txt' }), 'logcat1.txt');
  assert.equal(pickFileName({ name: 'SPRING2_CAN_Incident_20261118', ext: 'zip' }), 'SPRING2_CAN_Incident_20261118.zip');
  assert.equal(pickFileName({ name: '../../etc/passwd' }), '_.._etc_passwd');
  assert.equal(pickFileName({}, 'abc123'), 'attachment-abc123');
});

test('collectAttachments：跨活动去重，保留首次出现', () => {
  const file = { _id: 'f1', name: 'a.apk', size: 10, url: 'https://x/1' };
  const activities = [
    { action: 'activity.comment', content: { comment: '客户app', files: [file] } },
    { action: 'activity.comment', content: { comment: '再发一次', files: [{ ...file }] } },
    { action: 'activity.comment', content: { attachments: [{ _id: 'f2', name: 'b', ext: 'txt', url: 'https://x/2' }] } },
    { action: 'activity.comment', content: { comment: '无附件' } },
  ];
  const out = collectAttachments(activities);
  assert.deepEqual(
    out.map((item) => item.name),
    ['a.apk', 'b.txt'],
  );
});

test('readTask：评论/时间线/附件分开，评论按上限截断但总数保留', async () => {
  const client = {
    async task() {
      return { _id: 'abc', content: '标题', note: '- **OS版本**：V1' };
    },
    async activities() {
      return [
        { action: 'activity.task.create', created: '2026-01-01T00:00:00Z', creator: { name: '甲' } },
        { action: 'activity.comment', created: '2026-01-02T00:00:00Z', creator: { name: '乙' }, content: { comment: '第一' } },
        { action: 'activity.comment', created: '2026-01-03T00:00:00Z', creator: { name: '丙' }, content: { comment: '第二' } },
        {
          action: 'activity.task.update.taskflowstatus.v2',
          created: '2026-01-04T00:00:00Z',
          creator: { name: '丁' },
          content: { oldTaskflowstatus: '开发中', taskflowstatus: '完成待验证' },
        },
      ];
    },
  };
  const bundle = await readTask({ client, id: 'abc', maxComments: 1 });
  assert.equal(bundle.commentsTotal, 2);
  assert.equal(bundle.comments.length, 1);
  assert.equal(bundle.comments[0].text, '第一');
  assert.equal(bundle.timeline.at(-1).text, '阶段：开发中 → 完成待验证');
  assert.equal(bundle.timeline[0].text, '创建任务');
});

test('downloadAttachment：写盘 + sha256 + 重名不覆盖', async () => {
  const dir = tmpDir('cp-tb-att-');
  const body = Buffer.from('hello-attachment');
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => body });
  const first = await downloadAttachment({ fetchImpl, url: 'https://x/1', name: 'a.txt', dir });
  const second = await downloadAttachment({ fetchImpl, url: 'https://x/1', name: 'a.txt', dir });
  assert.equal(first.path, path.join(dir, 'a.txt'));
  assert.equal(second.path, path.join(dir, 'a-1.txt'));
  assert.equal(fs.readFileSync(first.path, 'utf8'), 'hello-attachment');
  assert.match(first.sha256, /^[0-9a-f]{64}$/);

  await assert.rejects(
    () => downloadAttachment({ fetchImpl: async () => ({ ok: false, status: 403 }), url: 'https://x', name: 'b', dir }),
    /403/,
  );
});

test('renderTask：一眼能看出阶段/基础信息/附件去向', () => {
  const text = renderTask({
    status: 'ok',
    id: 'abc',
    uniqueId: 9105,
    title: 'ITR18627: 示例',
    stage: '完成待验证',
    isDone: false,
    executor: '卜宇林',
    creator: '卓俊源',
    created: '2026-11-18T09:21:11.996Z',
    updated: '2026-11-25T07:01:21.558Z',
    dueDate: '2026-11-25T15:45:00.000Z',
    priority: 0,
    project: '【研发部】CI/CD 发版流程',
    tasklist: '工单',
    fields: { 机型名称: 'SPRING2', OS版本: 'CP_SPRING2_A_V1.14_x' },
    customfields: {},
    note: '## 基础信息',
    subtasks: [],
    comments: [{ at: '2026-11-19T01:51:52.584Z', author: '卓俊源', text: '客户app', files: [] }],
    commentsTotal: 1,
    timeline: [],
    attachments: [
      { name: 'seeder24_3.4.6_release.apk', size: 12292677, downloaded: true, path: '/tmp/seeder24.apk', sha256: 'c55db618' },
    ],
    counts: { comments: 1, attachments: 1, subtasks: 0 },
    notes: [],
  });
  assert.match(text, /^#9105 · ITR18627: 示例/);
  assert.match(text, /阶段：完成待验证/);
  assert.match(text, /机型名称=SPRING2/);
  assert.match(text, /OS版本=CP_SPRING2_A_V1\.14_x/);
  assert.match(text, /已下载 → \/tmp\/seeder24\.apk/);
  assert.match(text, /## 评论（1\/1）/);

  assert.match(renderTask({ status: 'bad_input', hint: '给链接' }), /参数不对/);
  assert.match(renderTask({ status: 'needs_auth', hint: '先 /tickets login' }), /需要刷新 TB 登录态/);
});

test('ticket_task schema 合法，坏输入不打网络', async () => {
  const tool = ticketTaskToolFor({ get: () => undefined });
  const violations = [];
  walkSchema(tool.parameters, 'parameters', violations);
  walkSchema(tool.output.schema, 'output.schema', violations);
  assert.deepEqual(violations, []);
  assert.equal(typeof tool.output.render, 'function');

  const value = await tool.execute({ task: '#9105' }, {});
  assert.equal(value.status, 'bad_input');
  assert.match(value.hint, /ticket_search/);
});

test('ticket_task 无登录态时返回 needs_auth', async () => {
  const dir = tmpDir('cp-tb-auth-');
  const old = process.env.DSH_TBFW_DIR;
  process.env.DSH_TBFW_DIR = dir;
  try {
    const tool = ticketTaskToolFor({ get: () => undefined });
    const value = await tool.execute({ task: 'https://www.teambition.com/task/6afd6e070c25a87c842d29c7' }, {});
    assert.equal(value.status, 'needs_auth');
    assert.match(value.hint, /\/tickets login/);
  } finally {
    if (old === undefined) delete process.env.DSH_TBFW_DIR;
    else process.env.DSH_TBFW_DIR = old;
  }
});

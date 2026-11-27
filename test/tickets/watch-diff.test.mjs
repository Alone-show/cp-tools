import test from 'node:test';
import assert from 'node:assert/strict';

import { diffSnapshots } from '../../src/tickets/lib/watch/diff.js';

function node(id, overrides = {}) {
  return {
    id,
    uniqueId: 100,
    title: `Task ${id}`,
    url: `https://tb/task/${id}`,
    relation: id === 'a' ? 'root' : 'subtask',
    stage: '待测试',
    isDone: false,
    accomplished: '',
    progress: 0,
    executor: '张三',
    dueDate: '',
    priority: 0,
    noteHash: 'n1',
    fields: { 机型名称: 'SPRING2' },
    counts: { comments: 0, attachments: 0, subtasksTotal: 0, subtasksDone: 0, links: 0 },
    subtasks: [],
    links: [],
    comments: { total: 0, recent: [] },
    attachments: [],
    ...overrides,
  };
}

function snapshot(nodes, order = Object.keys(nodes)) {
  return { rootId: 'a', nodes, order, truncated: false, fetchedAt: '2026-11-27T02:00:00.000Z' };
}

test('diff：无变化返回 changed=false', () => {
  const a = snapshot({ a: node('a') });
  const b = snapshot({ a: node('a') });
  const diff = diffSnapshots(a, b);
  assert.equal(diff.changed, false);
  assert.equal(diff.changes.length, 0);
});

test('diff：阶段 / 执行人 / 字段变化', () => {
  const before = snapshot({ a: node('a') });
  const after = snapshot({
    a: node('a', { stage: '处理中', executor: '李四', fields: { 机型名称: 'SPRING2', 客户ID: 'CP' } }),
  });
  const diff = diffSnapshots(before, after);
  assert.equal(diff.changed, true);
  const kinds = diff.changes.map((item) => item.kind);
  assert.ok(kinds.includes('stage'));
  assert.ok(kinds.includes('executor'));
  assert.ok(kinds.includes('field'));
  const stage = diff.changes.find((item) => item.kind === 'stage');
  assert.equal(stage.before, '待测试');
  assert.equal(stage.after, '处理中');
});

test('diff：基线 0 条评论时，第一条新评论也要报', () => {
  const before = snapshot({ a: node('a') });
  const after = snapshot({
    a: node('a', {
      counts: { comments: 1, attachments: 0, subtasksTotal: 0, subtasksDone: 0, links: 0 },
      comments: { total: 1, recent: [{ id: 'c1', at: '2026-11-27T02:00:00Z', author: '王五', text: '已复现', hash: 'h1', files: [] }] },
    }),
  });
  const diff = diffSnapshots(before, after);
  const comment = diff.changes.find((item) => item.kind === 'comment_added');
  assert.ok(comment, '应报告第一条评论');
  assert.equal(comment.author, '王五');
  assert.match(comment.snippet, /已复现/);
});

test('diff：评论编辑与评论减少', () => {
  const base = node('a', {
    counts: { comments: 1, attachments: 0, subtasksTotal: 0, subtasksDone: 0, links: 0 },
    comments: { total: 1, recent: [{ id: 'c1', at: '2026-11-27T02:00:00Z', author: '王五', text: '旧内容', hash: 'h1', files: [] }] },
  });
  const edited = snapshot({
    a: { ...base, comments: { total: 1, recent: [{ ...base.comments.recent[0], text: '新内容', hash: 'h2' }] } },
  });
  const diff = diffSnapshots(snapshot({ a: base }), edited);
  assert.ok(diff.changes.some((item) => item.kind === 'comment_edited'));

  const deleted = snapshot({
    a: { ...base, counts: { ...base.counts, comments: 0 }, comments: { total: 0, recent: [] } },
  });
  const diff2 = diffSnapshots(snapshot({ a: base }), deleted);
  assert.ok(diff2.changes.some((item) => item.kind === 'comment_deleted'));
});

test('diff：子任务完成 / 新增 / 移除 / 进度', () => {
  const base = node('a', {
    counts: { comments: 0, attachments: 0, subtasksTotal: 2, subtasksDone: 0, links: 0 },
    subtasks: [
      { id: 's1', title: '复现', isDone: false, stage: '开发中' },
      { id: 's2', title: '修复', isDone: false, stage: '待处理' },
    ],
  });
  const after = snapshot({
    a: {
      ...base,
      counts: { ...base.counts, subtasksDone: 1, subtasksTotal: 3 },
      subtasks: [
        { id: 's1', title: '复现', isDone: true, stage: '已完成' },
        { id: 's3', title: '验证', isDone: false, stage: '待处理' },
      ],
    },
  });
  const diff = diffSnapshots(snapshot({ a: base }), after);
  const kinds = diff.changes.map((item) => item.kind);
  assert.ok(kinds.includes('subtask_status'));
  assert.ok(kinds.includes('subtask_added'));
  assert.ok(kinds.includes('subtask_removed'));
  assert.ok(kinds.includes('subtask_progress'));
});

test('diff：关联新增 / 移除与节点增删', () => {
  const before = snapshot({
    a: node('a', { links: [{ id: 'b', type: 'task', title: 'B' }], counts: { comments: 0, attachments: 0, subtasksTotal: 0, subtasksDone: 0, links: 1 } }),
    b: node('b'),
  });
  const after = snapshot({
    a: node('a', { links: [{ id: 'c', type: 'task', title: 'C' }], counts: { comments: 0, attachments: 0, subtasksTotal: 0, subtasksDone: 0, links: 1 } }),
    c: node('c', { relation: 'link' }),
  });
  const diff = diffSnapshots(before, after);
  const kinds = diff.changes.map((item) => item.kind);
  assert.ok(kinds.includes('link_added'));
  assert.ok(kinds.includes('link_removed'));
  assert.ok(kinds.includes('node_added'));
  assert.ok(kinds.includes('node_removed'));
});

test('diff：附件新增', () => {
  const before = snapshot({ a: node('a') });
  const after = snapshot({
    a: node('a', {
      counts: { comments: 0, attachments: 1, subtasksTotal: 0, subtasksDone: 0, links: 0 },
      attachments: [{ id: 'f1', name: 'log.zip', size: 10 }],
    }),
  });
  const diff = diffSnapshots(before, after);
  assert.ok(diff.changes.some((item) => item.kind === 'attachment_added'));
});

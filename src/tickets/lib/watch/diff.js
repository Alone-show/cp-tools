/**
 * 工单监控：两次快照的差异。
 *
 * 输出扁平的 change 列表，交给 render.js 分组展示；这里只判断「变了什么」，
 * 不负责排版，也不访问网络。
 */
const FIELD_IGNORE = new Set([
  '实际工时（含子任务）',
  '计划工时（含子任务）',
  '实际工时',
  '计划工时',
  '工时',
  '剩余工时',
]);

const MAX_COMMENT_ITEMS = 10;
const MAX_FIELD_ITEMS = 8;

function commentMap(comments) {
  const map = new Map();
  for (const item of comments?.recent ?? []) map.set(item.id, item);
  return map;
}

function subtaskMap(subtasks) {
  const map = new Map();
  for (const item of subtasks ?? []) map.set(item.id, item);
  return map;
}

function linkMap(links) {
  const map = new Map();
  for (const item of links ?? []) map.set(item.id, item);
  return map;
}

function labelOfSubtask(subtask) {
  return subtask?.title || subtask?.id || '（未命名子任务）';
}

function makeChange(node, kind, label, extra = {}) {
  return {
    nodeId: node.id,
    uniqueId: node.uniqueId ?? null,
    title: node.title ?? '',
    url: node.url ?? '',
    relation: node.relation ?? '',
    kind,
    label,
    ...extra,
  };
}

function diffNode(prev, next, changes) {
  const node = next;
  if (prev.title !== next.title) {
    changes.push(makeChange(node, 'title', '标题', { before: prev.title, after: next.title }));
  }
  if (prev.stage !== next.stage) {
    changes.push(makeChange(node, 'stage', '阶段', { before: prev.stage || '（空）', after: next.stage || '（空）' }));
  }
  if (prev.isDone !== next.isDone) {
    changes.push(
      makeChange(node, 'done', '完成状态', {
        before: prev.isDone ? '已完成' : '未完成',
        after: next.isDone ? '已完成' : '未完成',
        at: next.accomplished || '',
      }),
    );
  }
  if ((prev.progress || 0) !== (next.progress || 0)) {
    changes.push(makeChange(node, 'progress', '进度', { before: `${prev.progress || 0}%`, after: `${next.progress || 0}%` }));
  }
  if ((prev.executor || '') !== (next.executor || '')) {
    changes.push(
      makeChange(node, 'executor', '执行人', { before: prev.executor || '未指派', after: next.executor || '未指派' }),
    );
  }
  if ((prev.dueDate || '') !== (next.dueDate || '')) {
    changes.push(makeChange(node, 'dueDate', '截止时间', { before: prev.dueDate || '（空）', after: next.dueDate || '（空）' }));
  }
  if ((prev.priority || 0) !== (next.priority || 0)) {
    changes.push(makeChange(node, 'priority', '优先级', { before: prev.priority || 0, after: next.priority || 0 }));
  }

  diffComments(prev, next, changes);
  diffAttachments(prev, next, changes);
  diffSubtasks(prev, next, changes);
  diffLinks(prev, next, changes);
  diffFields(prev, next, changes);

  if ((prev.noteHash || '') !== (next.noteHash || '')) {
    changes.push(makeChange(node, 'note', '正文', { before: '有更新', after: '已修改' }));
  }
}

function diffComments(prev, next, changes) {
  const before = commentMap(prev.comments);
  const after = commentMap(next.comments);
  const newItems = [];
  let edited = 0;
  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) {
      newItems.push(item);
      continue;
    }
    if (old.hash !== item.hash) edited += 1;
  }
  for (const item of newItems.slice(0, MAX_COMMENT_ITEMS)) {
    changes.push(
      makeChange(next, 'comment_added', `新评论${item.author ? ` · ${item.author}` : ''}`, {
        at: item.at,
        author: item.author,
        snippet: String(item.text ?? '').replace(/\s+/g, ' ').slice(0, 160),
        before: '',
        after: item.text ?? '',
      }),
    );
  }
  if (newItems.length > MAX_COMMENT_ITEMS) {
    changes.push(makeChange(next, 'comment_more', `还有 ${newItems.length - MAX_COMMENT_ITEMS} 条新评论`, {}));
  }
  if (edited > 0) {
    changes.push(makeChange(next, 'comment_edited', `评论有编辑（${edited} 条）`, {}));
  }

  // 只有总条数减少才认定删除；窗口淘汰不算删除。
  const prevTotal = Number(prev.comments?.total ?? 0);
  const nextTotal = Number(next.comments?.total ?? 0);
  if (nextTotal < prevTotal) {
    changes.push(makeChange(next, 'comment_deleted', '评论减少', { before: prevTotal, after: nextTotal }));
  }
}

function diffAttachments(prev, next, changes) {
  const before = new Set((prev.attachments ?? []).map((item) => item.id || item.name));
  const added = (next.attachments ?? []).filter((item) => !before.has(item.id || item.name));
  for (const file of added.slice(0, MAX_COMMENT_ITEMS)) {
    changes.push(makeChange(next, 'attachment_added', `新附件：${file.name || '未命名'}`, {}));
  }
  const prevCount = Number(prev.counts?.attachments ?? 0);
  const nextCount = Number(next.counts?.attachments ?? 0);
  if (nextCount > prevCount && added.length === 0) {
    changes.push(makeChange(next, 'attachment_more', `附件数 +${nextCount - prevCount}`, {}));
  }
}

function diffSubtasks(prev, next, changes) {
  const before = subtaskMap(prev.subtasks);
  const after = subtaskMap(next.subtasks);

  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) {
      changes.push(makeChange(next, 'subtask_added', `新增子任务：${labelOfSubtask(item)}`, {}));
      continue;
    }
    if ((old.isDone !== item.isDone) || (old.stage || '') !== (item.stage || '')) {
      changes.push(
        makeChange(next, 'subtask_status', `子任务「${labelOfSubtask(item)}」`, {
          before: `${old.isDone ? '已完成' : old.stage || '未完成'}`,
          after: `${item.isDone ? '已完成' : item.stage || '未完成'}`,
          at: item.updated || '',
        }),
      );
    }
  }
  for (const [id, item] of before) {
    if (!after.has(id)) changes.push(makeChange(next, 'subtask_removed', `子任务移除：${labelOfSubtask(item)}`, {}));
  }

  const prevDone = Number(prev.counts?.subtasksDone ?? 0);
  const nextDone = Number(next.counts?.subtasksDone ?? 0);
  const prevTotal = Number(prev.counts?.subtasksTotal ?? 0);
  const nextTotal = Number(next.counts?.subtasksTotal ?? 0);
  if ((prevDone !== nextDone || prevTotal !== nextTotal) && after.size > 0) {
    changes.push(
      makeChange(next, 'subtask_progress', '子任务进度', { before: `${prevDone}/${prevTotal}`, after: `${nextDone}/${nextTotal}` }),
    );
  }
}

function diffLinks(prev, next, changes) {
  const before = linkMap(prev.links);
  const after = linkMap(next.links);
  for (const [id, item] of after) {
    if (before.has(id)) continue;
    changes.push(makeChange(next, 'link_added', `新增关联：${item.title || id}`, { at: '' }));
  }
  for (const [id, item] of before) {
    if (after.has(id)) continue;
    changes.push(makeChange(next, 'link_removed', `关联移除：${item.title || id}`, {}));
  }
}

function diffFields(prev, next, changes) {
  const keys = new Set([...Object.keys(prev.fields ?? {}), ...Object.keys(next.fields ?? {})]);
  let shown = 0;
  for (const key of [...keys].sort()) {
    if (FIELD_IGNORE.has(key)) continue;
    const before = prev.fields?.[key] ?? '';
    const after = next.fields?.[key] ?? '';
    if (before === after) continue;
    if (shown >= MAX_FIELD_ITEMS) {
      changes.push(makeChange(next, 'field_more', '还有字段变化未列出', {}));
      break;
    }
    shown += 1;
    changes.push(makeChange(next, 'field', `字段：${key}`, { before: before || '（空）', after: after || '（空）' }));
  }
}

/**
 * @param {object} prev 上一次快照
 * @param {object} next 本次快照
 * @returns {{changed:boolean, changes:Array, addedNodes:Array, removedNodes:Array, truncated:boolean, fetchedAt:string}}
 */
export function diffSnapshots(prev, next) {
  const changes = [];
  const addedNodes = [];
  const removedNodes = [];
  if (!prev) {
    return { changed: false, changes, addedNodes, removedNodes, truncated: next?.truncated === true, fetchedAt: next?.fetchedAt ?? '' };
  }

  const prevIds = new Set(Object.keys(prev.nodes ?? {}));
  const nextIds = new Set(Object.keys(next.nodes ?? {}));

  for (const id of next.order ?? Object.keys(next.nodes)) {
    const node = next.nodes[id];
    if (!node) continue;
    if (!prevIds.has(id)) {
      addedNodes.push({ id: node.id, uniqueId: node.uniqueId ?? null, title: node.title ?? '', relation: node.relation ?? '' });
      changes.push(makeChange(node, 'node_added', `新增${node.relation === 'subtask' ? '子任务' : '关联'}：${node.title || id}`, {}));
    }
  }
  for (const id of prev.order ?? Object.keys(prev.nodes)) {
    const node = prev.nodes[id];
    if (!node) continue;
    if (!nextIds.has(id)) {
      removedNodes.push({ id: node.id, uniqueId: node.uniqueId ?? null, title: node.title ?? '', relation: node.relation ?? '' });
      changes.push(makeChange(node, 'node_removed', `已移除：${node.title || id}`, {}));
    }
  }

  for (const id of next.order ?? Object.keys(next.nodes)) {
    const before = prev.nodes[id];
    const after = next.nodes[id];
    if (!before || !after) continue;
    if (before.missing === true && after.missing === true) continue;
    if (after.missing === true) {
      changes.push(makeChange(after, 'node_missing', '任务已删除或无权访问', {}));
      continue;
    }
    if (before.missing === true) {
      changes.push(makeChange(after, 'node_back', '任务恢复可见', {}));
      continue;
    }
    diffNode(before, after, changes);
  }

  return {
    changed: changes.length > 0,
    changes,
    addedNodes,
    removedNodes,
    truncated: next.truncated === true,
    fetchedAt: next.fetchedAt ?? '',
  };
}

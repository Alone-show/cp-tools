/**
 * 工单监控：快照与递归图。
 *
 * 从根任务出发，按「子任务 / 关联任务」两条边做有界 BFS：
 *   - 按任务 id 去重，环不会死循环；
 *   - depth / maxNodes 双上限，超限记 truncated；
 *   - 已监控过的节点走「便宜路径」：只抓 task detail，counts/updated 变了才深抓
 *     activities / subtasks / objectlinks。
 *
 * 快照只存展示与 diff 需要的字段，不存整份 TB 原始对象。
 */
import crypto from 'node:crypto';
import { normalizeTask } from '../../../tb/live.js';
import { parseActivities } from '../../../tb/task.js';

export const PRESETS = {
  quick: { depth: 1, maxNodes: 12 },
  standard: { depth: 2, maxNodes: 30 },
  full: { depth: 3, maxNodes: 60 },
};

const TASK_ID_RE = /^[0-9a-f]{24}$/i;
const COMMENT_WINDOW = 200;
const COMMENT_TEXT_MAX = 500;

export function textHash(value) {
  return crypto.createHash('sha1').update(String(value ?? '')).digest('hex');
}

export function commentHash(comment) {
  const files = (comment?.files ?? []).map((file) => file.fileId ?? file.name ?? '').join(',');
  return textHash(`${comment?.at ?? ''}\n${comment?.author ?? ''}\n${comment?.text ?? ''}\n${files}`);
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** preset + 单字段覆盖 → 生效的作用域。 */
export function resolveScope({ preset = 'standard', depth, maxNodes, includeParents = false } = {}) {
  const base = PRESETS[String(preset)] ?? PRESETS.standard;
  return {
    preset: PRESETS[String(preset)] ? String(preset) : 'standard',
    depth: clampInt(depth, 0, 3, base.depth),
    maxNodes: clampInt(maxNodes, 1, 80, base.maxNodes),
    includeParents: includeParents === true,
  };
}

function fieldText(value) {
  if (Array.isArray(value)) return value.map((item) => fieldText(item)).filter(Boolean).join('、');
  if (value && typeof value === 'object') return String(value.title ?? value.name ?? '');
  return String(value ?? '');
}

function normalizeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    const text = fieldText(value);
    if (text !== '') out[key] = text;
  }
  return out;
}

function normalizeSubtasks(items) {
  return (items ?? [])
    .map((item) => ({
      id: String(item?._id ?? item?.id ?? ''),
      title: String(item?.content ?? item?.title ?? '').trim(),
      isDone: item?.isDone === true,
      stage: item?.taskflowstatus?.name ?? item?.stage?.name ?? '',
      updated: item?.updated ?? '',
    }))
    .filter((item) => item.id !== '');
}

function normalizeLinks(items) {
  const seen = new Set();
  const out = [];
  for (const item of items ?? []) {
    const id = String(item?._linkedId ?? item?.linked?._id ?? item?.id ?? '');
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      type: String(item?.linkedType ?? 'task'),
      title: String(item?.title ?? item?.linked?.content ?? '').trim(),
    });
  }
  return out;
}

function normalizeComments(comments) {
  const recent = (comments ?? []).slice(-COMMENT_WINDOW).map((comment) => {
    const hash = commentHash(comment);
    return {
      // TB 正常有 _id；缺失时退回 hash，避免每秒都被当成新评论。
      id: String(comment?.id ?? '') || hash,
      at: comment?.at ?? '',
      author: comment?.author ?? '',
      text: String(comment?.text ?? '').slice(0, COMMENT_TEXT_MAX),
      hash,
      files: (comment?.files ?? []).map((file) => file?.name ?? '').filter(Boolean),
    };
  });
  return { total: (comments ?? []).length, recent };
}

function normalizeAttachments(attachments) {
  return (attachments ?? []).map((file) => ({
    id: String(file?.fileId ?? file?.name ?? ''),
    name: String(file?.name ?? ''),
    size: Number(file?.size ?? 0) || 0,
  }));
}

function missingNode(id, relation, depth, prev) {
  return {
    ...(prev ?? {}),
    id,
    relation,
    depth,
    missing: true,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * 抓一个节点。深抓失败时保留上一版明细，避免把临时 500 误判成「节点消失」。
 * 404 明确标记 missing，交由 diff 报「已删除/无权访问」。
 */
async function buildNode({ client, id, relation, depth, prev, now }) {
  let raw;
  try {
    raw = await client.task(id);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/->\s*404|not found/i.test(message)) return missingNode(id, relation, depth, prev);
    throw error;
  }

  let defs = {};
  try {
    defs = await client.defs(raw._projectId);
  } catch {
    defs = {};
  }
  const view = normalizeTask(raw, defs);
  const counts = {
    comments: Number(raw.commentsCount ?? 0) || 0,
    attachments: Number(raw.attachmentsCount ?? 0) || 0,
    subtasksTotal: Number(view.subtaskCount?.total ?? raw.subtaskCount?.total ?? 0) || 0,
    subtasksDone: Number(view.subtaskCount?.done ?? raw.subtaskCount?.done ?? 0) || 0,
    links: Number(raw.objectlinksCount ?? 0) || 0,
  };

  const first = !prev || prev.missing === true;
  const updatedChanged = first || prev.updated !== view.updated;
  const countsChanged =
    first ||
    prev.counts?.comments !== counts.comments ||
    prev.counts?.attachments !== counts.attachments ||
    prev.counts?.subtasksTotal !== counts.subtasksTotal ||
    prev.counts?.subtasksDone !== counts.subtasksDone ||
    prev.counts?.links !== counts.links;

  let comments = prev?.comments ?? { total: 0, recent: [] };
  let attachments = prev?.attachments ?? [];
  let subtasks = prev?.subtasks ?? [];
  let links = prev?.links ?? [];

  if (updatedChanged || countsChanged) {
    const keepPrev = (error) => {
      if (first) throw error;
      return null;
    };
    const [activities, subtaskItems, linkItems] = await Promise.all([
      client.activities(id).catch(keepPrev),
      countsChanged || first ? client.subtasks(id).catch(keepPrev) : Promise.resolve(null),
      countsChanged || first ? client.objectlinks(id).catch(keepPrev) : Promise.resolve(null),
    ]);
    if (activities) {
      const parsed = parseActivities(activities);
      comments = normalizeComments(parsed.comments);
      attachments = normalizeAttachments(
        parsed.comments.flatMap((comment) => comment.files ?? []),
      );
    }
    if (subtaskItems) subtasks = normalizeSubtasks(subtaskItems);
    if (linkItems) links = normalizeLinks(linkItems);
  }

  return {
    id: view.id,
    uniqueId: view.uniqueId ?? null,
    title: view.title,
    url: view.url,
    relation,
    depth,
    stage: view.stage,
    isDone: view.isDone === true,
    accomplished: view.accomplished ?? '',
    updated: view.updated ?? '',
    created: view.created ?? '',
    executor: view.executor ?? '',
    dueDate: raw.dueDate ?? '',
    priority: Number(raw.priority) || 0,
    progress: Number(raw.progress) || 0,
    parentId: String(view.parentId ?? ''),
    fields: normalizeFields(view.fields),
    noteHash: textHash(view.note ?? ''),
    counts,
    subtasks,
    links,
    comments,
    attachments,
    fetchedAt: new Date(now).toISOString(),
  };
}

/**
 * 生成一次监控快照。
 *
 * @param {object} input
 * @param {object} input.client createTbClient 返回值
 * @param {string} input.rootId 24 位任务 id
 * @param {object|null} [input.prev] 上一次快照（用于便宜路径与父节点）
 * @param {object} [input.scope] resolveScope 结果
 * @param {number} [input.now]
 */
export async function collectSnapshot({ client, rootId, prev = null, scope, now = Date.now() }) {
  const activeScope = scope ?? resolveScope();
  const nodes = {};
  const order = [];
  const queue = [{ id: rootId, relation: 'root', depth: 0 }];
  const seen = new Set();
  let truncated = false;

  while (queue.length > 0) {
    if (order.length >= activeScope.maxNodes) {
      truncated = true;
      break;
    }
    const item = queue.shift();
    if (seen.has(item.id)) continue;
    seen.add(item.id);

    const prevNode = prev?.nodes?.[item.id] ?? null;
    const node = await buildNode({
      client,
      id: item.id,
      relation: item.relation,
      depth: item.depth,
      prev: prevNode,
      now,
    });
    nodes[item.id] = node;
    order.push(item.id);

    if (node.missing === true) continue;
    if (item.depth >= activeScope.depth) continue;

    for (const subtask of node.subtasks ?? []) {
      if (!seen.has(subtask.id)) queue.push({ id: subtask.id, relation: 'subtask', depth: item.depth + 1 });
    }
    for (const link of node.links ?? []) {
      if (link.type !== 'task' || link.id === '') continue;
      if (!seen.has(link.id)) queue.push({ id: link.id, relation: 'link', depth: item.depth + 1 });
    }
  }

  if (queue.length > 0) truncated = true;

  // 父任务只作为上下文，不向上递归；默认关闭。
  const rootNode = nodes[rootId];
  if (
    activeScope.includeParents &&
    rootNode?.parentId &&
    TASK_ID_RE.test(rootNode.parentId) &&
    !nodes[rootNode.parentId] &&
    order.length < activeScope.maxNodes
  ) {
    nodes[rootNode.parentId] = await buildNode({
      client,
      id: rootNode.parentId,
      relation: 'parent',
      depth: 0,
      prev: prev?.nodes?.[rootNode.parentId] ?? null,
      now,
    });
    order.push(rootNode.parentId);
  }

  return {
    rootId,
    nodes,
    order,
    scope: activeScope,
    truncated,
    rootMissing: rootNode?.missing === true,
    fetchedAt: new Date(now).toISOString(),
  };
}

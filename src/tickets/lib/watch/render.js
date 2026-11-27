/**
 * 工单监控：工具结果与通知文本的中文渲染。
 *
 * 通知要能直接进 IM，所以只用纯文本 + 轻量符号；不依赖客户端 Markdown。
 */
const TZ = 'Asia/Shanghai';
const MAX_NOTICE_ITEMS = 30;
const MAX_NODE_ITEMS = 10;

export function fmtTime(iso) {
  const ts = Date.parse(iso ?? '');
  if (!Number.isFinite(ts)) return String(iso ?? '');
  try {
    return new Date(ts).toLocaleString('sv-SE', { timeZone: TZ, hour12: false }).replace(/:\d{2}$/, '');
  } catch {
    return new Date(ts).toISOString();
  }
}

function relationLabel(relation) {
  return { root: '本任务', subtask: '子任务', link: '关联任务', parent: '父任务' }[relation] || '任务';
}

function short(text, max = 80) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function nodeTitle(change) {
  const badge = change.uniqueId ? `#${change.uniqueId} ` : '';
  return `${badge}${change.title || change.nodeId}`;
}

function changeLine(change) {
  switch (change.kind) {
    case 'stage':
      return `阶段：${change.before} → ${change.after}`;
    case 'done':
      return `完成状态：${change.before} → ${change.after}`;
    case 'progress':
      return `进度：${change.before} → ${change.after}`;
    case 'executor':
      return `执行人：${change.before} → ${change.after}`;
    case 'dueDate':
      return `截止时间：${fmtTime(change.before)} → ${fmtTime(change.after)}`;
    case 'priority':
      return `优先级：${change.before} → ${change.after}`;
    case 'title':
      return `标题：${short(change.before)} → ${short(change.after)}`;
    case 'note':
      return '正文有更新';
    case 'field':
      return `${change.label}：${short(change.before)} → ${short(change.after)}`;
    case 'field_more':
      return change.label;
    case 'comment_added': {
      const who = change.author ? ` ${change.author}` : '';
      const body = change.snippet ? `：${change.snippet}` : '（只发了附件）';
      return `新评论${who}${body}`;
    }
    case 'comment_edited':
      return change.label;
    case 'comment_deleted':
      return `评论减少：${change.before} → ${change.after}`;
    case 'comment_more':
      return change.label;
    case 'attachment_added':
      return change.label;
    case 'attachment_more':
      return change.label;
    case 'subtask_added':
    case 'subtask_removed':
      return change.label;
    case 'subtask_status':
      return `${change.label}：${change.before || '未完成'} → ${change.after || '未完成'}`;
    case 'subtask_progress':
      return `子任务进度：${change.before} → ${change.after}`;
    case 'link_added':
    case 'link_removed':
      return change.label;
    case 'node_added':
    case 'node_removed':
    case 'node_missing':
    case 'node_back':
      return change.label;
    default:
      return change.label || change.kind;
  }
}

function groupChanges(changes) {
  const groups = new Map();
  for (const change of changes ?? []) {
    const key = change.nodeId;
    if (!groups.has(key)) groups.set(key, { head: change, items: [] });
    groups.get(key).items.push(change);
  }
  return [...groups.values()];
}

/**
 * 通知正文（会话/IM 共用）。
 * @param {object} diff diffSnapshots 结果
 * @param {object} watch watch 记录
 */
export function renderNotice(diff, watch) {
  const lines = [];
  const root = watch?.rootUniqueId ? `#${watch.rootUniqueId} ` : '';
  lines.push(`【工单监控】${root}${watch?.rootTitle || watch?.rootId || ''}`.trim());
  if (watch?.rootUrl) lines.push(watch.rootUrl);
  lines.push('');

  const groups = groupChanges(diff?.changes ?? []);
  let shown = 0;
  for (const group of groups) {
    if (shown >= MAX_NOTICE_ITEMS) break;
    const relation = relationLabel(group.head.relation);
    lines.push(`● ${relation}${group.head.relation === 'root' ? '' : `：${nodeTitle(group.head)}`}`);
    let perNode = 0;
    for (const change of group.items) {
      if (shown >= MAX_NOTICE_ITEMS || perNode >= MAX_NODE_ITEMS) break;
      const at = change.at ? `（${fmtTime(change.at)}）` : '';
      lines.push(`  ${changeLine(change)}${at}`);
      shown += 1;
      perNode += 1;
    }
    if (group.items.length > perNode) lines.push(`  …还有 ${group.items.length - perNode} 处`);
    lines.push('');
  }

  const total = (diff?.changes ?? []).length;
  lines.push(`共 ${total} 处变化${diff?.truncated ? '（监控范围已达节点上限，部分关联未展开）' : ''}`);
  if (watch?.intervalMinutes) lines.push(`每 ${watch.intervalMinutes} 分钟检查一次`);
  return lines.join('\n').trim();
}

/** 创建成功后的工具输出。 */
export function renderCreated(watch) {
  const scope = watch.scope ?? {};
  const nodes = Object.keys(watch.snapshot?.nodes ?? {}).length;
  const byRelation = { root: 0, subtask: 0, link: 0, parent: 0 };
  for (const node of Object.values(watch.snapshot?.nodes ?? {})) {
    if (node?.relation in byRelation) byRelation[node.relation] += 1;
  }
  const bits = [`本任务 1`];
  if (byRelation.subtask) bits.push(`子任务 ${byRelation.subtask}`);
  if (byRelation.link) bits.push(`关联 ${byRelation.link}`);
  if (byRelation.parent) bits.push(`父任务 ${byRelation.parent}`);

  return [
    `已关注 ${watch.rootUniqueId ? `#${watch.rootUniqueId} ` : ''}${watch.rootTitle || watch.rootId}`,
    watch.rootUrl,
    `监控范围：${bits.join(' + ')}（共 ${nodes} 个节点，深度 ${scope.depth}${watch.snapshot?.truncated ? '，已达上限' : ''}）`,
    `通知：${watch.notify?.kind === 'im' ? `IM ${watch.notify.botId}/${watch.notify.targetId}` : '本会话'}`,
    `频率：每 ${watch.intervalMinutes} 分钟；watch id：${watch.id}`,
    '有变化会在这个会话里提醒；没有变化不会打扰你。',
  ].join('\n');
}

/** list 动作的输出。 */
export function renderList(records) {
  if (!records?.length) return '当前没有工单监控。用 ticket_watch create 加一个。';
  const lines = [`共 ${records.length} 个监控：`];
  let index = 0;
  for (const watch of records) {
    index += 1;
    const state = watch.active === false ? '已停止' : watch.status === 'needs_auth' ? '待登录' : watch.status === 'error' ? '异常' : '进行中';
    const unread = (watch.pending ?? []).filter((item) => item.read !== true).length;
    lines.push('');
    lines.push(`${index}. ${watch.id} · ${state}${watch.rootUniqueId ? ` · #${watch.rootUniqueId}` : ''} ${watch.rootTitle || watch.rootId}`);
    lines.push(
      `   节点 ${Object.keys(watch.snapshot?.nodes ?? {}).length}；每 ${watch.intervalMinutes} 分钟；上次 ${fmtTime(watch.lastCheckedAt) || '—'}；下次 ${fmtTime(watch.nextCheckAt) || '—'}`,
    );
    if (watch.error?.message) lines.push(`   最近错误：${short(watch.error.message, 100)}`);
    if (unread > 0) lines.push(`   未读通知：${unread} 条（ticket_watch check 可取回正文）`);
  }
  return lines.join('\n');
}

/** 手动 check 的输出：把 diff 直接返回，不重复长正文。 */
export function renderDiff(diff, watch) {
  if (!diff?.changed) {
    return `暂无变化（${watch?.rootUniqueId ? `#${watch.rootUniqueId} ` : ''}${watch?.rootTitle || ''}；检查于 ${fmtTime(new Date().toISOString())}）`;
  }
  const lines = [renderNotice(diff, watch), ''];
  const pending = (watch?.pending ?? []).filter((item) => item.read !== true);
  if (pending.length) {
    lines.push(`另有 ${pending.length} 条未读通知：`);
    for (const item of pending.slice(0, 3)) lines.push(`- ${fmtTime(item.at)} ${item.summary}`);
    lines.push('（read 后可清空）');
  }
  return lines.join('\n').trim();
}

/** channels 动作的输出。 */
export function renderChannels({ imAvailable, bots = [], sessionId }) {
  const lines = [];
  lines.push(`当前会话：${sessionId || '未知'}（默认通知到这里）`);
  if (!imAvailable) {
    lines.push('IM 直投：不可用（当前 Host 没有可用的 dshIm 服务或没有配置机器人）');
    lines.push('仍然可以使用默认的会话通知；配好 IM 后再用 notify="im:<botId>/<targetId>"。');
    return lines.join('\n');
  }
  lines.push('IM 直投可用，已配置的机器人/目标：');
  if (!bots.length) lines.push('- （没有机器人）');
  for (const bot of bots) {
    lines.push(`- ${bot.botId}${bot.channel ? `（${bot.channel}）` : ''}`);
    const targets = bot.targets ?? [];
    if (!targets.length) lines.push('  - （没有保存的投递目标）');
    for (const target of targets) {
      lines.push(`  - ${target.targetId}${target.name ? ` · ${target.name}` : ''}${target.kind ? `（${target.kind}）` : ''}`);
    }
  }
  lines.push('用法：ticket_watch update watch=<id> notify="im:<botId>/<targetId>"');
  return lines.join('\n');
}

/** 通用单行/短文本渲染（错误、停止等）。 */
export function renderSimple(value) {
  if (!value || typeof value !== 'object') return String(value ?? '');
  if (value.status === 'bad_input') return `参数不对：${value.hint ?? value.message ?? ''}`;
  if (value.status === 'needs_auth') return `需要刷新 TB 登录态：${value.hint ?? '先 /tickets login，再重试。'}`;
  if (value.status === 'not_found') return `没找到：${value.hint ?? value.message ?? ''}`;
  if (value.status === 'error') return `失败：${value.message ?? ''}`;
  return value.text ?? JSON.stringify(value, null, 2);
}

/** followup 的折叠摘要上限，对齐 DSH boundContextSummary（120 字）。 */
export function boundSummary(text, max = 120) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

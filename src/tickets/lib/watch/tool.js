/**
 * `ticket_watch`：工单本任务/子任务/关联任务的状态、进展、评论监控。
 *
 * 读 TB 走 ticket 的登录态与 client；写只写本地 `~/.dsh/cp-tools/watch/`，
 * 不回写 TB、不生成固件链接。
 */
import { tokenDir } from '../../../tb/auth.js';
import { parseTaskRef } from '../../../tb/task.js';
import { resolveScope } from './graph.js';
import {
  renderChannels,
  renderCreated,
  renderDiff,
  renderList,
  renderSimple,
} from './render.js';

const NOTIFY_RE = /^im:([A-Za-z0-9_.-]{1,128})\/([A-Za-z0-9_.:@-]{1,128})$/;

function clampMinutes(value, fallback = 5) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(1440, Math.trunc(n)));
}

function sessionIdOf(agent) {
  return String(agent?.session?.id ?? agent?.id ?? '');
}

function errorResult(status, hint, extra = {}) {
  return { status, hint, ...extra };
}

/**
 * @param {object} ctx Cordis ctx
 * @param {object} service createWatchService 返回值
 * @param {{getDshIm?:Function}} [deps]
 */
export function ticketWatchToolFor(ctx, service, { getDshIm = () => undefined } = {}) {
  async function parseNotify(raw, agent) {
    const text = String(raw ?? '').trim();
    const sessionId = sessionIdOf(agent);
    if (text === '' || text === 'session') return { kind: 'session', sessionId };
    const match = NOTIFY_RE.exec(text);
    if (!match) {
      return { error: 'notify 只接受 "session" 或 "im:<botId>/<targetId>"。先用 action=channels 看可选目标。' };
    }
    const [, botId, targetId] = match;
    const im = getDshIm();
    if (!im || typeof im.send !== 'function') {
      return { error: '当前 Host 没有可用的 dshIm 服务，先用默认的 session 通知。' };
    }
    if (typeof im.listTargets === 'function') {
      try {
        const targets = await im.listTargets(botId);
        if (Array.isArray(targets) && targets.length > 0 && !targets.some((item) => item.targetId === targetId)) {
          return { error: `机器人 ${botId} 下没有目标 ${targetId}；用 action=channels 查看已保存目标。` };
        }
      } catch {
        /* 查询失败不拦创建，真正发送时再报错 */
      }
    }
    return { kind: 'im', botId, targetId, sessionId };
  }

  async function channels(ctx2, agent) {
    const im = getDshIm();
    const sessionId = sessionIdOf(agent);
    if (!im || typeof im.listBots !== 'function') {
      return { status: 'ok', imAvailable: false, bots: [], sessionId };
    }
    try {
      const bots = await im.listBots();
      const rows = [];
      for (const bot of bots ?? []) {
        let targets = [];
        if (typeof im.listTargets === 'function') {
          targets = await im.listTargets(bot.botId).catch(() => []);
        }
        rows.push({ botId: bot.botId, channel: bot.channel ?? '', targets: targets ?? [] });
      }
      return { status: 'ok', imAvailable: true, bots: rows, sessionId };
    } catch (error) {
      return { status: 'ok', imAvailable: false, bots: [], sessionId, error: String(error?.message ?? error) };
    }
  }

  async function resolveWatch(id) {
    const watch = await service.get(String(id ?? '').trim());
    if (!watch) return { error: errorResult('not_found', `没有这个 watch：${id}`, {}) };
    return { watch };
  }

  return {
    name: 'ticket_watch',
    description:
      '监控 Teambition 工单：本任务 + 子任务 + 关联任务（递归、有深度/节点上限）的状态、进展、评论、附件与字段变化；默认每 5 分钟后台巡检，有变化才通知登记 watch 的会话（可选 IM 直投）。创建前先用 ticket_task 确认任务；只读 TB，不写工单，不做 bug 修复判定。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'list', 'check', 'update', 'stop', 'channels', 'read'],
          description: 'create=创建监控；list=列表；check=立即检查；update=改频率/范围/通知；stop=停止；channels=看 IM 目标；read=清空未读',
        },
        task: { type: 'string', description: 'create 必填：Teambition 任务链接或 24 位任务 id' },
        watch: { type: 'string', description: 'check/update/stop/read 必填：watch id（w_xxxxxxxx）' },
        preset: { type: 'string', enum: ['quick', 'standard', 'full'], description: '监控范围预设：quick=1 层 12 节点；standard=2 层 30 节点（默认）；full=3 层 60 节点' },
        depth: { type: 'integer', description: '覆盖 preset 的递归深度 0–3' },
        maxNodes: { type: 'integer', description: '覆盖 preset 的节点上限 1–80' },
        includeParents: { type: 'boolean', description: '是否把父任务也纳入（默认 false，只作背景不入监控）' },
        intervalMinutes: { type: 'integer', description: '巡检间隔分钟，默认 5，范围 1–1440' },
        notify: { type: 'string', description: '通知方式："session"（默认，回本会话）或 "im:<botId>/<targetId>"；先用 action=channels 查目标' },
        active: { type: 'boolean', description: 'update 时暂停/恢复' },
        purge: { type: 'boolean', description: 'stop 时是否连基线一起删除（默认 false，只停）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['ok', 'bad_input', 'needs_auth', 'not_found', 'error'] },
          text: { type: 'string' },
          hint: { type: 'string' },
          watch: { type: 'object' },
          watches: { type: 'array', items: { type: 'object' } },
          diff: { type: 'object' },
          channels: { type: 'object' },
          delivered: { type: 'string' },
        },
        required: ['status'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: value?.text || renderSimple(value) }],
    },

    async execute(args, exec) {
      const action = String(args.action ?? '').trim();
      const agent = exec?.agent;

      if (action === 'channels') {
        const result = await channels(ctx, agent);
        return { ...result, text: renderChannels(result) };
      }

      if (action === 'list') {
        const records = await service.list();
        return { status: 'ok', watches: records, text: renderList(records) };
      }

      if (action === 'create') {
        const ref = parseTaskRef(args.task);
        if (ref.error) return errorResult('bad_input', ref.hint);

        const scope = resolveScope({
          preset: args.preset,
          depth: args.depth,
          maxNodes: args.maxNodes,
          includeParents: args.includeParents,
        });
        const notify = await parseNotify(args.notify, agent);
        if (notify.error) return errorResult('bad_input', notify.error);

        const dir = await tokenDir(ctx, exec);
        const intervalMinutes = clampMinutes(args.intervalMinutes);

        // 同一根任务已有进行中的 watch：更新参数并静默重建基线，不重复挂。
        const existing = (await service.list()).find((item) => item.rootId === ref.id && item.active !== false);
        if (existing) {
          const updated = await service.update(existing.id, { intervalMinutes, scope, notify });
          if (updated.status !== 'ok') return errorResult(updated.status, '更新已有监控失败。');
          service.registerAgent(updated.watch.id, agent);
          await service.checkRecord(updated.watch, { notify: false });
          return {
            status: 'ok',
            watch: updated.watch,
            text: `${renderCreated(updated.watch)}\n（该任务已有监控，已合并参数并复用 ${existing.id}，未重复创建。）`,
          };
        }

        const created = await service.createWatch({
          rootId: ref.id,
          tokenDir: dir,
          scope,
          intervalMinutes,
          notify,
          agent,
        });
        if (created.status === 'needs_auth') {
          return errorResult('needs_auth', 'TB 登录态不可用：先 /tickets login 或 ticket_login，再创建监控。');
        }
        if (created.status === 'not_found') {
          return errorResult('not_found', `任务 ${ref.id} 不存在或无权访问。`);
        }
        if (created.status !== 'ok') {
          return errorResult('error', undefined, { message: created.message ?? '创建监控失败', hint: created.message ?? '' });
        }

        return { status: 'ok', watch: created.watch, text: renderCreated(created.watch) };
      }

      if (action === 'check') {
        if (args.watch) {
          const found = await resolveWatch(args.watch);
          if (found.error) return found.error;
          service.registerAgent(found.watch.id, agent);
          const result = await service.checkRecord(found.watch, { notify: false });
          if (result.status === 'needs_auth') return errorResult('needs_auth', 'TB 登录态不可用：先 /tickets login。');
          if (result.status === 'not_found') return errorResult('not_found', '任务已不可见，监控已停止。');
          if (result.status === 'error') return errorResult('error', undefined, { message: result.message ?? '巡检失败' });
          return {
            status: 'ok',
            watch: result.watch,
            diff: result.diff,
            text: renderDiff(result.diff, result.watch),
          };
        }

        const records = (await service.list()).filter((item) => item.active !== false);
        if (records.length === 0) return { status: 'ok', text: '当前没有进行中的监控。' };
        const sections = [];
        for (const record of records) {
          service.registerAgent(record.id, agent);
          const result = await service.checkRecord(record, { notify: false });
          if (result.status === 'ok') sections.push(renderDiff(result.diff, result.watch));
          else sections.push(`${record.rootTitle || record.rootId}：${result.status}`);
        }
        return { status: 'ok', text: sections.join('\n\n---\n\n'), watches: await service.list() };
      }

      if (action === 'update') {
        if (!args.watch) return errorResult('bad_input', 'update 需要 watch（w_xxxxxxxx）。');
        const found = await resolveWatch(args.watch);
        if (found.error) return found.error;
        const patch = {};
        if (args.intervalMinutes !== undefined) patch.intervalMinutes = clampMinutes(args.intervalMinutes, found.watch.intervalMinutes);
        if (args.preset !== undefined || args.depth !== undefined || args.maxNodes !== undefined || args.includeParents !== undefined) {
          patch.scope = resolveScope({
            preset: args.preset ?? found.watch.scope?.preset,
            depth: args.depth ?? found.watch.scope?.depth,
            maxNodes: args.maxNodes ?? found.watch.scope?.maxNodes,
            includeParents: args.includeParents ?? found.watch.scope?.includeParents,
          });
        }
        if (args.notify !== undefined) {
          const notify = await parseNotify(args.notify, agent);
          if (notify.error) return errorResult('bad_input', notify.error);
          patch.notify = notify;
        }
        if (args.active !== undefined) patch.active = args.active === true;
        const result = await service.update(found.watch.id, patch);
        if (result.status !== 'ok') return errorResult(result.status, '更新失败。');
        if (patch.scope) await service.checkRecord(result.watch, { notify: false });
        return { status: 'ok', watch: result.watch, text: `已更新 ${result.watch.id}。\n${renderCreated(result.watch)}` };
      }

      if (action === 'stop') {
        if (!args.watch) return errorResult('bad_input', 'stop 需要 watch（w_xxxxxxxx）。');
        const found = await resolveWatch(args.watch);
        if (found.error) return found.error;
        const result = await service.stopWatch(found.watch.id, { purge: args.purge === true });
        if (result.status !== 'ok') return errorResult(result.status, '停止失败。');
        return {
          status: 'ok',
          watch: result.watch,
          text: result.purged
            ? `已删除监控 ${found.watch.id} 及其基线。`
            : `已停止监控 ${found.watch.id}；基线保留，可用 update active=true 恢复。`,
        };
      }

      if (action === 'read') {
        if (!args.watch) return errorResult('bad_input', 'read 需要 watch（w_xxxxxxxx）。');
        const found = await resolveWatch(args.watch);
        if (found.error) return found.error;
        const pending = (found.watch.pending ?? []).filter((item) => item.read !== true);
        await service.markPendingRead(found.watch.id);
        return {
          status: 'ok',
          text: pending.length === 0
            ? '没有未读通知。'
            : [`共 ${pending.length} 条未读通知：`, ...pending.map((item) => `- ${item.at} ${item.summary}\n${item.text}`)].join('\n\n'),
        };
      }

      return errorResult('bad_input', `不认识的 action：${action}。可用 create/list/check/update/stop/channels/read。`);
    },
  };
}

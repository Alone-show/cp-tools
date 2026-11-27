/**
 * 工单监控：后台巡检服务。
 *
 * 生命周期挂在 cp-tickets 插件上：Host 启动 → 读 `~/.dsh/cp-tools/watch/` →
 * 每 30s 扫一次到期 watch → 抓快照 → diff → 有变化才通知。
 *
 * 通知顺序：
 *   1) watch 指定了 IM → ctx.dshIm.send（不消耗模型回合）；
 *   2) 登记 watch 的会话还活着 → agent.followup（会话内折叠通知 + 唤醒模型）；
 *   3) 都不行 → 写未读队列，下次 ticket_watch 手动取回。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { checkToken } from '../../../tb/login.js';
import { readCookie } from '../../../tb/auth.js';
import { createTbClient } from '../../../tb/live.js';
import { collectSnapshot } from './graph.js';
import { diffSnapshots } from './diff.js';
import { createWatchStore } from './store.js';
import { boundSummary, fmtTime, renderNotice } from './render.js';

const TICK_MS = 30_000;
const AUTH_RETRY_MS = 30 * 60_000;
const MIN_NOTIFY_GAP_MS = 60_000;
const MAX_PENDING = 50;
const MAX_HISTORY = 100;
const MAX_PENDING_TEXT = 4000;

function iso(ms) {
  return new Date(ms).toISOString();
}

function clampMinutes(value, fallback = 5) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(1440, Math.trunc(n)));
}

function shortError(error) {
  const message = String(error?.message ?? error ?? '未知错误');
  return message.length > 300 ? `${message.slice(0, 299)}…` : message;
}

function isAuthError(error) {
  return /401|登录态失效|InvalidAccessToken|unauthor/i.test(String(error?.message ?? error));
}

export function createWatchService(
  ctx,
  {
    store = createWatchStore(),
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = Date.now,
    getDshIm = () => undefined,
    getAgents = () => undefined,
    logger = ctx?.logger,
    tickMs = TICK_MS,
  } = {},
) {
  const liveAgents = new Map();
  let disposeTimer = null;
  let kickTimer = null;
  let started = false;
  let stopped = false;
  let running = false;

  function sessionIdOf(agent) {
    return String(agent?.session?.id ?? agent?.id ?? '');
  }

  function registerAgent(watchId, agent) {
    if (!watchId || !agent) return;
    liveAgents.set(watchId, agent);
  }

  function resolveAgent(watch) {
    const direct = liveAgents.get(watch.id);
    if (direct && typeof direct.followup === 'function') return direct;
    const agents = getAgents();
    const sessionId = watch.notify?.sessionId;
    if (agents && typeof agents.get === 'function' && sessionId) {
      try {
        const found = agents.get(sessionId);
        if (found && typeof found.followup === 'function') return found;
        if (found?.agent && typeof found.agent.followup === 'function') return found.agent;
      } catch {
        /* 服务未就绪时忽略 */
      }
    }
    return null;
  }

  function remember(watch, { text, summary, delivered }) {
    watch.lastNotifiedAt = iso(now());
    if (delivered === 'pending') {
      watch.pending = Array.isArray(watch.pending) ? watch.pending : [];
      watch.pending.unshift({
        id: crypto.randomUUID(),
        at: iso(now()),
        summary,
        text: String(text ?? '').slice(0, MAX_PENDING_TEXT),
        read: false,
      });
      watch.pending = watch.pending.slice(0, MAX_PENDING);
    }
    watch.history = Array.isArray(watch.history) ? watch.history : [];
    watch.history.unshift({ at: iso(now()), summary, delivered });
    watch.history = watch.history.slice(0, MAX_HISTORY);
  }

  function noticeMessage(text, summary) {
    return {
      id: crypto.randomUUID(),
      role: 'user',
      content: [
        {
          type: 'text',
          text: [
            '【工单监控 · 后台巡检】',
            text,
            '',
            '（这是自动巡检通知，不需要再调用 ticket_task / ticket_watch 复查；请把上面的变化简要告诉用户。）',
          ].join('\n'),
        },
      ],
      source: { kind: 'cp-tools-watch', form: 'notice', summary: boundSummary(summary) },
    };
  }

  async function deliverText(watch, text, summary) {
    if (watch.notify?.kind === 'im') {
      const im = getDshIm();
      if (im && typeof im.send === 'function') {
        try {
          const result = await im.send(watch.notify.botId, watch.notify.targetId, text, { format: 'markdown' });
          if (!result || result.sent !== false) {
            remember(watch, { text, summary, delivered: 'im' });
            return 'im';
          }
        } catch (error) {
          logger?.warn?.(`watch: IM 投递失败，回落会话（${shortError(error)}）`);
        }
      }
    }

    const agent = resolveAgent(watch);
    if (agent) {
      try {
        agent.followup(noticeMessage(text, summary));
        remember(watch, { text, summary, delivered: 'session' });
        return 'session';
      } catch (error) {
        logger?.warn?.(`watch: 会话通知失败，转未读队列（${shortError(error)}）`);
      }
    }

    remember(watch, { text, summary, delivered: 'pending' });
    return 'pending';
  }

  async function deliverDiff(watch, diff) {
    const text = renderNotice(diff, watch);
    const summary = `工单监控 · ${watch.rootTitle || watch.rootId} · ${diff.changes.length} 处变化`;
    return deliverText(watch, text, summary);
  }

  function cookieFor(watch) {
    const dir = watch.tokenDir;
    if (!dir) return { ok: false, state: { state: 'missing' } };
    const state = checkToken(dir);
    // 与 liveAuth 保持一致：JWT 过了 exp 不代表 cookie 失效，先试；真 401 再走 needs_auth。
    if (state.state === 'missing' || state.state === 'invalid') {
      return { ok: false, state };
    }
    try {
      const cookie = readCookie(path.join(dir, 'token.json'));
      if (!cookie) return { ok: false, state: { state: 'missing' } };
      return { ok: true, cookie, state };
    } catch (error) {
      return { ok: false, state: { state: 'invalid', reason: shortError(error) } };
    }
  }

  async function notifyAuthIssue(watch, state) {
    const last = Date.parse(watch.authNotifiedAt ?? '');
    if (Number.isFinite(last) && now() - last < AUTH_RETRY_MS) return;
    watch.authNotifiedAt = iso(now());
    const detail = state?.state === 'expired' ? '已过期' : state?.state === 'missing' ? '缺失' : '不可用';
    const text = [
      '【工单监控】TB 登录态' + detail,
      `停止巡检 ${watch.rootUniqueId ? `#${watch.rootUniqueId} ` : ''}${watch.rootTitle || watch.rootId}，登录恢复后自动继续。`,
      '处理：在 DSH 里执行 /tickets login（或 ticket_login），完成后无需重新创建监控。',
    ].join('\n');
    await deliverText(watch, text, `工单监控 · 登录态${detail}`);
  }

  async function fail(watch, error) {
    const message = shortError(error);
    watch.error = { message, at: iso(now()), consecutive: (watch.error?.consecutive ?? 0) + 1 };
    if (isAuthError(error)) {
      watch.status = 'needs_auth';
      watch.nextCheckAt = iso(now() + AUTH_RETRY_MS);
      await notifyAuthIssue(watch, { state: 'expired' });
    } else {
      const delayMin = Math.min(30, 2 ** Math.min(watch.error.consecutive, 5));
      watch.status = 'error';
      watch.nextCheckAt = iso(now() + delayMin * 60_000);
      if (watch.error.consecutive === 3) {
        const text = [
          '【工单监控】连续 3 次巡检失败',
          `#${watch.rootUniqueId ?? ''} ${watch.rootTitle || watch.rootId}`.trim(),
          `错误：${message}`,
          `已退避到 ${fmtTime(watch.nextCheckAt)} 再试。`,
        ].join('\n');
        await deliverText(watch, text, '工单监控 · 巡检失败');
      }
    }
    await store.save(watch).catch(() => {});
    return { status: watch.status, message, watch };
  }

  /**
   * 对一条 watch 立即巡检。
   * @param {object} watch
   * @param {{notify?:boolean}} [options]
   */
  async function checkRecord(watch, { notify = false } = {}) {
    const auth = cookieFor(watch);
    if (!auth.ok) {
      watch.status = 'needs_auth';
      watch.nextCheckAt = iso(now() + AUTH_RETRY_MS);
      await notifyAuthIssue(watch, auth.state);
      await store.save(watch).catch(() => {});
      return { status: 'needs_auth', state: auth.state, watch, diff: null };
    }

    const client = createTbClient({ cookie: auth.cookie, fetchImpl });
    let next;
    try {
      next = await collectSnapshot({
        client,
        rootId: watch.rootId,
        prev: watch.snapshot ?? null,
        scope: watch.scope,
        now: now(),
      });
    } catch (error) {
      return fail(watch, error);
    }

    const diff = diffSnapshots(watch.snapshot ?? null, next);
    watch.snapshot = next;
    watch.lastCheckedAt = iso(now());
    watch.nextCheckAt = iso(now() + clampMinutes(watch.intervalMinutes) * 60_000);
    watch.status = 'ok';
    watch.error = null;

    if (next.rootMissing) {
      watch.active = false;
      watch.status = 'gone';
      if (notify) await deliverText(
        watch,
        `【工单监控】根任务已删除或无权访问\n${watch.rootUrl || watch.rootId}\n监控已停止。`,
        '工单监控 · 根任务不可见',
      );
      await store.save(watch).catch(() => {});
      return { status: 'gone', watch, diff };
    }

    let delivered = null;
    if (notify && diff.changed) {
      const last = Date.parse(watch.lastNotifiedAt ?? '');
      if (!Number.isFinite(last) || now() - last >= MIN_NOTIFY_GAP_MS) {
        delivered = await deliverDiff(watch, diff);
      } else {
        // 一分钟内连续变化：不丢，转为未读，避免第二次变化被基线吞掉。
        const text = renderNotice(diff, watch);
        const summary = `工单监控 · ${watch.rootTitle || watch.rootId} · ${diff.changes.length} 处变化（合并）`;
        remember(watch, { text, summary, delivered: 'pending' });
        watch.throttledAt = iso(now());
        delivered = 'pending';
      }
    }

    await store.save(watch).catch(() => {});
    return { status: 'ok', watch, diff, delivered };
  }

  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const records = await store.list();
      for (const watch of records) {
        if (stopped) break;
        if (watch.active === false) continue;
        const due = !watch.nextCheckAt || Date.parse(watch.nextCheckAt) <= now();
        if (!due) continue;
        try {
          await checkRecord(watch, { notify: true });
        } catch (error) {
          logger?.warn?.(`watch: 巡检 ${watch.id} 异常（${shortError(error)}）`);
        }
      }
    } catch (error) {
      logger?.warn?.(`watch: 扫描失败（${shortError(error)}）`);
    } finally {
      running = false;
    }
  }

  function start() {
    if (started) return () => {};
    started = true;
    stopped = false;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      void tick();
    }, 2_000);
    kickTimer.unref?.();

    try {
      if (typeof ctx?.interval === 'function') {
        disposeTimer = ctx.interval(() => void tick(), tickMs);
      } else {
        throw new Error('timer service unavailable');
      }
    } catch {
      const handle = setInterval(() => void tick(), tickMs);
      handle.unref?.();
      disposeTimer = () => clearInterval(handle);
    }

    return () => {
      stopped = true;
      if (kickTimer) clearTimeout(kickTimer);
      kickTimer = null;
      if (typeof disposeTimer === 'function') disposeTimer();
      disposeTimer = null;
    };
  }

  async function createWatch({
    rootId,
    tokenDir,
    scope,
    intervalMinutes = 5,
    notify,
    agent,
  }) {
    const auth = (() => {
      const state = checkToken(tokenDir);
      if (state.state === 'missing' || state.state === 'invalid') {
        return { ok: false, state };
      }
      try {
        const cookie = readCookie(path.join(tokenDir, 'token.json'));
        return cookie ? { ok: true, cookie } : { ok: false, state: { state: 'missing' } };
      } catch (error) {
        return { ok: false, state: { state: 'invalid', reason: shortError(error) } };
      }
    })();
    if (!auth.ok) return { status: 'needs_auth', state: auth.state };

    const client = createTbClient({ cookie: auth.cookie, fetchImpl });
    let snapshot;
    try {
      snapshot = await collectSnapshot({ client, rootId, prev: null, scope, now: now() });
    } catch (error) {
      if (/->\s*404|not found/i.test(String(error?.message ?? error))) return { status: 'not_found' };
      if (isAuthError(error)) return { status: 'needs_auth', state: { state: 'expired' } };
      return { status: 'error', message: shortError(error) };
    }
    if (snapshot.rootMissing) return { status: 'not_found' };

    const root = snapshot.nodes[rootId];
    const sessionId = sessionIdOf(agent) || String(notify?.sessionId ?? '');
    const record = {
      version: 1,
      id: store.newId(),
      rootId,
      rootTitle: root?.title ?? '',
      rootUniqueId: root?.uniqueId ?? null,
      rootUrl: root?.url ?? '',
      createdAt: iso(now()),
      updatedAt: iso(now()),
      active: true,
      scope,
      intervalMinutes: clampMinutes(intervalMinutes),
      notify: {
        ...(notify?.kind === 'im'
          ? { kind: 'im', botId: notify.botId, targetId: notify.targetId }
          : { kind: 'session' }),
        sessionId,
      },
      tokenDir,
      snapshot,
      lastCheckedAt: iso(now()),
      nextCheckAt: iso(now() + clampMinutes(intervalMinutes) * 60_000),
      lastNotifiedAt: null,
      status: 'ok',
      error: null,
      authNotifiedAt: null,
      pending: [],
      history: [],
    };
    await store.save(record);
    registerAgent(record.id, agent);
    return { status: 'ok', watch: record };
  }

  async function list() {
    return store.list();
  }

  async function get(id) {
    return store.get(id);
  }

  async function checkById(id, options = {}) {
    const watch = await store.get(id);
    if (!watch) return { status: 'not_found' };
    return checkRecord(watch, options);
  }

  async function update(id, patch) {
    const watch = await store.get(id);
    if (!watch) return { status: 'not_found' };
    if (patch.intervalMinutes !== undefined) {
      watch.intervalMinutes = clampMinutes(patch.intervalMinutes, watch.intervalMinutes);
      watch.nextCheckAt = iso(now() + watch.intervalMinutes * 60_000);
    }
    if (patch.scope) watch.scope = patch.scope;
    if (patch.notify) {
      watch.notify = {
        ...(patch.notify.kind === 'im'
          ? { kind: 'im', botId: patch.notify.botId, targetId: patch.notify.targetId }
          : { kind: 'session' }),
        sessionId: patch.notify.sessionId ?? watch.notify?.sessionId ?? '',
      };
    }
    if (patch.active !== undefined) watch.active = patch.active === true;
    if (patch.active === true) {
      watch.status = 'ok';
      watch.nextCheckAt = iso(now() + clampMinutes(watch.intervalMinutes) * 60_000);
    }
    await store.save(watch);
    return { status: 'ok', watch };
  }

  async function stopWatch(id, { purge = false } = {}) {
    const watch = await store.get(id);
    if (!watch) return { status: 'not_found' };
    if (purge) {
      await store.remove(id);
      liveAgents.delete(id);
      return { status: 'ok', purged: true, watch };
    }
    watch.active = false;
    watch.status = 'stopped';
    await store.save(watch);
    return { status: 'ok', watch };
  }

  async function markPendingRead(id) {
    const watch = await store.get(id);
    if (!watch) return { status: 'not_found' };
    for (const item of watch.pending ?? []) item.read = true;
    await store.save(watch);
    return { status: 'ok', watch };
  }

  return {
    start,
    tick,
    list,
    get,
    createWatch,
    checkById,
    checkRecord,
    update,
    stopWatch,
    markPendingRead,
    registerAgent,
    store,
  };
}

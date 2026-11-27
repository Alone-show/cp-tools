/**
 * `ticket_task`：按 Teambition 任务链接/任务 id 读一条工单的**状态 + 评论 + 附件**。
 *
 * 这一层只做「工单」业务裁剪与人类可读渲染；真正碰 TB 的逻辑在 `src/tb/task.js`。
 * 和 ticket_search 的分工：search 按现象找任务号，task 拿到号/链接后看细节。
 */
import { createTbClient, normalizeTask } from '../../tb/live.js';
import { liveAuth } from '../../tb/auth.js';
import { defaultDownloadDir, downloadAttachment, noteFields, parseTaskRef, readTask } from '../../tb/task.js';

const TZ = 'Asia/Shanghai';

function fmtTime(iso) {
  const ts = Date.parse(iso ?? '');
  if (!Number.isFinite(ts)) return String(iso ?? '');
  try {
    return new Date(ts).toLocaleString('sv-SE', { timeZone: TZ });
  } catch {
    return new Date(ts).toISOString();
  }
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '未知大小';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 基础信息里优先展示的键（其余按出现顺序附后）。 */
const NOTE_KEYS = ['机型名称', '机型', 'SN', '订单需求表', '系统类别', 'OS版本', '优先级', '客户', '客户ID'];

function orderedFields(fields) {
  const out = [];
  for (const key of NOTE_KEYS) if (fields[key]) out.push([key, fields[key]]);
  for (const [key, value] of Object.entries(fields)) if (!NOTE_KEYS.includes(key) && value) out.push([key, value]);
  return out;
}

export function ticketTaskToolFor(ctx, { fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
  return {
    name: 'ticket_task',
    description:
      '按 Teambition 任务链接或 24 位任务 id 读一条工单：标题、TB 任务号（#uniqueId）、当前阶段、执行人/创建人、创建/更新/截止时间，任务正文里的基础信息（机型、SN、订单需求表、系统类别、OS版本、优先级）、全部评论（含评论附件）、阶段/执行人等变更时间线。download=true 时把评论附件下到 ~/Downloads 并返回本地路径与 sha256（TB 附件直链只有 30 分钟有效，必须当次下载）。用它看「这条单现在什么状态、评论里给了什么程序/日志」；按现象找任务号用 ticket_search，bug 是否修进正式版用 ticket_bug_check。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务链接（https://www.teambition.com/task/<24位id>）或裸 24 位任务 id；#9105 这种任务号请用 ticket_search' },
        download: { type: 'boolean', description: '是否把评论附件下载到 ~/Downloads（默认 false，只列名称/大小/直链）' },
        maxComments: { type: 'integer', description: '返回评论条数上限，默认 50（按时间正序取前 N 条）' },
        attachmentLimit: { type: 'integer', description: '下载附件数量上限，默认 5，最大 20' },
      },
      required: ['task'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['ok', 'bad_input', 'needs_auth', 'not_found', 'error'] },
          id: { type: 'string' },
          uniqueId: { type: 'integer' },
          url: { type: 'string' },
          title: { type: 'string' },
          stage: { type: 'string' },
          isDone: { type: 'boolean' },
          executor: { type: 'string' },
          creator: { type: 'string' },
          created: { type: 'string' },
          updated: { type: 'string' },
          dueDate: { type: 'string' },
          priority: { type: 'integer' },
          project: { type: 'string' },
          tasklist: { type: 'string' },
          fields: { type: 'object' },
          customfields: { type: 'object' },
          note: { type: 'string' },
          subtasks: { type: 'array', items: { type: 'object' } },
          comments: { type: 'array', items: { type: 'object' } },
          commentsTotal: { type: 'integer' },
          timeline: { type: 'array', items: { type: 'object' } },
          attachments: { type: 'array', items: { type: 'object' } },
          counts: { type: 'object' },
          notes: { type: 'array', items: { type: 'string' } },
          hint: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['status'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: renderTask(value) }],
    },
    async execute(args, exec) {
      const ref = parseTaskRef(args.task);
      if (ref.error) return { status: 'bad_input', hint: ref.hint };

      const auth = await liveAuth(ctx, exec);
      if (!auth.ok) {
        return { status: 'needs_auth', hint: 'Teambition 登录态不可用：先 /tickets login 刷新凭据，再重试。' };
      }
      const client = createTbClient({ cookie: auth.cookie, fetchImpl });

      let bundle;
      try {
        bundle = await readTask({
          client,
          id: ref.id,
          maxComments: Math.max(1, Math.min(200, Number(args.maxComments) || 50)),
        });
      } catch (error) {
        const message = String(error?.message ?? error);
        if (/登录态失效|401|InvalidAccessToken/i.test(message)) {
          return { status: 'needs_auth', hint: 'Teambition 登录态失效：先 /tickets login，再重试。' };
        }
        if (/404|not found/i.test(message)) {
          return { status: 'not_found', hint: `任务 ${ref.id} 不存在或无权访问（链接对不对？也可能是别的看板）。` };
        }
        return { status: 'error', message };
      }

      const raw = bundle.task;
      let defs = {};
      try {
        defs = await client.defs(raw._projectId);
      } catch {
        defs = {};
      }
      const view = normalizeTask(raw, defs);
      const fields = noteFields(view.note);

      let subtasks = [];
      if ((view.subtaskCount?.total ?? 0) > 0 && typeof client.subtasks === 'function') {
        try {
          subtasks = (await client.subtasks(ref.id)).map((item) => ({
            id: item._id,
            title: String(item.content ?? '').trim(),
            stage: item.taskflowstatus?.name ?? '',
            isDone: item.isDone === true,
          }));
        } catch {
          subtasks = [];
        }
      }

      const limit = Math.max(0, Math.min(20, Number(args.attachmentLimit) || 5));
      const attachments = [];
      for (const [index, file] of bundle.attachments.entries()) {
        const record = { ...file, downloaded: false };
        if (args.download === true && index < limit) {
          try {
            const saved = await downloadAttachment({
              fetchImpl,
              headers: client.headers,
              url: file.url,
              name: file.name,
              dir: defaultDownloadDir(),
            });
            Object.assign(record, { downloaded: true, path: saved.path, bytes: saved.bytes, sha256: saved.sha256 });
          } catch (error) {
            record.error = String(error?.message ?? error);
          }
        }
        attachments.push(record);
      }

      const notes = [];
      if (bundle.commentsTotal > bundle.comments.length) {
        notes.push(`评论共 ${bundle.commentsTotal} 条，只返回最早 ${bundle.comments.length} 条；调大 maxComments 可看更多。`);
      }
      if (args.download === true && bundle.attachments.length > limit) {
        notes.push(`附件共 ${bundle.attachments.length} 个，只下载前 ${limit} 个。`);
      }
      if (args.download === true && attachments.some((item) => item.error)) {
        notes.push('有附件下载失败：TB 直链只有 30 分钟有效，重新调用一次即可拿到新链接。');
      }

      return {
        status: 'ok',
        id: view.id,
        uniqueId: view.uniqueId,
        url: view.url,
        title: view.title,
        stage: view.stage,
        isDone: view.isDone,
        executor: view.executor,
        creator: raw.creator?.name ?? '',
        created: view.created,
        updated: view.updated,
        dueDate: raw.dueDate ?? '',
        startDate: raw.startDate ?? '',
        priority: Number(raw.priority) || 0,
        project: raw.project?.name ?? '',
        tasklist: raw.tasklist?.name ?? '',
        fields,
        customfields: view.fields,
        note: view.note,
        subtasks,
        comments: bundle.comments,
        commentsTotal: bundle.commentsTotal,
        timeline: bundle.timeline,
        attachments,
        counts: {
          comments: bundle.commentsTotal,
          attachments: bundle.attachments.length,
          subtasks: view.subtaskCount?.total ?? 0,
        },
        notes,
      };
    },
  };
}

/** 人类可读版：先能一眼判断「这单什么状态、评论里有没有我要的包」。 */
export function renderTask(value) {
  if (!value || typeof value !== 'object') return String(value ?? '');
  if (value.status === 'bad_input') return `参数不对：${value.hint ?? ''}`;
  if (value.status === 'needs_auth') return `需要刷新 TB 登录态：${value.hint ?? ''}`;
  if (value.status === 'not_found') return `没找到任务：${value.hint ?? ''}`;
  if (value.status === 'error') return `读取失败：${value.message ?? ''}`;

  const lines = [];
  const badge = value.uniqueId ? `#${value.uniqueId}` : value.id;
  lines.push(`${badge} · ${value.title}`, '');
  lines.push(
    `- 阶段：${value.stage || '未知'}${value.isDone ? '（已完成）' : ''}` +
      `${value.project ? `　看板：${value.project}` : ''}${value.tasklist ? ` / ${value.tasklist}` : ''}`,
  );
  lines.push(`- 执行人：${value.executor || '未指派'}　创建人：${value.creator || '未知'}`);
  lines.push(
    `- 时间：创建 ${fmtTime(value.created) || '—'}　更新 ${fmtTime(value.updated) || '—'}　截止 ${
      fmtTime(value.dueDate) || '—'
    }`,
  );
  const fields = orderedFields(value.fields ?? {});
  if (fields.length) lines.push(`- 基础信息：${fields.map(([key, val]) => `${key}=${val || '（空）'}`).join('　')}`);
  if (value.priority) lines.push(`- 优先级（原始值）：${value.priority}`);

  if (value.subtasks?.length) {
    lines.push('', `## 子任务（${value.subtasks.length}）`);
    for (const sub of value.subtasks) lines.push(`- [${sub.isDone ? 'x' : ' '}] ${sub.title}${sub.stage ? `（${sub.stage}）` : ''}`);
  }

  if (value.attachments?.length) {
    lines.push('', `## 附件（${value.attachments.length}）`);
    for (const file of value.attachments) {
      const tail = file.downloaded
        ? `已下载 → ${file.path}（${fmtSize(file.bytes)}，sha256 ${String(file.sha256 ?? '').slice(0, 12)}…）`
        : `${fmtSize(file.size)}${file.error ? `　下载失败：${file.error}` : ''}`;
      lines.push(`- ${file.name}：${tail}`);
    }
  }

  if (value.comments?.length) {
    lines.push('', `## 评论（${value.comments.length}/${value.commentsTotal}）`);
    for (const [index, comment] of value.comments.entries()) {
      const text = String(comment.text ?? '').replace(/\r?\n/g, ' ').trim();
      lines.push(`${index + 1}. ${fmtTime(comment.at)} ${comment.author || '未知'}${text ? `：${text}` : '（只发了附件）'}`);
    }
  }

  if (value.timeline?.length) {
    lines.push('', `## 关键变更（最近 ${value.timeline.length} 条）`);
    for (const item of value.timeline.slice(-10)) lines.push(`- ${fmtTime(item.at)} ${item.author || ''} ${item.text}`);
  }

  if (value.note) {
    const note = String(value.note).trim();
    lines.push('', '## 正文', note.length > 1500 ? `${note.slice(0, 1500)}\n…（正文共 ${note.length} 字，已截断）` : note);
  }

  for (const note of value.notes ?? []) lines.push('', `> ${note}`);
  return lines.join('\n');
}

/**
 * TB 任务读取：任务详情 + 时间线（评论/附件/阶段变更）+ 评论附件下载。
 *
 * 这里是**纯 TB 语义**：只把返回值规整成稳定形状，不做「工单」业务裁剪
 * （字段裁剪与人类可读渲染在 tickets 侧）。将来若把 TB 访问拆成独立子插件，
 * 搬走的是注册与渲染，本文件原地不动。
 *
 * 已验证的两个坑：
 *   1) 附件直链带 30 分钟 token（iat/exp 在 URL 里），必须在同一次调用内下完，
 *      不能缓存 URL 二次使用；
 *   2) 附件的 `ext` 会被 TB 解析错（APK 拿回来是 `1`），URL 的 fileName 还会多出
 *      `.apk.1` 尾巴 —— 文件名一律以 `name` 为准，`name` 无扩展名时才补 `ext`。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const TASK_ID_RE = /^[0-9a-f]{24}$/i;
const TASK_URL_RE = /teambition\.com\/tasks?\/([0-9a-f]{24})/i;
/** `#9105` 这类 uniqueId 不入参：它需要全量索引，走 ticket_search。 */
const UNIQUE_ID_RE = /^#?\d{1,7}$/;

const STATUS_ACTIONS = [
  ['taskflowstatus', '阶段'],
  ['executor', '执行人'],
  ['dueDate', '截止时间'],
  ['priority', '优先级'],
  ['startDate', '开始时间'],
  ['accomplished', '完成时间'],
];

/**
 * 解析任务引用：支持完整链接（带 query 也行）、裸 24 位 id。
 * @returns {{id: string} | {error: 'bad_input', hint: string}}
 */
export function parseTaskRef(input) {
  const raw = String(input ?? '').trim();
  if (raw === '') {
    return { error: 'bad_input', hint: '给一个任务链接，例如 https://www.teambition.com/task/<24位id>，或直接给 24 位任务 id。' };
  }
  const byUrl = TASK_URL_RE.exec(raw);
  if (byUrl) return { id: byUrl[1].toLowerCase() };
  if (TASK_ID_RE.test(raw)) return { id: raw.toLowerCase() };
  if (UNIQUE_ID_RE.test(raw)) {
    return {
      error: 'bad_input',
      hint: `「${raw}」是任务号（uniqueId），不是任务 id：用 ticket_search 按现象/任务号查，或用看板里那条任务的链接。`,
    };
  }
  return { error: 'bad_input', hint: `认不出「${raw}」是哪个任务：需要 teambition.com/task/<24位id> 形式的链接或裸 24 位 id。` };
}

/**
 * 从任务 note 里抽「- **键**：值」形式的基础信息（机型/SN/订单需求表/系统类别/OS版本/优先级…）。
 * 只做逐行解析，不猜语义：抽不到就是空对象，渲染侧回退到 customfields。
 */
export function noteFields(note) {
  const out = {};
  for (const line of String(note ?? '').split(/\r?\n/)) {
    const found = /^\s*[-*]\s*\*\*(.+?)\*\*\s*[：:]\s*(.*)$/.exec(line);
    if (!found) continue;
    const key = found[1].trim();
    const value = found[2].trim();
    if (key && !(key in out)) out[key] = value;
  }
  return out;
}

/** 附件原始对象 → 稳定记录（名称/大小/类型/直链）。 */
export function normalizeFile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw._id ?? raw.fileId ?? raw.id ?? '');
  const url = String(raw.url ?? raw.downloadUrl ?? '');
  if (!url) return null;
  const name = pickFileName(raw, id);
  const size = Number(raw.size ?? 0) || 0;
  return {
    fileId: id,
    name,
    size,
    ext: String(raw.ext ?? '').trim(),
    mimeType: String(raw.mimeType ?? '').trim(),
    url,
  };
}

/** 文件名：`name` 自带扩展名就用原名；否则补 `ext`（`ext` 是 `1` 这种脏值时不补）。 */
export function pickFileName(raw, fallbackId = '') {
  const name = String(raw?.name ?? raw?.fileName ?? '').trim();
  const ext = String(raw?.ext ?? '').trim();
  const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(name);
  if (name !== '' && hasExt) return sanitizeName(name);
  if (name !== '' && ext !== '' && /^[A-Za-z0-9]{1,8}$/.test(ext) && ext !== '1') return sanitizeName(`${name}.${ext}`);
  if (name !== '') return sanitizeName(name);
  return sanitizeName(`attachment-${fallbackId || 'file'}`);
}

function sanitizeName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 160) || 'attachment';
}

/** 从 activities 里收集所有评论附件（去重，保留首次出现顺序）。 */
export function collectAttachments(activities) {
  const seen = new Set();
  const out = [];
  for (const activity of activities ?? []) {
    for (const raw of commentFiles(activity)) {
      const file = normalizeFile(raw);
      if (file === null) continue;
      const key = file.fileId || file.url;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(file);
    }
  }
  return out;
}

/** 一条活动里挂的文件（TB 三个字段都可能装文件）。 */
export function commentFiles(activity) {
  const content = activity?.content ?? {};
  const out = [];
  for (const key of ['files', 'attachments', 'dingFiles']) {
    const list = content[key];
    if (Array.isArray(list)) out.push(...list.filter((item) => item && typeof item === 'object'));
  }
  return out;
}

/**
 * 读取一条任务：详情 + 全部 activities（分页）→ 规整成 { task, comments, timeline, attachments }。
 *
 * @param {object} input
 * @param {{task: Function, activities: Function, subtasks?: Function}} input.client createTbClient 的返回值
 * @param {string} input.id 24 位任务 id
 * @param {number} [input.maxComments] 评论上限（默认 50，超出只提示条数）
 */
export async function readTask({ client, id, maxComments = 50 }) {
  const raw = await client.task(id);
  const activities = await client.activities(id);
  const { comments, timeline } = parseActivities(activities);

  const kept = comments.slice(0, Math.max(0, Number(maxComments) || 50));
  return {
    task: raw,
    comments: kept,
    commentsTotal: comments.length,
    timeline: timeline.slice(-50),
    attachments: collectAttachments(activities),
  };
}

/**
 * 活动流 → 评论与时间线。评论保留 `_id`，监控侧用它判断「新增/编辑」。
 * @returns {{comments: Array, timeline: Array}}
 */
export function parseActivities(activities) {
  const comments = [];
  const timeline = [];
  for (const activity of activities ?? []) {
    const author = activity?.creator?.name ?? '';
    const at = activity?.created ?? '';
    if (activity?.action === 'activity.comment') {
      comments.push({
        id: String(activity?._id ?? ''),
        at,
        author,
        text: String(activity?.content?.comment ?? '').trim(),
        files: commentFiles(activity).map((item) => normalizeFile(item)).filter(Boolean),
      });
      continue;
    }
    const line = describeActivity(activity);
    if (line !== '') timeline.push({ at, author, action: String(activity?.action ?? ''), text: line });
  }
  return { comments, timeline };
}

/** 非评论动作 → 一行中文（认不出来就跳过，不编造）。 */
function describeActivity(activity) {
  const action = String(activity?.action ?? '');
  const content = activity?.content ?? {};
  if (action === 'activity.task.create') return '创建任务';
  if (/activity\.task\.remove/.test(action)) return '删除任务';
  if (/activity\.comment\.attachments/.test(action)) return `上传附件 ${commentFiles(activity).length} 个`;
  if (content.taskflowstatus !== undefined && content.oldTaskflowstatus !== undefined) {
    return `阶段：${content.oldTaskflowstatus} → ${content.taskflowstatus}`;
  }
  for (const [key, label] of STATUS_ACTIONS) {
    const current = content[key];
    if (current === undefined) continue;
    const before = content[`old${key[0].toUpperCase()}${key.slice(1)}`];
    if (typeof current === 'object' && current !== null) continue;
    return before === undefined ? `${label}：${current}` : `${label}：${before} → ${current}`;
  }
  return '';
}

/**
 * 下载一个附件到目标目录：重名不覆盖、返回绝对路径与 sha256。
 * @returns {Promise<{path: string, bytes: number, sha256: string}>}
 */
export async function downloadAttachment({ fetchImpl = globalThis.fetch, headers = {}, url, name, dir, timeoutMs = 180000 }) {
  const target = path.join(dir, name);
  const filePath = uniquePath(target);
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!res.ok) throw new Error(`下载附件失败（${res.status}）：${name}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
  return { path: filePath, bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex') };
}

function uniquePath(filePath) {
  if (!fs.existsSync(filePath)) return filePath;
  const ext = path.extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `${base}-${i}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${base}-${Date.now()}${ext}`;
}

/** 默认下载目录：`~/Downloads`（不写死本机路径，check-package 会拦）。 */
export function defaultDownloadDir() {
  return path.join(os.homedir(), 'Downloads');
}

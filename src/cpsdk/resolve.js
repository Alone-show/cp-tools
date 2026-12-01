/**
 * 版本串解析与归一：设备 getprop 文本 → 组件/版本表；版本号 → Nexus 路径候选。
 *
 * 只做纯函数，不联网、不落盘，便于单测与离线复用。
 *
 * 设备上常见的四种写法都要吃：
 *   `[persist.hw.cpbase.serv.libver]: [V2.0.5.9]`   ← `getprop | grep libver` 原始输出
 *   `persist.hw.cpbase.serv.libver: V2.0.5.9`
 *   `persist.hw.cpbase.serv.libver=V2.0.5.9`
 *   `persist.hw.cpbase.serv.libver   V2.0.5.9`
 */

/** 属性名尾部的 `libver` 段；中间允许 `serv.`（服务侧库版本）。 */
const LIBVER_RE = /(?:^|\.)([A-Za-z0-9][A-Za-z0-9_-]*)\.(?:serv\.)?libver$/i;

/** 版本号：数字段开头，允许 `-rc1` 这类后缀；`V` 前缀由 normalizeVersion 去掉。 */
const VERSION_RE = /^\d+(?:\.\d+)*(?:[-_+~][0-9A-Za-z][0-9A-Za-z._+~-]*)?$/;

function stripNoise(value) {
  let text = String(value ?? '').trim();
  // 去掉成对包裹的方括号/引号（getprop 输出是 `[值]`）
  for (let round = 0; round < 2; round += 1) {
    if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1).trim();
    else if (
      text.length >= 2 &&
      ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
    ) {
      text = text.slice(1, -1).trim();
    } else break;
  }
  return text;
}

/** `V2.0.5.9` / `v2.0.5.9` / ` 2.0.5.9 ` → `2.0.5.9`；不像版本号则返回 ''。 */
export function normalizeVersion(value) {
  const text = stripNoise(value).replace(/^[Vv](?=\d)/, '').trim();
  if (!VERSION_RE.test(text)) return '';
  // 去掉末尾的 `.0` 只在比较时做，路径上保持原样（Nexus 目录名就是 `v2.0.5.9`）
  return text;
}

/** 设备上显示的形态（与 getprop 一致的大写 V）。 */
export function displayVersion(value) {
  const norm = normalizeVersion(value);
  return norm ? `V${norm}` : String(value ?? '');
}

/** 组件名归一：小写、去空白；只接受字母数字与 `._-`。 */
export function normalizeComponent(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]*$/.test(text) ? text : '';
}

/** 从属性名里取组件名（`persist.hw.cpbase.serv.libver` → `cpbase`）。 */
export function componentFromKey(key) {
  const match = LIBVER_RE.exec(String(key ?? '').trim());
  return match ? normalizeComponent(match[1]) : '';
}

/**
 * 版本比较：数字段按数值，非数字段按字符串；返回 1 / -1 / 0（给 Array#sort 用）。
 * 不做「2.0.5 ≡ 2.0.5.0」的等价合并——那是路径候选的事，排序仍按原始字典序数值。
 */
export function compareVersions(a, b) {
  const left = normalizeVersion(a) || String(a ?? '');
  const right = normalizeVersion(b) || String(b ?? '');
  const pa = left.split(/[.\-_+~]/).filter((s) => s !== '');
  const pb = right.split(/[.\-_+~]/).filter((s) => s !== '');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff > 0 ? 1 : -1;
      continue;
    }
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * 解析 getprop 文本。
 *
 * @param {string} text
 * @returns {{requested: {component: string, version: string, key: string, raw: string}[], ignored: {key: string, raw: string, reason: string}[]}}
 */
export function parseLibverText(text) {
  const requested = [];
  const ignored = [];
  const seen = new Set();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // 允许 `# getprop | grep libver` 这种提示行（不含 libver 行就跳过）
    const match = /^\[?([A-Za-z0-9_.\[\]-]+?)\]?\s*[:=]\s*(.*)$/.exec(line);
    const loose = match ? null : /^(\S+)\s+(\S.*)$/.exec(line);
    if (!match && !loose) {
      ignored.push({ key: '', raw: line, reason: 'unparsed' });
      continue;
    }
    const key = String(match ? match[1] : loose[1]).replace(/^\[|\]$/g, '').trim();
    const value = stripNoise(match ? match[2] : loose[2]);
    const component = componentFromKey(key);
    if (!component) {
      ignored.push({ key, raw: line, reason: 'not-libver' });
      continue;
    }
    if (!value) {
      ignored.push({ key, raw: line, reason: 'empty' });
      continue;
    }
    const version = normalizeVersion(value);
    if (!version) {
      ignored.push({ key, raw: line, reason: 'bad-version' });
      continue;
    }
    if (seen.has(component)) {
      // 同一组件出现两次（例如 serv 与非 serv 同名属性）：后者不覆盖前者，但留痕
      ignored.push({ key, raw: line, reason: 'duplicate' });
      continue;
    }
    seen.add(component);
    requested.push({ component, version, key, raw: line });
  }
  return { requested, ignored };
}

/**
 * 版本等价写法：`2.0.5` ↔ `2.0.5.0`（Nexus 上两种目录都存在过）。
 * 返回去重后的变体，原样在前。
 */
export function versionVariants(version) {
  const norm = normalizeVersion(version);
  if (!norm) return [];
  const parts = norm.split('.');
  // 四段版本（2.0.5.9）只有一种写法；补零候选只对三段及以内有意义（2.0.5 ↔ 2.0.5.0）。
  if (parts.length > 3) return /\.0$/.test(norm) ? [norm, norm.replace(/\.0$/, '')] : [norm];
  return [norm, `${norm}.0`];
}

/**
 * Nexus 路径候选（目录名 + 文件名），按可能性排序。
 *
 * @returns {{version: string, dir: string, file: string}[]}
 */
export function assetCandidates(component, version) {
  const name = normalizeComponent(component);
  if (!name) return [];
  const out = [];
  const seen = new Set();
  for (const variant of versionVariants(version)) {
    for (const dir of [`v${variant}`, variant]) {
      const file = `${name}-${dir}.tar.gz`;
      const key = `${dir}/${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ version: variant, dir, file });
    }
  }
  return out;
}

/** 从制品路径取文件名（下载落盘用）；取不到返回空串。 */
export function fileNameOf(assetPath) {
  const text = String(assetPath ?? '');
  const base = text.split('/').pop() ?? '';
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(base) ? base : '';
}

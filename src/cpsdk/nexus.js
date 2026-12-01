/**
 * Nexus（nexus.cpinnov.run）只读客户端：CP SDK 版本枚举与制品定位。
 *
 * 为什么不用全局 fetch：DSH 里 `NODE_USE_ENV_PROXY=1` + `https_proxy=127.0.0.1:7897`，
 * 内网 Nexus 走本机代理会在 TLS 阶段直接 reset（实测 error:0A000126），
 * 这里用 `node:https` + `agent: false` 直连，与 `curl --noproxy '*'` 行为一致。
 * （`src/firmware/alist.js` 踩过同一个坑，注释相同。）
 *
 * 接口事实（2026-11 实测）：
 *   - 制品：`/repository/<repo>/cpsdk/<组件>/v<版本>/<组件>-v<版本>.tar.gz`
 *   - `linux-apps` 匿名读 401；聚合仓库 `cp-apps` / `static-public` 匿名 200
 *   - `GET /service/rest/v1/search/assets?repository=<repo>&q=cpsdk/<组件>` 匿名可读，
 *     分页 `continuationToken`，命中项带 fileSize / checksum.sha256（与文件一致）
 *   - `repository=linux-apps` 的 search 会 403，别用；枚举只查聚合仓库
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import { assetCandidates, compareVersions } from './resolve.js';

export const DEFAULT_BASE = 'https://nexus.cpinnov.run';
export const DEFAULT_REPOS = ['cp-apps', 'static-public'];

/** 枚举最多翻这么多页（单组件实测 2–6 页，20 页是防跑飞的硬上限）。 */
const MAX_PAGES = 20;
const JSON_MAX_BYTES = 16 * 1024 * 1024;

/** 网络层错误码 → 统一归为 unreachable，避免模型把 DNS 问题当成「版本不存在」。 */
const NET_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EPROTO',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export class NexusError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'NexusError';
    this.code = code;
    Object.assign(this, detail);
  }
}

/** 把任意异常归成 {status, message}；status 只有 ok/forbidden/unreachable/error 四类来源。 */
export function classify(error) {
  if (error instanceof NexusError) {
    const status = error.code === 'forbidden' ? 'forbidden' : error.code === 'unreachable' ? 'unreachable' : 'error';
    return { status, message: error.message, code: error.code };
  }
  const code = error?.code ?? error?.cause?.code;
  if (NET_CODES.has(code)) return { status: 'unreachable', message: `连不上 Nexus（${code}）`, code };
  return { status: 'error', message: error?.message ?? String(error), code };
}

function trimBase(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

function repoList(value, fallback = DEFAULT_REPOS) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(',');
  const out = raw.map((item) => String(item).trim()).filter(Boolean);
  return out.length > 0 ? out : [...fallback];
}

function authFromEnv() {
  const username = process.env.DSH_NEXUS_USER;
  const password = process.env.DSH_NEXUS_PASSWORD;
  return username && password ? { username, password } : undefined;
}

/**
 * 直连 HTTP 请求（绕开环境代理）。
 *
 * @returns {Promise<{status: number, headers: object, stream: import('node:stream').Readable}>}
 */
export function openUrl({ url, method = 'GET', headers = {}, timeoutMs = 30000, auth, redirects = 3 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(new NexusError('bad_url', `不是合法 URL：${url}`));
      return;
    }
    const mod = parsed.protocol === 'http:' ? http : https;
    const authHeader = auth
      ? { authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}` }
      : {};
    let req;
    try {
      req = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: { 'user-agent': 'cp-tools/cpsdk', ...authHeader, ...headers },
          timeout: timeoutMs,
          // 必须绕开全局 Agent：DSH 进程里 https.globalAgent 被代理接管
          // （NODE_USE_ENV_PROXY=1），走它会让内网 Nexus 在 TLS 阶段被 reset。
          agent: false,
        },
        (res) => {
          const location = res.headers?.location;
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && location && redirects > 0) {
            res.resume();
            let next;
            try {
              next = new URL(location, url).toString();
            } catch {
              reject(new NexusError('bad_redirect', `重定向地址看不懂：${location}`));
              return;
            }
            resolve(openUrl({ url: next, method, headers, timeoutMs, auth, redirects: redirects - 1 }));
            return;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers ?? {}, stream: res });
        },
      );
    } catch (error) {
      reject(error);
      return;
    }
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error(`Nexus 请求超时（${timeoutMs}ms 无响应）`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 读完整小响应体（JSON / 错误页），超限直接失败，避免被大响应拖死。 */
async function readAll(stream, limit = JSON_MAX_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > limit) {
      stream.destroy?.();
      throw new NexusError('too_large', `响应超过 ${limit} 字节`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 创建客户端。
 *
 * @param {object} [options]
 * @param {string} [options.base] Nexus 根地址（默认 https://nexus.cpinnov.run）
 * @param {string[]|string} [options.repos] 制品仓库顺序（默认 cp-apps → static-public）
 * @param {number} [options.timeoutMs]
 * @param {{username: string, password: string}} [options.auth] Basic 认证（匿名仓库不需要）
 * @param {string} [options.cacheFile] 版本枚举缓存文件；空串表示不缓存
 * @param {number} [options.ttlMs] 缓存有效期，默认 1 小时
 * @param {Function} [options.transport] 测试注入的传输层（签名同 openUrl）
 */
export function createNexus(options = {}) {
  const base = trimBase(options.base ?? process.env.DSH_NEXUS_BASE ?? DEFAULT_BASE);
  const repos = repoList(options.repos ?? process.env.DSH_NEXUS_REPOS);
  const timeoutMs = Number(options.timeoutMs ?? 30000);
  const auth = options.auth ?? authFromEnv();
  const transport = options.transport ?? openUrl;
  const cacheFile = options.cacheFile === undefined ? '' : options.cacheFile;
  const ttlMs = Number(options.ttlMs ?? process.env.DSH_CPSDK_TTL_MS ?? 3600 * 1000);
  const stats = { requests: 0, cacheHits: 0, failures: 0 };

  let cache = null;
  function loadCache() {
    if (cache) return cache;
    cache = { version: 1, entries: {} };
    if (!cacheFile) return cache;
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (raw && typeof raw.entries === 'object' && raw.entries !== null) cache = { version: 1, entries: raw.entries };
    } catch {
      /* 缓存损坏就当没有 */
    }
    return cache;
  }
  function saveCache() {
    if (!cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      const tmp = `${cacheFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cache));
      fs.renameSync(tmp, cacheFile);
    } catch {
      /* 缓存写失败不影响查询 */
    }
  }
  const fresh = (entry) => entry !== undefined && Date.now() - Number(entry.at ?? 0) < ttlMs;

  async function getJson(url) {
    stats.requests += 1;
    let response;
    try {
      response = await transport({ url, timeoutMs, auth });
    } catch (error) {
      stats.failures += 1;
      const code = error?.code ?? error?.cause?.code;
      throw new NexusError(
        NET_CODES.has(code) ? 'unreachable' : 'error',
        `请求 Nexus 失败：${error?.message ?? error}${code ? `（${code}）` : ''}`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      response.stream?.resume?.();
      stats.failures += 1;
      throw new NexusError(
        'forbidden',
        `Nexus 返回 ${response.status}：该仓库需要登录。免登录请用聚合仓库 cp-apps / static-public。`,
        { status: response.status },
      );
    }
    if (response.status !== 200) {
      response.stream?.resume?.();
      stats.failures += 1;
      throw new NexusError('http_error', `Nexus 返回 HTTP ${response.status}：${url}`, { status: response.status });
    }
    const text = (await readAll(response.stream)).toString('utf8');
    try {
      return JSON.parse(text);
    } catch {
      throw new NexusError('bad_json', `Nexus 返回的不是 JSON（${text.slice(0, 120)}…）`);
    }
  }

  /**
   * 解析一条 search 命中，只认 `/cpsdk/<组件>/<版本目录>/<组件>-<版本>.tar.gz`。
   * 版本目录必须以数字开头（`v2.0.5.9` 或 `2.0.5.9`），否则是 commit hash 目录，跳过。
   */
  function parseAsset(item, component) {
    const assetPath = String(item?.path ?? '');
    const match = /^\/cpsdk\/([^/]+)\/(v?)([^/]+)\/([^/]+)$/.exec(assetPath);
    if (!match) return undefined;
    const [, found, prefix, dirVersion, file] = match;
    if (found !== component) return undefined;
    if (!/^\d/.test(dirVersion)) return undefined;
    if (file !== `${component}-${prefix}${dirVersion}.tar.gz`) return undefined;
    return {
      component,
      dir: `${prefix}${dirVersion}`,
      version: dirVersion,
      repository: String(item.repository ?? ''),
      path: assetPath,
      size: Number(item.fileSize ?? 0) || undefined,
      sha256: String(item?.checksum?.sha256 ?? '').toLowerCase() || undefined,
    };
  }

  /**
   * 枚举一个组件的全部已发布版本（search 分页 + 缓存）。
   *
   * @param {string} component
   * @param {{refresh?: boolean}} [flags]
   */
  async function versions(component, flags = {}) {
    const name = String(component ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new NexusError('bad_component', `组件名不合法：${component}`);
    const key = `versions:${name}`;
    const entry = loadCache().entries[key];
    if (!flags.refresh && fresh(entry)) {
      stats.cacheHits += 1;
      return { ...entry.data, fromCache: true };
    }

    const seen = new Map();
    let denied = 0;
    for (const repo of repos) {
      let token;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const url =
          `${base}/service/rest/v1/search/assets?repository=${encodeURIComponent(repo)}` +
          `&q=${encodeURIComponent(`cpsdk/${name}`)}` +
          (token ? `&continuationToken=${encodeURIComponent(token)}` : '');
        const data = await getJson(url).catch((error) => {
          // 单个仓库不可读不该让整个枚举失败：记失败、换下一个仓库。
          if (error instanceof NexusError && ['forbidden', 'http_error'].includes(error.code)) {
            denied += 1;
            return null;
          }
          throw error;
        });
        if (data === null) break;
        for (const item of Array.isArray(data.items) ? data.items : []) {
          const asset = parseAsset(item, name);
          if (asset && !seen.has(asset.version)) seen.set(asset.version, asset);
        }
        token = data.continuationToken;
        if (!token) break;
      }
    }

    if (seen.size === 0 && denied >= repos.length) {
      throw new NexusError('forbidden', `所有候选仓库都读不了（${repos.join(' / ')}）：需要登录或仓库名变更`);
    }

    const list = [...seen.values()].sort((a, b) => compareVersions(b.version, a.version));
    const data = {
      component: name,
      fetchedAt: new Date().toISOString(),
      count: list.length,
      latest: list.length > 0 ? list[0].version : undefined,
      versions: list.map((item) => ({
        version: item.version,
        dir: item.dir,
        repository: item.repository,
        size: item.size,
        sha256: item.sha256,
      })),
    };
    loadCache().entries[key] = { at: Date.now(), data };
    saveCache();
    return { ...data, fromCache: false };
  }

  /**
   * 定位 `组件 + 版本` 的制品：先查索引拿 size/sha256，索引没命中再 HEAD 探测。
   *
   * @param {string} component
   * @param {string} version 已归一（不带 V）的版本号
   */
  async function asset(component, version) {
    const name = String(component ?? '').trim().toLowerCase();
    const versionKey = String(version ?? '').trim();
    const cacheKey = `asset:${name}:${versionKey}`;
    const cached = loadCache().entries[cacheKey];
    if (fresh(cached)) {
      stats.cacheHits += 1;
      return { ...cached.data, fromCache: true };
    }
    const candidates = assetCandidates(name, versionKey);
    if (candidates.length === 0) throw new NexusError('bad_version', `版本号不合法：${version}`);
    const tried = [];

    // 1) 索引：一次查询拿到 size + sha256，命中即返回
    for (const candidate of candidates) {
      const url = `${base}/service/rest/v1/search/assets?q=${encodeURIComponent(
        `cpsdk/${name}/${candidate.dir}`,
      )}`;
      let data;
      try {
        data = await getJson(url);
      } catch (error) {
        if (error instanceof NexusError && error.code === 'forbidden') break;
        if (!(error instanceof NexusError) || error.code !== 'http_error') throw error;
        data = { items: [] };
      }
      // 索引命中的 repository 可能是被代理的源仓库（例如 linux-apps，匿名 401），
      // 所以下载地址一律走能匿名读的聚合仓库，而不是 item.repository。
      const hit = (Array.isArray(data.items) ? data.items : [])
        .map((item) => parseAsset(item, name))
        .find((item) => item && item.path === `/cpsdk/${name}/${candidate.dir}/${candidate.file}`);
      if (hit) {
        const repo = repos.includes(hit.repository) ? hit.repository : repos[0];
        const found = {
          status: 'ok',
          ...hit,
          repository: repo,
          source: hit.repository,
          url: `${base}/repository/${repo}${hit.path}`,
          tried,
        };
        loadCache().entries[cacheKey] = { at: Date.now(), data: found };
        saveCache();
        return found;
      }
      tried.push(`index:${candidate.dir}`);
    }

    // 2) HEAD 兜底：索引还没收录时仍能下载（此时没有官方 sha256）
    //    只探第一个候选（v<版本>），避免为不存在的版本打满 4×2 个 HEAD。
    for (const repo of repos) {
      for (const candidate of candidates.slice(0, 1)) {
        const assetPath = `/cpsdk/${name}/${candidate.dir}/${candidate.file}`;
        const url = `${base}/repository/${repo}${assetPath}`;
        let response;
        try {
          response = await transport({ url, method: 'HEAD', timeoutMs, auth });
        } catch {
          tried.push(`head:${repo}/${candidate.dir}`);
          continue;
        }
        response.stream?.resume?.();
        tried.push(`head:${repo}/${candidate.dir}`);
        if (response.status === 401 || response.status === 403) continue;
        if (response.status !== 200) continue;
        const size = Number(response.headers?.['content-length'] ?? 0) || undefined;
        const found = {
          status: 'ok',
          component: name,
          version: candidate.version,
          dir: candidate.dir,
          repository: repo,
          path: assetPath,
          url,
          size,
          sha256: undefined,
          tried,
        };
        loadCache().entries[cacheKey] = { at: Date.now(), data: found };
        saveCache();
        return found;
      }
    }

    return { status: 'not_found', component: name, version, tried };
  }

  /** 下载用：拿原始响应流（已带 auth、已跟随重定向、已绕代理）。 */
  function open(url, options = {}) {
    stats.requests += 1;
    const total = Math.max(Number(options.timeoutMs ?? 0) || 0, timeoutMs, 60000);
    return transport({ url, method: 'GET', timeoutMs: total, auth });
  }

  return {
    base,
    repos,
    versions,
    asset,
    open,
    stats,
    get failures() {
      return stats.failures;
    },
  };
}

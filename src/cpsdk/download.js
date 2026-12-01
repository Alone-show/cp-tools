/**
 * 制品落盘：流式下载 + sha256 校验 + 幂等跳过 + 可选抽 deb + 清单。
 *
 * 约束：
 *   - 不整文件进内存（cpmedia 单个 226 MB），边下边算 sha256；
 *   - 先写 `<file>.part.<pid>` 再 rename，中断/失败不留半截正式文件；
 *   - 已存在且 size(+sha256) 一致就跳过，重跑是幂等的；
 *   - 下载前查剩余空间，避免写到一半 ENOSPC。
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { fileNameOf } from './resolve.js';

const execFileAsync = promisify(execFile);

const MB = 1024 * 1024;

export function expandHome(value) {
  const raw = String(value ?? '').trim();
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/** 默认下载目录：`~/Downloads/cpsdk_<YYYYMMDD>`（可用 DSH_CPSDK_DOWNLOAD_DIR 改根）。 */
export function defaultDir(now = new Date()) {
  const root = expandHome(process.env.DSH_CPSDK_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads'));
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return path.join(root, `cpsdk_${y}${m}${d}`);
}

export function formatSize(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return index === 0 ? `${n}B` : `${value.toFixed(1)}${units[index]}`;
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 目录所在分区的可用字节；拿不到返回 null（不阻塞下载）。 */
export async function freeBytes(dir) {
  try {
    const stats = await fs.promises.statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

async function looksComplete(file, asset) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  if (asset.size && stat.size !== asset.size) return false;
  if (asset.sha256) {
    try {
      return (await sha256File(file)) === asset.sha256;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 下载单个制品。
 *
 * @param {object} input
 * @param {{open: Function}} input.nx Nexus 客户端
 * @param {object} input.asset `nx.asset()` 的返回值（含 url/size/sha256）
 * @param {string} input.dir 目标目录
 * @param {boolean} [input.force] 已存在也重下
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{status: 'ok'|'skipped'|'error', path?: string, size?: number, sha256?: string, verified: boolean, message?: string, code?: string}>}
 */
export async function fetchAsset({ nx, asset, dir, force = false, signal, timeoutMs = 15 * 60 * 1000 }) {
  const name = fileNameOf(asset.path) || `${asset.component}-v${asset.version}.tar.gz`;
  const dest = path.join(dir, name);
  signal?.throwIfAborted?.();

  if (!force && (await looksComplete(dest, asset))) {
    const stat = await fs.promises.stat(dest);
    return { status: 'skipped', path: dest, size: stat.size, sha256: asset.sha256, verified: Boolean(asset.sha256) };
  }

  await fs.promises.mkdir(dir, { recursive: true });
  const available = await freeBytes(dir);
  if (available !== null && asset.size && available < asset.size + 64 * MB) {
    return {
      status: 'error',
      code: 'no_space',
      verified: false,
      message: `${dir} 剩余 ${formatSize(available)}，不够放下 ${name}（${formatSize(asset.size)}）`,
    };
  }

  const temp = `${dest}.part.${process.pid}`;
  let response;
  try {
    response = await nx.open(asset.url, { timeoutMs, signal });
  } catch (error) {
    return { status: 'error', code: 'unreachable', verified: false, message: `下载失败：${error?.message ?? error}` };
  }
  if (response.status === 401 || response.status === 403) {
    response.stream?.resume?.();
    return {
      status: 'error',
      code: 'forbidden',
      verified: false,
      message: `下载 ${asset.url} 返回 HTTP ${response.status}：需要登录（免登录用 cp-apps / static-public 聚合仓库）`,
    };
  }
  if (response.status !== 200) {
    response.stream?.resume?.();
    return {
      status: 'error',
      code: 'http_error',
      verified: false,
      message: `下载 ${asset.url} 返回 HTTP ${response.status}`,
    };
  }

  const hash = crypto.createHash('sha256');
  let size = 0;
  const out = fs.createWriteStream(temp);
  try {
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        response.stream.destroy(Object.assign(new Error('已取消'), { code: 'ABORT_ERR' }));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      response.stream.on('data', (chunk) => {
        size += chunk.length;
        hash.update(chunk);
      });
      response.stream.on('error', reject);
      out.on('error', reject);
      out.on('finish', resolve);
      response.stream.pipe(out);
    });
    signal?.throwIfAborted?.();
    await fs.promises.rename(temp, dest);
  } catch (error) {
    out.destroy();
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    const aborted = error?.code === 'ABORT_ERR' || signal?.aborted === true;
    return {
      status: 'error',
      code: aborted ? 'aborted' : 'write_error',
      verified: false,
      message: aborted ? '下载已取消' : `写文件失败：${error?.message ?? error}`,
    };
  }

  const digest = hash.digest('hex');
  if (asset.sha256 && digest !== asset.sha256) {
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    return {
      status: 'error',
      code: 'checksum',
      verified: false,
      message: `sha256 不一致（期望 ${asset.sha256}，实际 ${digest}），已删除下载文件`,
    };
  }
  if (asset.size && size !== asset.size) {
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    return {
      status: 'error',
      code: 'size_mismatch',
      verified: false,
      message: `体积不一致（期望 ${asset.size}，实际 ${size}），已删除下载文件`,
    };
  }

  return { status: 'ok', path: dest, size, sha256: digest, verified: Boolean(asset.sha256) };
}

/**
 * 从 SDK tarball 里抽出 arm64 deb 到 `<dir>/deb_arm64/`。
 * 系统没有 tar 时返回 ok:false（不算下载失败），由调用方提示。
 */
export async function extractDebs({ tarball, dir }) {
  const target = path.join(dir, 'deb_arm64');
  try {
    await execFileAsync('tar', ['-tzf', tarball], { maxBuffer: 8 * MB });
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, reason: '系统没有 tar，跳过解包' };
    return { ok: false, reason: `tarball 读不了：${error?.message ?? error}` };
  }

  const staging = path.join(dir, `.debs-${process.pid}`);
  try {
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.mkdir(staging, { recursive: true });
    await execFileAsync('tar', ['-xzf', tarball, '-C', staging, '--wildcards', '*.deb'], { maxBuffer: 8 * MB });
    const names = (await fs.promises.readdir(staging)).filter((name) => name.endsWith('.deb'));
    if (names.length === 0) return { ok: true, files: [] };
    await fs.promises.mkdir(target, { recursive: true });
    const files = [];
    for (const name of names) {
      const from = path.join(staging, name);
      const to = path.join(target, name);
      await fs.promises.rename(from, to);
      files.push({ name, path: to, size: (await fs.promises.stat(to)).size });
    }
    return { ok: true, dir: target, files };
  } catch (error) {
    return { ok: false, reason: `抽 deb 失败：${error?.message ?? error}` };
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** 原子写清单（同目录 tmp + rename）。 */
export async function writeManifest(dir, text) {
  const file = path.join(dir, 'MANIFEST.txt');
  const temp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(temp, text, 'utf8');
  await fs.promises.rename(temp, file);
  return file;
}

/**
 * 工单监控的持久化：一个 watch 一个 JSON，放在 `$DSH_HOME/cp-tools/watch/`。
 *
 * 选择「全局状态目录」而不是会话工作区：巡检要在 Host 启动后自动恢复，
 * 不能依赖某个会话是否打开；每个 watch 自己记住创建时的 tokenDir。
 *
 * 写入一律 tmp + rename，避免 Host 被强杀时留下半截 JSON；坏文件改名隔离，
 * 不影响其它 watch。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { cpToolsStateDir } from '../../../shared/home.js';

export const WATCH_VERSION = 1;

export function defaultWatchDir() {
  return cpToolsStateDir('watch');
}

function isWatchId(value) {
  return /^w_[0-9a-f]{8}$/.test(String(value ?? ''));
}

/**
 * @param {{dir?:string, now?:()=>number, onWarn?:(msg:string,err?:Error)=>void}} [options]
 */
export function createWatchStore({ dir = defaultWatchDir(), now = Date.now, onWarn } = {}) {
  let chain = Promise.resolve();

  function enqueue(task) {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function ensureDir() {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  }

  function fileOf(id) {
    return path.join(dir, `${id}.json`);
  }

  async function writeAtomic(file, record) {
    await ensureDir();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  async function readFile(file) {
    const text = await fsp.readFile(file, 'utf8');
    const record = JSON.parse(text);
    if (!record || record.version !== WATCH_VERSION || !isWatchId(record.id) || !record.rootId) {
      throw new Error('watch 记录格式不对');
    }
    return record;
  }

  async function quarantine(file, error) {
    const target = `${file}.corrupt-${Date.now()}`;
    try {
      await fsp.rename(file, target);
      onWarn?.(`watch 文件损坏，已隔离：${target}（${error?.message ?? error}）`);
    } catch (renameError) {
      onWarn?.(`watch 文件损坏且无法隔离：${file}（${renameError?.message ?? renameError}）`);
    }
  }

  return {
    dir,

    newId() {
      return `w_${crypto.randomBytes(4).toString('hex')}`;
    },

    async list() {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      const out = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const file = path.join(dir, entry.name);
        try {
          out.push(await readFile(file));
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          await quarantine(file, error);
        }
      }
      out.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
      return out;
    },

    async get(id) {
      if (!isWatchId(id)) return null;
      try {
        return await readFile(fileOf(id));
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        await quarantine(fileOf(id), error);
        return null;
      }
    },

    async save(record) {
      if (!record || !isWatchId(record.id)) throw new Error('watch 记录缺 id');
      const payload = { ...record, version: WATCH_VERSION, updatedAt: new Date(now()).toISOString() };
      await enqueue(() => writeAtomic(fileOf(record.id), payload));
      return payload;
    },

    async remove(id) {
      if (!isWatchId(id)) return false;
      return enqueue(async () => {
        try {
          await fsp.unlink(fileOf(id));
          return true;
        } catch (error) {
          if (error?.code === 'ENOENT') return false;
          throw error;
        }
      });
    },

    /** 测试/host 关闭前清空写队列。 */
    async flush() {
      await chain;
    },
  };
}

/** 同步读一份 watch（给 CLI/测试用；运行期走 store）。 */
export function readWatchSync(file) {
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!record || record.version !== WATCH_VERSION) throw new Error('watch 记录版本不匹配');
  return record;
}

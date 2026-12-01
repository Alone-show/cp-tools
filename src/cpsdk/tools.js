/**
 * /cpsdk 的三个工具：按版本找包（主）、列版本、下载。
 *
 * 主功能是「**快速找到某个版本对应的包**」：`cpsdk_find` 并行查索引，直接给出
 * 文件名 + 直链 + 体积 + sha256，不落盘；下载是第二步，只有明确要文件时才用 `cpsdk_download`。
 *
 * 约定：
 *   - 只读 Nexus 的匿名聚合仓库（cp-apps → static-public），不写远端；
 *   - 版本不存在时只给候选，不自动换版本、不猜组件；
 *   - 下载落 `~/Downloads/cpsdk_<YYYYMMDD>`，体积/sha 一致就跳过（幂等）。
 */
import path from 'node:path';

import { cpToolsStateDir } from '../shared/home.js';
import { createNexus, classify } from './nexus.js';
import {
  compareVersions,
  displayVersion,
  fileNameOf,
  normalizeComponent,
  normalizeVersion,
  parseLibverText,
} from './resolve.js';
import { defaultDir, expandHome, extractDebs, fetchAsset, formatSize, writeManifest } from './download.js';

/** 设备上常见的一套；只是默认值，显式传 components 时以传参为准。 */
export const DEFAULT_COMPONENTS = ['cpbase', 'cpcomm', 'cpmedia', 'cputils'];

const STATUS = ['ok', 'partial', 'not_found', 'needs_input', 'forbidden', 'unreachable', 'error'];

function text(render) {
  return (_args, value) => {
    const lines = render(value);
    return [{ type: 'text', text: lines.filter(Boolean).join('\n') }];
  };
}

/** 丢掉 undefined，保证返回值可无损 JSON 化（DSH 对 undefined 属性会整次拒绝）。 */
function compact(value) {
  if (value === undefined) return null;
  return JSON.parse(
    JSON.stringify(value, (_key, item) => {
      if (item === undefined) return undefined;
      if (typeof item === 'number' && !Number.isFinite(item)) return null;
      return item;
    }) ?? 'null',
  );
}

/** 把顶层 render 改成契约要求的 output.render，并保证返回值可无损 JSON 化。 */
function tool(definition) {
  const { render, execute, ...rest } = definition;
  return {
    ...rest,
    output: { ...rest.output, render },
    async execute(args, exec) {
      return compact(await execute(args, exec));
    },
  };
}

function listOf(value) {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  return raw.map((item) => normalizeComponent(item)).filter(Boolean);
}

function defaultClient() {
  return createNexus({ cacheFile: path.join(cpToolsStateDir('cache'), 'nexus-cache.json') });
}

function shapeRequested(item) {
  return {
    component: item.component,
    version: item.version,
    display: displayVersion(item.version),
    key: item.key,
  };
}

function shapePackage(asset) {
  return {
    component: asset.component,
    version: asset.version,
    display: displayVersion(asset.version),
    file: fileNameOf(asset.path),
    repository: asset.repository,
    path: asset.path,
    url: asset.url,
    size: asset.size,
    sha256: asset.sha256,
    verified: Boolean(asset.sha256),
  };
}

function nexusHint(status) {
  if (status === 'forbidden') return '该仓库要登录：免登录请走 cp-apps / static-public；需要直连时设 DSH_NEXUS_USER / DSH_NEXUS_PASSWORD。';
  return '内网 Nexus 需直连（本工具已绕开环境代理）：确认能访问 https://nexus.cpinnov.run，或设 DSH_NEXUS_BASE 指向可达地址。';
}

/**
 * 把入参归一成「组件 → 版本」请求表。
 *
 * 支持三种写法（可组合）：
 *   1. `getprop`：`getprop | grep libver` 原文；
 *   2. `versions`：`{"cpbase":"2.0.5.9"}`；
 *   3. `version` + 可选 `components`：只给版本号，在多个组件里找「哪些有这个版本」。
 */
function collectRequested(args, { versionScan = false } = {}) {
  const ignored = [];
  const requested = [];
  const push = (component, version, key) => {
    if (!component || !version) return;
    if (requested.some((item) => item.component === component)) {
      ignored.push({ key: key ?? '', raw: '', reason: 'duplicate' });
      return;
    }
    requested.push({ component, version, key: key ?? '' });
  };

  if (typeof args.getprop === 'string' && args.getprop.trim()) {
    const parsed = parseLibverText(args.getprop);
    for (const item of parsed.requested) push(item.component, item.version, item.key);
    ignored.push(...parsed.ignored);
  }
  if (args.versions && typeof args.versions === 'object' && !Array.isArray(args.versions)) {
    for (const [key, value] of Object.entries(args.versions)) {
      const component = normalizeComponent(key);
      const version = normalizeVersion(value);
      if (!component || !version) {
        ignored.push({ key, raw: String(value ?? ''), reason: !component ? 'bad-component' : 'bad-version' });
        continue;
      }
      push(component, version, key);
    }
  }
  // 单组件简写：component + version
  if (args.component && args.version) {
    const component = normalizeComponent(args.component);
    const version = normalizeVersion(args.version);
    if (!component || !version) {
      ignored.push({ key: String(args.component ?? ''), raw: String(args.version ?? ''), reason: !component ? 'bad-component' : 'bad-version' });
    } else {
      push(component, version, `${component}=${args.version}`);
    }
  }

  if (requested.length === 0 && versionScan) {
    const version = normalizeVersion(args.version);
    const components = listOf(args.components);
    const target = components.length > 0 ? components : [...DEFAULT_COMPONENTS];
    if (version) for (const component of target) push(component, version, `version=${args.version}`);
  }

  const wanted = listOf(args.components);
  return {
    requested: wanted.length > 0 ? requested.filter((item) => wanted.includes(item.component)) : requested,
    ignored,
  };
}

/** 并行/顺序定位制品；网络类错误统一上抛，由工具转成 status。 */
async function resolveAssets(nx, items, { parallel = true } = {}) {
  const resolved = [];
  const missing = [];
  const failures = [];
  const work = async (item) => {
    try {
      return { item, asset: await nx.asset(item.component, item.version) };
    } catch (error) {
      return { item, error };
    }
  };

  let results;
  if (parallel) {
    results = await Promise.all(items.map(work));
  } else {
    results = [];
    for (const item of items) results.push(await work(item));
  }

  for (const result of results) {
    if (result.error) {
      const cls = classify(result.error);
      if (['unreachable', 'forbidden'].includes(cls.status)) {
        const fatal = new Error(cls.message);
        fatal.status = cls.status;
        throw fatal;
      }
      failures.push({ component: result.item.component, message: cls.message });
      continue;
    }
    if (result.asset.status === 'ok') resolved.push(result.asset);
    else missing.push({ component: result.item.component, version: result.item.version, published: false });
  }
  return { resolved, missing, failures };
}

/** 取某组件最新若干版本（只用于「找不到时给候选」）。 */
async function availableVersions(nx, component, limit = 5) {
  try {
    const data = await nx.versions(component);
    return data.versions.slice(0, limit).map((item) => item.version);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * cpsdk_find：主功能，按版本找包，不下载
 * ------------------------------------------------------------------ */

export function findTool(deps = {}) {
  const makeClient = deps.createClient ?? defaultClient;
  return tool({
    name: 'cpsdk_find',
    description:
      '按版本快速找 Nexus 上对应的 CP SDK 包：输入设备 getprop 的 libver（cpbase / cpcomm / cpmedia / cputils）'
      + '或组件→版本表，直接返回包文件名、直链、体积与索引 sha256，不下载、不落盘。'
      + '也支持只给一个版本号（version，配合 components 可扫描哪些组件有这个版本）。并行查索引，通常 1 秒内返回。'
      + '这是 /cpsdk 的默认动作：先找到包；要文件再用 cpsdk_download。只读 Nexus，不猜版本。',
    parameters: {
      type: 'object',
      properties: {
        getprop: {
          type: 'string',
          description:
            '设备 getprop 原文（`adb shell getprop | grep libver` 的输出），可含 `[persist.hw.cpbase.serv.libver]: [V2.0.5.9]` 这类行',
        },
        versions: {
          type: 'object',
          description: '显式版本表，例 {"cpbase":"2.0.5.9","cpmedia":"V2.0.5.9"}',
          additionalProperties: { type: 'string' },
        },
        version: {
          type: 'string',
          description: '只给版本号（如 "2.0.5.9"）：在 components（默认四个组件）里找哪些有这个版本；也可与 component 搭配成单组件查询',
        },
        component: { type: 'string', description: '单组件名，搭配 version 使用，如 cpmedia' },
        components: { type: 'array', items: { type: 'string' }, description: '限定组件范围（默认解析出来的全部；version 扫描时默认四个）' },
        suggest: { type: 'boolean', description: '找不到时是否带该组件现有版本候选（多一次请求），默认 false' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: STATUS },
          message: { type: 'string' },
          base: { type: 'string' },
          repos: { type: 'array', items: { type: 'string' } },
          mode: { type: 'string', enum: ['getprop', 'versions', 'version-scan'] },
          requested: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                display: { type: 'string' },
                key: { type: 'string' },
              },
            },
          },
          packages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                display: { type: 'string' },
                file: { type: 'string' },
                repository: { type: 'string' },
                path: { type: 'string' },
                url: { type: 'string' },
                size: { type: 'integer' },
                sha256: { type: 'string' },
                verified: { type: 'boolean' },
              },
            },
          },
          missing: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                published: { type: 'boolean' },
                available: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          ignored: {
            type: 'array',
            items: {
              type: 'object',
              properties: { key: { type: 'string' }, raw: { type: 'string' }, reason: { type: 'string' } },
            },
          },
          hint: { type: 'string' },
        },
      },
    },
    render: text((r) => {
      if (r.status === 'needs_input') return ['没有解析到任何 libver 版本。', r.hint ?? ''];
      if (r.status === 'unreachable' || r.status === 'forbidden') return [`查询失败（${r.status}）：${r.message ?? ''}`, r.hint ?? ''];
      const lines = [`Nexus：${r.base}（${(r.repos ?? []).join(' → ')}）`];
      if ((r.packages ?? []).length > 0) {
        lines.push(`找到 ${r.packages.length} 个包：`);
        for (const item of r.packages) {
          lines.push(`- ${item.component} ${item.display}  ${formatSize(item.size)}  ${item.file}${item.verified ? '' : '  （索引无 sha256）'}`);
          lines.push(`  ${item.url}`);
        }
      }
      if ((r.missing ?? []).length > 0) {
        lines.push(r.mode === 'version-scan' ? '这些组件没有该版本：' : '找不到：');
        for (const item of r.missing) {
          lines.push(
            `- ${item.component} ${displayVersion(item.version)}${item.available?.length ? `  —— 现有：${item.available.map((v) => displayVersion(v)).join('、')}` : ''}`,
          );
        }
      }
      if (r.message) lines.push(`说明：${r.message}`);
      if (r.hint) lines.push(`提示：${r.hint}`);
      return lines;
    }),
    async execute(args = {}) {
      const nx = makeClient();
      const mode =
        typeof args.getprop === 'string' && args.getprop.trim()
          ? 'getprop'
          : args.version && !args.versions
            ? 'version-scan'
            : 'versions';
      const { requested, ignored } = collectRequested(args, { versionScan: true });

      if (requested.length === 0) {
        return {
          status: 'needs_input',
          ignored,
          hint:
            '传 getprop（`adb shell getprop | grep libver` 原文）、versions（{"cpbase":"2.0.5.9"}），'
            + '或 version（如 "2.0.5.9"，扫描哪些组件有这个版本）。',
        };
      }

      try {
        const { resolved, missing, failures } = await resolveAssets(nx, requested, { parallel: true });
        if (args.suggest === true) {
          for (const item of missing) item.available = await availableVersions(nx, item.component);
        }
        const confirmed = mode === 'version-scan' ? resolved.length > 0 : resolved.length > 0 && missing.length === 0;
        return {
          status: resolved.length === 0 ? 'not_found' : confirmed ? 'ok' : 'partial',
          base: nx.base,
          repos: nx.repos,
          mode,
          requested: requested.map(shapeRequested),
          packages: resolved.map(shapePackage),
          missing,
          ignored,
          message: failures.length > 0 ? failures.map((item) => `${item.component}: ${item.message}`).join('；') : undefined,
          hint:
            mode === 'version-scan'
              ? 'version-scan 只表示「这个版本号在哪些组件上发布过」，不能反推一套配套版本；配套仍以设备 getprop 为准。'
              : missing.length > 0
                ? '版本号不存在时不要自动换成别的版本：确认 getprop 原文，或 suggest:true 拿候选。'
                : undefined,
        };
      } catch (error) {
        const status = error?.status ?? classify(error).status;
        return { status, message: error?.message ?? classify(error).message, hint: nexusHint(status) };
      }
    },
  });
}

/* ------------------------------------------------------------------ *
 * cpsdk_versions：列已发布版本
 * ------------------------------------------------------------------ */

export function versionsTool(deps = {}) {
  const makeClient = deps.createClient ?? defaultClient;
  return tool({
    name: 'cpsdk_versions',
    description:
      '列出 Nexus 上 CP SDK 各组件（cpbase / cpcomm / cpmedia / cputils，或任意组件名）的已发布版本，按语义版本从新到旧。'
      + '用于「现在都有哪些版本 / 设备这版是不是最新 / 该下哪个版本」。只读匿名仓库 cp-apps，不下载任何文件。'
      + '结果缓存 1 小时，refresh:true 强制刷新。',
    parameters: {
      type: 'object',
      properties: {
        components: {
          type: 'array',
          items: { type: 'string' },
          description: '组件名列表，默认 cpbase / cpcomm / cpmedia / cputils',
        },
        refresh: { type: 'boolean', description: '忽略缓存，重新抓 Nexus 索引，默认 false' },
        limit: { type: 'integer', description: '每个组件最多列多少个版本（默认 200，只影响返回，不影响排序）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: STATUS },
          message: { type: 'string' },
          base: { type: 'string' },
          repos: { type: 'array', items: { type: 'string' } },
          components: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                latest: { type: 'string' },
                count: { type: 'integer' },
                fromCache: { type: 'boolean' },
                versions: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          failures: {
            type: 'array',
            items: {
              type: 'object',
              properties: { component: { type: 'string' }, status: { type: 'string' }, message: { type: 'string' } },
            },
          },
        },
      },
    },
    render: text((r) => {
      if (r.status !== 'ok' && r.status !== 'partial') return [`版本查询失败（${r.status}）：${r.message ?? ''}`];
      const lines = [`Nexus：${r.base}（${r.repos.join(' → ')}）`];
      for (const item of r.components ?? []) {
        lines.push(
          `- ${item.component}: 最新 ${displayVersion(item.latest)}，共 ${item.count} 个版本${item.fromCache ? '（缓存）' : ''}`,
        );
        const shown = (item.versions ?? []).slice(0, 12).map((v) => displayVersion(v));
        if (shown.length > 0) lines.push(`  ${shown.join('、')}${item.count > shown.length ? ' …' : ''}`);
      }
      for (const failure of r.failures ?? []) lines.push(`- ${failure.component}: ${failure.status} — ${failure.message}`);
      return lines;
    }),
    async execute(args = {}) {
      const components = listOf(args.components);
      const target = components.length > 0 ? components : [...DEFAULT_COMPONENTS];
      const limit = Math.max(1, Math.min(500, Number(args.limit ?? 200) || 200));
      const nx = makeClient();
      const out = { status: 'ok', base: nx.base, repos: nx.repos, components: [], failures: [] };
      for (const component of target) {
        try {
          const data = await nx.versions(component, { refresh: args.refresh === true });
          out.components.push({
            component,
            latest: data.latest,
            count: data.count,
            fromCache: data.fromCache,
            versions: data.versions.slice(0, limit).map((item) => item.version),
          });
        } catch (error) {
          const cls = classify(error);
          out.failures.push({ component, status: cls.status, message: cls.message });
        }
      }
      if (out.components.length === 0 && out.failures.length > 0) {
        out.status = out.failures.every((item) => item.status === 'unreachable') ? 'unreachable' : 'error';
        out.message = out.failures.map((item) => `${item.component}: ${item.message}`).join('；');
      } else if (out.failures.length > 0) {
        out.status = 'partial';
      }
      return out;
    },
  });
}

/* ------------------------------------------------------------------ *
 * cpsdk_download：找到并下载
 * ------------------------------------------------------------------ */

export function downloadTool(deps = {}) {
  const makeClient = deps.createClient ?? defaultClient;
  const now = deps.now ?? (() => new Date());
  return tool({
    name: 'cpsdk_download',
    description:
      '把设备上报的 CP SDK 版本（getprop 里的 persist.hw.<组件>.serv.libver）解析成 Nexus 制品并下载到本地。'
      + '每个组件下载 `<组件>-v<版本>.tar.gz`（内含 Android/linux 32+64bit 库与 arm64 deb），'
      + '默认落 ~/Downloads/cpsdk_<YYYYMMDD>/，用 Nexus 索引的 sha256 校验，重复运行幂等跳过。'
      + '只是「找包」不要调用本工具——先用 cpsdk_find 拿直链。版本不存在时只返回候选、不自动换版本；只读 Nexus，不刷机、不出包。',
    parameters: {
      type: 'object',
      properties: {
        getprop: {
          type: 'string',
          description:
            '设备 getprop 原文（`adb shell getprop | grep libver` 的输出），可含 `[persist.hw.cpbase.serv.libver]: [V2.0.5.9]` 这类行；也接受 key=value',
        },
        versions: {
          type: 'object',
          description: '显式版本表，例 {"cpbase":"2.0.5.9","cpmedia":"V2.0.5.9"}；与 getprop 同时给时 getprop 优先',
          additionalProperties: { type: 'string' },
        },
        components: {
          type: 'array',
          items: { type: 'string' },
          description: '只处理这些组件（默认解析出来的全部）',
        },
        dir: { type: 'string', description: '下载目录，默认 ~/Downloads/cpsdk_<YYYYMMDD>；支持 ~ 开头' },
        withDeb: { type: 'boolean', description: '是否把 tarball 里的 arm64 deb 抽到 deb_arm64/，默认 false' },
        force: { type: 'boolean', description: '已存在也重新下载，默认 false（体积+sha 一致就跳过）' },
        dryRun: { type: 'boolean', description: '只解析与定位，不下载、不落盘，默认 false' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: STATUS },
          message: { type: 'string' },
          dir: { type: 'string' },
          dryRun: { type: 'boolean' },
          requested: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                display: { type: 'string' },
                key: { type: 'string' },
              },
            },
          },
          resolved: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                repository: { type: 'string' },
                path: { type: 'string' },
                url: { type: 'string' },
                size: { type: 'integer' },
                sha256: { type: 'string' },
              },
            },
          },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                path: { type: 'string' },
                size: { type: 'integer' },
                sha256: { type: 'string' },
                verified: { type: 'boolean' },
                skipped: { type: 'boolean' },
              },
            },
          },
          missing: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                component: { type: 'string' },
                version: { type: 'string' },
                available: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          updates: {
            type: 'array',
            items: {
              type: 'object',
              properties: { component: { type: 'string' }, current: { type: 'string' }, latest: { type: 'string' } },
            },
          },
          debs: {
            type: 'array',
            items: {
              type: 'object',
              properties: { component: { type: 'string' }, dir: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } },
            },
          },
          ignored: {
            type: 'array',
            items: {
              type: 'object',
              properties: { key: { type: 'string' }, raw: { type: 'string' }, reason: { type: 'string' } },
            },
          },
          manifest: { type: 'string' },
          hint: { type: 'string' },
        },
      },
    },
    render: text((r) => {
      if (r.status === 'needs_input') return ['没有解析到任何 libver 版本。', r.hint ?? ''];
      const lines = [];
      if (r.dir) lines.push(`${r.dryRun ? '（dry-run，不落盘）' : ''}目录：${r.dir}`);
      if ((r.requested ?? []).length > 0) {
        lines.push('请求：');
        for (const item of r.requested) {
          lines.push(`- ${item.component} ${item.display ?? displayVersion(item.version)}${item.key ? `  (${item.key})` : ''}`);
        }
      }
      if ((r.files ?? []).length > 0) {
        lines.push('已下载：');
        for (const file of r.files) {
          lines.push(
            `- ${path.basename(file.path)}  ${formatSize(file.size)}  ${file.skipped ? '已存在，跳过' : file.verified ? 'sha256 校验通过' : '未校验（索引无 sha256）'}`,
          );
        }
      }
      if ((r.resolved ?? []).length > 0 && r.dryRun) {
        lines.push('可下载：');
        for (const item of r.resolved) lines.push(`- ${item.component} ${displayVersion(item.version)}  ${formatSize(item.size)}  ${item.url}`);
      }
      if ((r.missing ?? []).length > 0) {
        lines.push('找不到：');
        for (const item of r.missing) {
          lines.push(
            `- ${item.component} ${displayVersion(item.version)}${item.available?.length ? `  —— 现有：${item.available.map((v) => displayVersion(v)).join('、')}` : ''}`,
          );
        }
      }
      if ((r.updates ?? []).length > 0) {
        lines.push('提示（比设备新）：');
        for (const item of r.updates) lines.push(`- ${item.component}: ${displayVersion(item.current)} → ${displayVersion(item.latest)}`);
      }
      if ((r.debs ?? []).length > 0) {
        for (const item of r.debs) {
          if (item.files?.length) lines.push(`deb（${item.component}）：${item.dir}  ${item.files.join('、')}`);
        }
      }
      if (r.manifest) lines.push(`清单：${r.manifest}`);
      if (r.message) lines.push(`说明：${r.message}`);
      if (r.hint) lines.push(`提示：${r.hint}`);
      return lines;
    }),
    async execute(args = {}, exec = {}) {
      const nx = makeClient();
      const { requested, ignored } = collectRequested(args);
      if (requested.length === 0) {
        return {
          status: 'needs_input',
          ignored,
          hint:
            '传 getprop（`adb shell getprop | grep libver` 的原文）或 versions（如 {"cpbase":"2.0.5.9"}）。'
            + `已知组件：${DEFAULT_COMPONENTS.join(' / ')}`,
        };
      }

      const dir = expandHome(args.dir) || defaultDir(now());
      const dryRun = args.dryRun === true;

      let resolved;
      let missing;
      let failures;
      try {
        ({ resolved, missing, failures } = await resolveAssets(nx, requested, { parallel: false }));
      } catch (error) {
        const status = error?.status ?? classify(error).status;
        return { status, message: error?.message ?? classify(error).message, dir, ignored, hint: nexusHint(status) };
      }
      for (const item of missing) item.available = await availableVersions(nx, item.component);

      const out = {
        status: 'ok',
        dir,
        dryRun,
        requested: requested.map(shapeRequested),
        resolved: resolved.map((asset) => ({
          component: asset.component,
          version: asset.version,
          repository: asset.repository,
          path: asset.path,
          url: asset.url,
          size: asset.size,
          sha256: asset.sha256,
        })),
        files: [],
        missing,
        updates: [],
        debs: [],
        ignored,
        manifest: undefined,
        message: undefined,
        hint: undefined,
      };

      // 版本提示：只提示，不替用户换版本
      for (const item of requested) {
        try {
          const data = await nx.versions(item.component);
          if (data.latest && compareVersions(data.latest, item.version) > 0) {
            out.updates.push({ component: item.component, current: item.version, latest: data.latest });
          }
        } catch {
          /* 提示失败无所谓 */
        }
      }

      if (failures.length > 0) out.message = failures.map((item) => `${item.component}: ${item.message}`).join('；');

      if (dryRun) {
        out.status = missing.length > 0 ? (resolved.length > 0 ? 'partial' : 'not_found') : 'ok';
        return out;
      }

      for (const asset of resolved) {
        exec?.signal?.throwIfAborted?.();
        const file = await fetchAsset({ nx, asset, dir, force: args.force === true, signal: exec?.signal });
        if (file.status === 'error') {
          out.status = 'partial';
          out.message = [out.message, `${asset.component}: ${file.message}`].filter(Boolean).join('；');
          continue;
        }
        out.files.push({
          component: asset.component,
          version: asset.version,
          path: file.path,
          size: file.size,
          sha256: file.sha256,
          verified: file.verified,
          skipped: file.status === 'skipped',
        });

        if (args.withDeb === true && String(file.path).endsWith('.tar.gz')) {
          const deb = await extractDebs({ tarball: file.path, dir });
          if (deb.ok) {
            if ((deb.files ?? []).length > 0) {
              out.debs.push({ component: asset.component, dir: deb.dir, files: deb.files.map((entry) => entry.name) });
            }
          } else {
            out.debs.push({ component: asset.component, dir: '', files: [], message: deb.reason });
          }
        }
      }

      if (missing.length > 0) out.status = out.files.length > 0 ? 'partial' : 'not_found';
      if (out.files.length === 0 && failures.length > 0) out.status = 'error';

      if (out.files.length > 0) {
        try {
          out.manifest = await writeManifest(dir, manifestText({ nx, out, requested, now: now() }));
        } catch (error) {
          out.message = [out.message, `清单写入失败：${error?.message ?? error}`].filter(Boolean).join('；');
        }
      }

      if (missing.length > 0) {
        out.hint = '版本号不存在时不要自动换成别的版本：确认设备 getprop 原文，或从 available 里让用户选。';
      }
      return out;
    },
  });
}

function manifestText({ nx, out, requested, now }) {
  const lines = [
    '# CP SDK 下载清单',
    `# 来源：${nx.base}（${nx.repos.join(' → ')}）`,
    `# 时间：${now.toISOString()}`,
    '',
    '组件                 版本         体积          文件',
  ];
  for (const file of out.files) {
    lines.push(
      `${file.component.padEnd(20)} ${displayVersion(file.version).padEnd(12)} ${formatSize(file.size).padEnd(12)} ${path.basename(file.path)}`,
    );
  }
  if (out.files.length === 0) lines.push('（本次没有下载任何文件）');
  lines.push('', '# 请求');
  for (const item of requested) lines.push(`# ${item.component} ${displayVersion(item.version)}${item.key ? `  (${item.key})` : ''}`);
  if (out.missing.length > 0) {
    lines.push('', '# 未找到');
    for (const item of out.missing) {
      lines.push(`# ${item.component} ${displayVersion(item.version)}${item.available.length ? `  现有：${item.available.join(', ')}` : ''}`);
    }
  }
  lines.push('', '# 明细');
  for (const file of out.files) {
    lines.push(`${file.sha256 ?? '-'}  ${String(file.size).padStart(10)}  ${path.basename(file.path)}  ${file.skipped ? '(已存在)' : ''}`.trim());
  }
  if (out.debs.length > 0) {
    lines.push('', '# deb_arm64');
    for (const item of out.debs) if (item.files.length) lines.push(`${item.component}: ${item.files.join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

export const TOOL_FACTORIES = [findTool, versionsTool, downloadTool];

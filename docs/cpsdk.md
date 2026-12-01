# CP SDK 版本查找与下载（skill `cpsdk`，调用命令 `/cpsdk`）

> 2026-12-01 新增的第七个子插件。起因：设备侧只报 `persist.hw.<组件>.serv.libver`，
> 而 SDK 制品在 Nexus 的 `cpsdk/<组件>/v<版本>/` 下，靠人肉拼 URL、试仓库、算校验很容易下错版本。
> 本子插件把「设备版本 → 制品 → 本地文件」这条链路固化，默认幂等、带 sha256、失败可解释。

## 结构

| 文件 | 角色 |
|---|---|
| `src/cpsdk/index.js` | Cordis 子插件 `cp-sdk`：注册 skill、两个门控工具、`/cpsdk` 命令 |
| `src/cpsdk/skills/cpsdk/SKILL.md` | SOP：何时用 → 取设备版本 → 工具用法 → 产物 → 状态处置 → 版本配套 → 边界 |
| `src/cpsdk/nexus.js` | Nexus 只读客户端：search 分页枚举、索引/HEAD 定位、直连传输（绕环境代理） |
| `src/cpsdk/resolve.js` | getprop 解析、组件与版本归一、路径候选、版本比较（纯函数） |
| `src/cpsdk/download.js` | 流式下载 + sha256 + `.part` 原子落盘 + 抽 deb + 清单 |
| `src/cpsdk/tools.js` | `cpsdk_versions` / `cpsdk_download` 两个工具定义 |

## 接口事实（2026-11-30 实测）

- 制品路径：`/repository/<repo>/cpsdk/<组件>/v<版本>/<组件>-v<版本>.tar.gz`
- 匿名仓库：`cp-apps`、`static-public`（聚合）；`linux-apps` 匿名读 **401**，不要直连
- 发现接口：`GET /service/rest/v1/search/assets?repository=<repo>&q=cpsdk/<组件>`，分页
  `continuationToken`；命中项带 `fileSize` 与 `checksum.sha256`（与文件一致）
  - `repository=linux-apps` 的 search 会 **403**，枚举只用聚合仓库
  - `q` 是路径子串匹配，会混进 `cp-sdk-test-tools-*` 与 commit hash 目录，必须按
    `^/cpsdk/<组件>/<版本目录>/<组件>-<版本>.tar.gz$` 精确过滤（版本目录以数字开头）
- 代理：本机 `NODE_USE_ENV_PROXY=1` + `https_proxy=127.0.0.1:7897` 会让内网 Nexus 在 TLS 阶段被 reset；
  客户端用 `node:https` + `agent: false` 直连（同 `src/firmware/alist.js` 的处理）

## 三个工具

### `cpsdk_find`（主功能）

- 入参：`getprop` / `versions` / `version`（+`components` / `component` / `suggest`）
- 出参：`packages[]`（component / version / file / url / size / sha256 / verified）、`missing[]`、`mode`
- 并行查索引定位，**不落盘**；`version` 模式扫描「哪些组件发布过这个版本」
- 找不到时默认不给候选（省一次请求），`suggest: true` 才附上该组件现有版本

### `cpsdk_versions`

- 入参：`components`（默认 cpbase/cpcomm/cpmedia/cputils）、`refresh`、`limit`
- 出参：每组件 `latest` / `count` / `versions[]`（语义版本降序）/ `fromCache`
- 缓存：`~/.dsh/cp-tools/cache/nexus-versions.json`，TTL 1 小时（`DSH_CPSDK_TTL_MS`）
- 仓库全 403 → `forbidden`；DNS/超时 → `unreachable`；单个组件失败不影响其它组件（`partial`）

### `cpsdk_download`

- 前提：用户要文件时才用；只是找包走 `cpsdk_find`
- 入参：`getprop`（原文）/ `versions`（显式表）、`components`、`dir`、`withDeb`、`force`、`dryRun`
- 流程：解析 → 归一 → 索引定位（无索引则 HEAD 兜底）→ 流式下载 → sha256 校验 → 写 `MANIFEST.txt`
- 产物：`<组件>-v<版本>.tar.gz`；`withDeb` 时 `deb_arm64/*.deb`；同目录 `MANIFEST.txt`
- 幂等：已存在且体积+sha 一致 → `skipped`；`force: true` 覆盖
- 缺失版本：`missing[].available` 给该组件最新 5 个版本，**不自动替换**
- 下载前 `statfs` 查空间；失败/中断删 `.part`，不留半截正式文件

## 归一口径

- 组件：属性名尾部 `libver` 前一段，`serv.` 可省略（`persist.hw.cpbase.serv.libver` → `cpbase`）
- 版本：去 `V`/方括号/引号；路径上用 `v` 前缀；`2.0.5` 与 `2.0.5.0` 互为候选（两种目录历史都存在过）
- 同一组件在输入里出现多次：只认第一条，其余进 `ignored`（`duplicate`）
- 只有 `getprop <key>` 打出的孤立值（无属性名）无法判断组件 → `needs_input`

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_NEXUS_BASE` | Nexus 根地址，默认 `https://nexus.cpinnov.run` |
| `DSH_NEXUS_REPOS` | 仓库顺序，默认 `cp-apps,static-public` |
| `DSH_NEXUS_USER` / `DSH_NEXUS_PASSWORD` | 可选 Basic 认证（直连 `linux-apps` 时才需要） |
| `DSH_CPSDK_DOWNLOAD_DIR` | 下载根目录，默认 `~/Downloads` |
| `DSH_CPSDK_TTL_MS` | 版本枚举缓存 TTL，默认 1 小时 |

## 测试

```bash
node --test test/cpsdk/parse.test.mjs      # getprop / 归一 / 版本比较 / 路径候选
node --test test/cpsdk/nexus.test.mjs      # 分页、过滤、索引/HEAD、403、unreachable、非法组件
node --test test/cpsdk/download.test.mjs   # 落盘、幂等、校验失败、403、abort、抽 deb
node --test test/cpsdk/tools.test.mjs      # 端到端（假 Nexus）、dryRun、缺失版本、components
node test/cpsdk/smoke.mjs                  # 插件契约：skill / 两个工具 / 命令
```

在线真跑（需要能访问内网 Nexus）：

```bash
node --input-type=module - <<'JS'
import { downloadTool } from './src/cpsdk/tools.js';
const tool = downloadTool();
const r = await tool.execute({ getprop: `[persist.hw.cpbase.serv.libver]: [V2.0.5.9]` , dir: '/tmp/cpsdk-live' });
console.log(r.status, r.files);
JS
```

## 已知边界

- 不做刷机、U 盘包、固件查询：分别走 `/flash`、`/cpservice`、`/firmware`。
- 不写 Nexus、不删制品、不执行 `dpkg -i`（装包由用户在设备侧做）。
- 版本「是不是一套」只做提示（CI test-tools 文件名 + 最新版本），最终以设备 getprop 为准。
- `version` 扫描只回答「这个版本号在哪些组件上发布过」，不能反推配套组合。

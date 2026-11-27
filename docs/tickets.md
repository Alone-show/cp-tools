> **合并后说明（2026-11-09）**：本文件是合并前的详细说明，保留作为子插件文档。
> 包名已改为 `@local/cp-tools`，入口为 `@local/cp-tools/{docs,firmware,cpservice}`；
> 源码路径已移到 `src/<子插件>/`，固定流程改用 `scripts/` 下的脚本。安装与总览见根 `README.md`。

# tickets

DeepSeek Harness 插件：一个 `/tickets` 命令入口（或模型加载 `tickets` skill），覆盖两件事：

1. **TB 版本任务/子任务**：当前版本和历史版本任务下的子任务，标 **已解决 / 待解决 / 已拒绝 / 暂挂起**，并挂回父版本任务。
2. **修复判定**：在 alist `/PROD` 的 `commit-logs.txt` 里判断 bug 是否修进客户正式版，比对其它机型/系统/芯片，并附带 TB 子任务证据。

```text
/tickets spring2pro 安卓
/tickets 问题 spring2pro 摄像头断层 --status open
/tickets 修复 摄像头热插拔断层 spring2pro
/tickets sync
```

**触发方式**：可以直接用自然语言问（「这个摄像头问题解决了吗」「单卡显示两个卡的任务号是多少」），也可以输入 `/tickets ...` 作为显式入口。0.5.1 起取消了 `/tickets` 强约束，不再有宿主侧闸门。

## 快速路径：每次都实时刷新，不用先 sync

- 默认客户 **CP**；`-c '*'` / 「所有客户」不限。
- `ticket_search` **每次调用都实时核对**：
  - 按机型搜 TB 并补拉版本父任务详情（搜索接口不返回阶段），刚归档的版本立刻可见；
  - 实时扫描 alist `/PROD` 匹配目录（`DSH_ALIST_TTL_MS=0`，不复用 24h 目录缓存），补齐版本与直链；
  - 单次约 **3–8 秒**；`liveChecked=false` 表示实时核对失败，会回退本地索引快照并在 note 里写明快照时间。
- `ticket_search` 默认**每次实时** TB 搜索（约 **2–6 秒**），实时失败才回退本地索引；
  - 用户明确要「全量/历史所有/完整状态」→ `source: "index"` / `full: true`，没有索引时先 `/tickets sync`（约 60–90 秒）。
- `ticket_bug_*` 仍使用 `.fixfinder` 的 commit 索引；只看某个型号时可用 `only` 收窄 sync。
- 离线/排查可用 `DSH_FIRMWARE_NO_PROBE=1` 关闭实时探测，退回旧行为（结果来自本地索引）。

## 工具

`ticket_search` 支持 `scope=tasks`（全部工单，含无子任务/无客户字段的 ITR/缺陷单，返回 TB `#uniqueId`）与 `scope=issues`（版本任务下的子任务状态）。

| 工具 | 用途 |
|---|---|
| `ticket_search` | TB 当前/历史版本任务的子任务状态（已解决/待解决/已拒绝/暂挂起）；`scope=tasks` 查全部工单 |
| `ticket_task` | 任务链接/24 位 id → 阶段、执行人、正文基础信息（机型/OS版本/订单）、全部评论、附件（可下载） |
| `ticket_watch` | 后台盯单：本任务 + 子任务 + 关联任务（递归有上限）的状态/进展/评论/附件变化；默认 5 分钟巡检，有变化才通知会话（可选 IM） |
| `ticket_sync` | 拉 TB 看板 + 子任务，建全量索引（可选 `issues:false` / `force:true`） |
| `ticket_login` | 刷新 Teambition 登录凭据 |
| `ticket_bug_check` | bug → 疑似修复提交、是否进入客户正式版、跨机型/系统/芯片覆盖；默认附带 TB 证据 |
| `ticket_bug_models` | alist 产品线的机型探测（`SPRING2PRO → SP2-10PRO`） |
| `ticket_bug_log` | 原样列出某个范围的 PROD 提交标题 |
| `ticket_bug_matrix` | 给定 hash / 工单号 / 标题，输出产品线覆盖矩阵 |
| `ticket_bug_sync` | 同步 alist `/PROD` 的 commit 索引（只读） |

固件版本、线刷/OTA 直链的查询见 [`docs/firmware.md`](firmware.md)（`/firmware`），本子插件不返回固件链接。
「刷到工单版本并装评论里的客户程序」走第二个 skill `repro`（`/repro`），它只做串联，不重复实现固件与刷写。

## ticket_watch（盯单）

```text
ticket_watch { action: "create", task: "<链接>", preset: "standard" }
```

- 监控范围：根任务 + 子任务 + 关联任务（`objectlinks`），深度/节点双上限（默认 2 层、30 节点），按 id 去重，环不会死循环。
- 状态：`~/.dsh/cp-tools/watch/w_xxxxxxxx.json`，Host 启动后自动恢复；每个 watch 记住创建时的 TB 凭据目录。
- 巡检：30s 扫一次到期项，默认 5 分钟/次；稳态每个节点只抓 1 次 detail，`updated`/counts 变了才深抓评论、子任务、关联。
- 通知：默认唤醒登记 watch 的会话（`agent.followup`，会话内折叠通知）；可 `notify="im:<botId>/<targetId>"` 直投 IM；会话不在时进未读队列。
- 无变化不通知；创建基线时静默；登录态过期只提示一次并暂停，恢复后自动继续。
- `action`：`create` / `list` / `check` / `update` / `stop` / `channels` / `read`。

## ticket_search

```text
/tickets 问题 <机型> [系统] [--status open|done|rejected|all] [关键词]
```

| 参数 | 说明 |
|---|---|
| `model` | 机型；只给 `query` 时可以省略 |
| `system` / `customer` | 系统；客户默认 CP，`*` 不限 |
| `status` | `all`（默认）/ `open` / `done` / `rejected` |
| `query` | 现象关键词；对子任务标题 + 备注做自然语言匹配 |
| `stage` | 父版本任务阶段过滤 |
| `limit` / `subtaskLimit` | 版本数（默认 5）/ 每版本子任务数（默认 30） |
| `source` | `auto`（默认）/ `live` 实时 / `index` 全量索引 |
| `pages` | 实时搜索翻页数，默认 2（每页 10 条） |

状态口径：

| outcome | 判定 |
|---|---|
| 已解决 | `isDone=true` 且状态不含拒绝类 |
| 待解决 | `isDone=false`（含 `完成待验证`） |
| 暂挂起 | 状态含「挂起」 |
| 已拒绝 | 状态含「拒绝 / 不解决 / 不执行」 |

只检索**版本任务及其子任务**：父任务需有 `固件版本` 字段、标题含 `【版本迭代】`，或带固件链接；CPDoc、release plan 等非版本任务不进入。

实时搜索（`source: live`）只覆盖 TB 搜索接口命中的任务，单页 10 条；要完整历史/全量状态用 `source: index`，先 `/tickets sync`。

## ticket_bug_check（原 fix-finder）

判定流程：机型探测 → 选客户线 → commit 标题自然语言检索 → 客户线是否包含该提交 → 是否被 revert → 是否已进正式版。

| verdict | 含义 |
|---|---|
| `fixed_released` | 修复已进入客户产品线正式版 |
| `fixed_other_line_only` | 只在其它机型/系统/芯片出现，客户线未合入 |
| `found_unscoped` | 找到疑似修复但未指定机型 |
| `needs_model` | 机型没唯一确定 |
| `needs_baseline` | 该芯片+客户+系统没有产品线 |
| `not_found` | 没有匹配提交 |

结论是「疑似」，需要研发复核代码；日志只有标题没有 diff。

`include_tb`（默认 true）会附带同型号/客户的 TB 子任务证据，并在两边不一致时提示：

- 代码已发版但 TB 仍有待解决 → 确认是否同一问题 / TB 未关闭；
- TB 已解决但代码日志未命中 → 日志可能缺失或来自未公开分支。

## 数据来源

### Teambition

看板：**【研发部】CI/CD 发版流程**（`65a8da81950780b816d12bd9`）。

- `board-<projectId>.json`（format 2）：全部任务 + 归档字段 + `isDone` / `subtaskCount`；
- `subtasks-<projectId>.json`：有子任务的父任务及其 3260+ 个子任务（状态、完成时间、执行人）。

### alist `/PROD`

按型号懒加载，不预扫全部版本：

```
/PROD/<芯片>/<系统>/<机型>/<客户>/<LCD>/<版本>/
    *.img / *_OTA.img / sha256sum.txt / release_notes.md / commit-logs.txt
```

`ticket_search` 会只列匹配机型/客户/系统的目录，按需取 `fs/get` 的 signed raw_url；不会下载固件，也不会扫 726 个版本目录。

`ticket_bug_*` 的 commit 索引仍来自 `/PROD/<芯片>/<系统>` 下每条产品线最新正式版的 `commit-logs.txt`；默认芯片 RK，可用 `DSH_FIXFINDER_PLATFORMS=RK,T3,SC60,QUALCOMM` 扩展。

> MCU / APP / CIT（`/PROD/MCU`、`/PROD/APP`、`/PROD/CIT`）目前**没有**进检索；这是下一步，不在 0.5.0 范围内。

## 安装与升级

```bash
# 本地开发：link 安装，改完重启 dsh web 即可
dsh plugin --profile web add /home/my/Documents/deepseek-harness/default-workspace/plugins/cp-tools

# 或从 GitHub
dsh plugin --profile web add github:Alone-show/cp-tools
```

并确认 `~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 里有 `@local/cp-tools`。

**从 fix-finder 迁移（0.5.0）**：旧 `@local/fix-finder` 已合并进本插件，工具改名为 `ticket_bug_*`。卸载：

```bash
dsh plugin --profile web remove @local/fix-finder
```

并从 `dsh.profile.bundles` 删除 `@local/fix-finder`，然后重启 `dsh web`。

改完代码必须重启 `dsh web`（HMR 不监听 node_modules）。

## 数据目录

| 路径 | 内容 |
|---|---|
| `$DSH_TBFW_DIR` / 工作区 `.tbfw/` | `token.json`、`board-*.json`、`subtasks-*.json`、`alist-cache.json` |
| `$DSH_FIXFINDER_DIR` / 工作区 `.fixfinder/` | fix 的 v2 提交索引（兼容旧数据，不迁移） |

环境变量：`DSH_FIRMWARE_NO_PROBE=1` 关闭每次查询的 TB 实时探测；`DSH_ALIST_TTL_MS` 控制 alist 目录缓存（find 路径固定按 0 实时扫）；`DSH_ALIST_DISABLE=1` 关闭 alist。

## 测试

```bash
npm test
```

离线跑：skill/工具注册、机型解析、alist 客户端、fix 原有 62 个用例、子任务索引/检索用例。不需要 TB/alist 网络。

## 已知限制

- TB 实时搜索单页 10 条，翻页有上限；完整历史必须建全量索引。
- TB 任务列表接口不支持按机型服务端过滤，所以全量索引仍是一次性拉全量任务（约 40 秒）。
- TB 状态是业务记录，不等于代码已修复；代码结论基于 commit 标题，只有标题没有 diff。
- fix 索引默认只覆盖 RK；扩展芯片需要重新 `ticket_bug_sync`。
- alist `next` / `alist` 分享页是内网；实体文件在 minio / mdmobs。
- 登录 JWT 约 3 天；cookie 失效后 `/tickets sync` 会触发重新登录。

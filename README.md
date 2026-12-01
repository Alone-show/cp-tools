# cp-tools（从平定制工具集）

一个 DSH bundle，七个可独立开关的子插件：

| 子插件 | 入口 | 能力 |
|---|---|---|
| 产品资料 | `/cp-docs` · 模型加载 | 按机型返回本地全部资料（参数 / 接口与线束表 / 图内文字 / 编程节点 / 工作点），由模型定位作答 |
| 固件查找 | `/firmware` · 模型加载 | 机型目录（规范名/别名/变体 + 系统/客户/尺寸）→ 选定后给量产固件与线刷/OTA 直链（alist 优先 + minio 备用）；只做固件查找 |
| 工单与历史问题 | `/tickets` · 模型加载 | 按现象查 TB 工单/任务号与子任务状态；历史 bug 是否修进客户正式版、跨机型/系统/芯片比对；`ticket_watch` 后台盯单 |
| U 盘升级 | `/cpservice` | RK 安卓 / T3 安卓 / RK Debian / T3 Linux 升级包生成与真机验证 |
| 整机线刷 | `/flash` | 整机镜像覆盖烧写（RK / T3，安卓 / Debian / Buildroot），实时任务阶段、版本号验收；按明确刷机请求或订单链路触发 |
| BPMS 订单需求 | `/bpms` · 模型加载 | BPMS（CPSales）登录、按「分区/字段名」读写订单需求表、备份与回滚 |
| SDK 版本 | `/cpsdk` · 模型加载 | 设备 `getprop` 的 libver（cpbase / cpcomm / cpmedia / cputils）→ 快速找到对应版本的包（直链 / 体积 / sha256）；要文件时再下载 tar.gz（可选抽 arm64 deb） |

七个子插件共用一次安装/升级，但在插件管理器里可以按 id 单独停用：
`cp-docs`、`firmware-finder`、`cp-tickets`、`e9631service`、`cp-flash`、`cp-bpms`、`cp-sdk`。

另有一行 `cp-tools-web`（模块名就是包名 `@local/cp-tools`）：它不注册任何能力，只作为包根载体，
让 DSH 的 `client-modules` 能发现本包的 `./client`（浏览器端的 BPMS 配置页）。

## 安装

本地开发用 link：

```bash
plugin_manager install_bundle target=/home/my/Documents/deepseek-harness/default-workspace/plugins/cp-tools
```

或在对话里说“安装 `@local/cp-tools`”。安装后 `~/.dsh/profiles/web/package.json` 的
`dsh.profile.bundles` 只应保留 `@local/cp-tools` 这一项。

> 从三个旧包迁移：先移除 `@local/cp-docs`、`@local/firmware-finder`、`@local/e9631service`，
> 再安装本包。命令、工具、skill 名称与数据目录均保持不变。

## 子插件

### `/cp-docs`

```text
/cp-docs SPRING2PRO 的屏幕尺寸
/cp-docs SPRING2PRO 的 RS232 引脚在第几脚
/cp-docs TANK2 的线束图
/cp-docs 支持哪些机型
```

命令 `/cp-docs` 直接读 `.cpdocs`，命中机型后把该机型全部资料作为折叠上下文卡片推给会话；
另有门控工具（加载 `cp-docs` skill 后可见，供 IM/自然语言路径使用）：

- `cp_docs`：整包资料，走同一套判定；
- `cp_docs_images`：按机型检索图片，返回**图号 / 作用 / 本地路径 / 建议文件名**，支持 `keyword`（线束 / 接口 / 安装 / 外观 / 参数）。

`packet` 里只放图片标题摘要（≤6 条），完整清单与路径走 `cp_docs_images`，避免上下文膨胀。
图片索引由 `work/cpdoc/manifest.json`（全部图）+ `models/<id>/spec.json`（标题/针脚）按 `sha256` 合并生成，
写进 `.cpdocs/images.json`（工具用）与 `.cpdocs/images.md`（人读，可 grep）。线束外观图、正/背面图这类
未转写的图也在索引里，不会再「找不到」。shell 里可直接查：

```bash
node scripts/cp-docs-images.mjs TANK2 --grep 线束
```

作用文案由 `src/docs/lib/image-purpose.js` 按标题模板生成（只转述标题，不引入新参数）；
需要逐张精修时写 `work/cpdoc/ai-readable/figure-purpose.json`（`sha256 → {purpose, tags}`），重建即生效。
运行期数据在 `.cpdocs`（首次从包内 `src/docs/data` 复制；`node scripts/import-docs.mjs` 重建）。

### `/firmware`

```text
/firmware models                    # 机型目录：规范名 / 别名 / 变体 + 尺寸 / 客户 / 最新版本
/firmware RK / SPRING2-10PRO 安卓    # 规范名直接查
/firmware APOLLO2 debian             # 跨尺寸先回目录，选 LCD7 / LCD12 再查
```

默认只返回**量产版**（`DEV-` 构建需点名 `dev:true`）。注册 3 个工具：
`firmware_find`、`firmware_models`、`firmware_mcu`，都由 `/firmware` 命令或模型加载 `firmware` skill 后可见。
只做固件查找；工单/任务号/bug 修复判定走 `/tickets`。
TB 看板快照与登录凭据由 `/tickets` 维护（共用 `.tbfw`），firmware 只读。
整机线刷/清数据不在本 skill：走 `/flash`（`/bpms` 订单链路里由模型触发，也可用户直接 `/flash`）。

### `/tickets`

```text
/tickets 单卡 设置里出现两个卡 上不去网
/tickets 问题 spring2pro 摄像头断层 --status open
/tickets 修复 摄像头热插拔断层 spring2pro
/tickets sync
/tickets login
```

注册 10 个工具：`ticket_search`、`ticket_task`、`ticket_watch`、`ticket_sync`、`ticket_login`、`ticket_bug_check`、
`ticket_bug_models`、`ticket_bug_log`、`ticket_bug_matrix`、`ticket_bug_sync`。
其中 `ticket_task` 按任务链接/24 位 id 读单条工单（阶段、执行人、正文基础信息、全部评论、阶段变更、评论附件，
附件可当次下到 `~/Downloads`），是「看这单现在什么状态 / 评论里给了什么程序」的入口。
本子插件还带第二个 skill `repro`（`/repro`）：工单 → 刷到工单里的 OS版本 → 部署评论里的客户程序（APK/deb），
把 `ticket_task`、`firmware_find`、`flash_run` 串成一条主线；固件查找与刷写仍由对应子插件负责。
`ticket_watch` 可后台盯单：本任务 + 子任务 + 关联任务（递归有上限）的状态/进展/评论变化，默认每 5 分钟巡检，
有变化才通知登记会话（可选 IM 直投），状态在 `~/.dsh/cp-tools/watch/`；不刷机、不回写工单，Host 关闭时停止巡检。
与 `/firmware` 共用 TB 缓存（`.tbfw`）与 commit 索引（`.fixfinder`），是本 bundle 里唯一写 TB 索引的子插件。

### `/cpservice`

纯 skill：判定 RK 安卓 / T3 安卓 / RK Debian / T3 Linux（Buildroot），按平台读 reference 出包，
并在真机上验证。正文只留主线；平台差异、共用核验、取证硬规则、需求→写法、LOGO 生成分别在
`references/{platform-matrix,verification,pitfalls,recipes,bootlogo}.md`，按需加载。
可复用二进制在 `src/cpservice/skills/cpservice/vendor/`；预置「中性」开机 logo/动画包在
`src/cpservice/skills/cpservice/assets/presets/rk-android-neutral/`（RK 安卓，**仅当需求明确要中性时**才用）。
整机线刷/清数据不在本 skill：走 `/flash`（`/bpms` 订单链路里由模型触发，也可用户直接 `/flash`）。

### `/flash`

skill + `flash_run` 受管任务工具，**订单链路里由模型触发**（用户给出订单并要求按单处理时），也可用户直接输入 `/flash`。
SKILL.md 顶部有进入 gate：只有「给了订单 / 明确要刷机 / 点名版本」才进，空口提「刷机」不自动加载。
正文主线：目标版本取订单 `软件需求信息/OS版本`（唯一权威，`firmware_find` 只用来取 alist + minio
两条直链）→ `flash_run` 的 `plan` 预检 → `flash` 受管任务 → 等回线 → 只比版本号。
会清 userdata，刷前只说明「版本 + 会清数据」，不再等待确认。
任务行直接展示下载/缓存、校验、loader/FEL、刷写、回线、验收阶段与真实可得的进度；无需展开日志或等待模型播报。
工具要求 full-access，返回 `job_id` 与日志路径；脚本手工 CLI 仍兼容。插件更新后需重载后端以注册新工具，不需要前端重建。

### `/bpms`

BPMS（CPSales）登录与订单需求表编辑：登录、读记录、按字段改记录、备份与回滚。

只需要填**用户名 + 密码**；服务地址与租户名有内置默认值（`https://bpms.cpuniverse.cn` / `从平`），
页面不要求填写。配置按优先级找第一个存在的文件：

1. `BPMS_CONFIG` 环境变量指向的文件
2. `~/.dsh/cp-tools/bpms.json`（推荐，插件升级不丢）
3. 插件目录 `bpms_config.json`（本地填写方便，已 gitignore）

```json
{
  "base_url": "https://bpms.cpuniverse.cn",
  "username": "<BPMS 用户名>",
  "password": "<BPMS 密码>",
  "tenant_name": "从平",
  "timeout_seconds": 20
}
```

仓库里只有占位模板 `bpms_config.example.json`，**不要把真实口令提交进 git**；建议 `chmod 600`。

也可以直接在 **DSH Web → 插件 → 从平工具集 → 「BPMS 账号」** 里填（写 `~/.dsh/cp-tools/bpms.json`；
密码只写不回显，保存带 revision 防并发覆盖）。页面上有 **测试登录**，用当前填写值（含还没保存的）直接验一次能不能登进去，
不写 token、不改文件。

```text
/bpms 登录
/bpms 看下 CPS-SY2026DX0949 这张单
/bpms 把这张单的「品名」改成 SPRING2 10 特别版
/bpms 恢复某个备份
```

工具：`bpms_login` / `bpms_fields` / `bpms_get` / `bpms_update` / `bpms_upload`（`apply` 默认 false，
`true` 才写库；写前备份到 `~/.dsh/cp-tools/backups/`，写前校验 `updateTime`，写后只允许本次字段变化；
附件字段可直接给本地文件 `[{path:"/abs/x.zip"}]`，apply 时才上传）。

订单链路（`/bpms` 是入口）：拉 `软件需求信息/OS版本` → 交 `/flash` 判要不要刷/刷机 → `/cpservice`
出包或把资源增量合进已有包（`assets/merge-package.sh`）并真机验证 → **用户确认** → `/bpms` 上传并
替换「预装软件文件上传」。订单状态不是 `0 暂存` 时只出包、不上传。

### `/cpsdk`

```text
/cpsdk （直接粘 getprop 输出）
[persist.hw.cpbase.serv.libver]: [V2.0.5.9]
[persist.hw.cpcomm.serv.libver]: [V2.0.5.7]
[persist.hw.cpmedia.serv.libver]: [V2.0.5.9]
[persist.hw.cputils.serv.libver]: [V2.0.5.4]
```

命令 `/cpsdk` 的主功能是**按版本找包**：把原始 `getprop | grep libver` 交给 `cpsdk_find`，
解析组件与版本 → 在 Nexus（`nexus.cpinnov.run`，匿名聚合仓库 `cp-apps` / `static-public`）定位
`cpsdk/<组件>/v<版本>/<组件>-v<版本>.tar.gz` → **直接返回文件名、直链、体积与 sha256**（并行查索引，
通常 1 秒内，不落盘）。用户要文件时才调 `cpsdk_download` 流式下载到 `~/Downloads/cpsdk_<YYYYMMDD>/`、
校验 sha256、写 `MANIFEST.txt`；重跑幂等，`withDeb: true` 再把 tarball 里的 arm64 deb 抽到 `deb_arm64/`。

三个门控工具：

- `cpsdk_find`：**主功能**。`getprop` / `versions` / `version`（只给版本号时扫描哪些组件有这个版本），
  支持 `component` 单组件与 `suggest` 候选；不下载。
- `cpsdk_download`：找到并下载，支持 `dryRun` / `force` / `components` / `withDeb`。
- `cpsdk_versions`：列某组件的已发布版本（新→旧）、最新版；缓存 1 小时。

版本不存在时只返回候选（`available`）并要求确认，**不自动换版本**；`updates` 只提示「有更新」，
不代表建议升级。只读 Nexus：不刷机（`/flash`）、不出 U 盘包（`/cpservice`）、不查整机固件（`/firmware`）。

## 固定流程脚本

```bash
npm test                 # 全部离线测试（docs + firmware + tickets + cpservice + flash + bpms + cpsdk + shared/contract）
npm run check            # 包清单校验：exports / patch / locale / icon / skill / vendor / files
npm run import:docs      # work/cpdoc/ai-readable → .cpdocs
npm run login            # Teambition 登录/刷新凭据
npm run sync -- --tb     # TB 看板 + 子任务（/tickets 口径）
npm run sync -- --fix    # alist commit 索引
npm run sync -- --all    # 资料 + TB + commit 索引
npm run resolve -- SPRING2PRO --catalog docs
node scripts/live-smoke.mjs   # 在线冒烟；无凭据/断网时 SKIP
```

## 工具可见性（命令入口 + skill 激活门）

`bpms_*` / `firmware_*` / `ticket_*` / `cp_docs` / `cp_docs_images` / `cpsdk_*` 这 22 个工具**不再常驻**在 tools 数组里。两条加载路径：

1. **命令入口（推荐）**：`/firmware`、`/tickets`、`/bpms`、`/cpsdk` 会把 skill 正文作为一条
   `cp-tools-entry` 上下文注入，并立即激活本组工具——**本步**就能用，不额外多一轮。
   `/cp-docs` 是另一条路：直接读 `.cpdocs` 把整包资料作为折叠上下文给出，不依赖工具。
2. **模型自助**：模型调用 `skill` 工具成功加载对应 skill 之后，工具从**下一步**起可见（官方
   action-cards 范式）。这条路径保留，用于订单链路等跨 skill 联动。

未加载时既不进声明、也不可调度（强行调用得到 `UNKNOWN_TOOL`）。实现是
`tools.register(definition, { when })` + `sessionProjections` 折叠 `tool/call` / `tool/result` /
入口消息；没有投影服务的组合退回内存 + 日志补水（`snapshotEvents` 已弃用，只作兼容）。

由此带来的口径变化：

- 五个带工具的子插件都注册了同名命令；SKILL.md 保持 `user-invocable: false`，避免命令 + 手势双入口。
- **写类分级**：`bpms_update(apply:true)`、`bpms_upload`、`ticket_sync`、`ticket_bug_sync`
  要求本会话经 `/<entry>` 命令进入（`ctx.tools.guard` 在分发前拒绝）；读类与 dry-run 不受影响。
- 每个工具的 description 前置一句 `【<skill> 技能】…` 的作用边界，写明只读/只写、前置条件与禁止项。
- 投影 key `cp-tools.gate`（host-only，stateVersion 1）：resume / fork / compaction 后自动恢复，
  不再依赖扫会话日志。
- `flash` / `cpservice` 是纯 skill（不注册工具），`modelInvocable` 保持 true，订单链路里模型可以触发；
  「仅显式 `/flash` 触发」由 SKILL.md 的进入 gate 文本约束，不是硬门。
- 急停开关：`CP_TOOLS_SKILL_GATE=off` 让所有工具恢复常驻（等同于改造前的行为）。

## 数据目录与环境变量

| 子插件 | 默认目录 | 环境变量 |
|---|---|---|
| docs | `.cpdocs` | `DSH_CPDOCS_DIR` |
| firmware / tickets | `.tbfw` / `.fixfinder` | `DSH_TBFW_DIR` / `DSH_FIRMWARE_DIR` / `DSH_FIXFINDER_DIR` |
| tickets 监控 | `~/.dsh/cp-tools/watch/`（`DSH_HOME`） | `DSH_HOME` |
| cpsdk | 下载到 `~/Downloads/cpsdk_<YYYYMMDD>/`；版本缓存 `~/.dsh/cp-tools/cache/` | `DSH_CPSDK_DOWNLOAD_DIR` / `DSH_NEXUS_BASE` / `DSH_NEXUS_REPOS` / `DSH_NEXUS_USER` + `DSH_NEXUS_PASSWORD` / `DSH_CPSDK_TTL_MS` |

`DSH_FIRMWARE_NO_PROBE=1` 关闭 TB 实时探测；`DSH_ALIST_DISABLE=1` 关闭 alist；`DSH_NEXUS_BASE` 改 Nexus 地址；
`DSH_ALIST_TTL_MS` 控制 alist 目录缓存。

## 结构

```text
src/shared/       机型归一原语、SKILL frontmatter、数据目录解析
src/tb/           TB 共享层：凭据、看板/子任务同步、实时检索、机型归一
src/docs/         /cp-docs 子插件 + 运行期数据
src/firmware/     /firmware 子插件（只做固件查找）+ skill
src/tickets/      /tickets 子插件（工单 + 历史 bug）+ skill
src/cpservice/    /cpservice 子插件 + skill + references/assets/vendor
src/flash/        /flash 子插件 + 线刷 skill（SOP + flash.sh + tools）
src/bpms/         /bpms 子插件 + BPMS 登录/编辑工具 + skill
src/cpsdk/        /cpsdk 子插件 + Nexus 客户端/解析/下载 + skill
scripts/          固定流程脚本
test/             docs / firmware / tickets / cpservice / flash / bpms / cpsdk / shared / contract
docs/             合并审查与各子插件的详细说明（不随包发布）
```

合并审查（重复项、依赖、保留决策）见仓库内 [`docs/merge-review.md`](https://github.com/Alone-show/cp-tools/blob/main/docs/merge-review.md)（`docs/` 不随包发布，所以这里用仓库链接）。

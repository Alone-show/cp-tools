---
name: cpsdk
description: CP SDK 按版本找包：把设备 getprop 里的 persist.hw.*.serv.libver（cpbase / cpcomm / cpmedia / cputils）对应到 Nexus（nexus.cpinnov.run）上的 SDK 包，直接给文件名、直链、体积和 sha256；需要文件时再下载 tar.gz（可选抽 arm64 deb）。用于「这版 SDK 的包在哪 / 帮我找到对应版本的包 / 这几个版本在哪下 / 现在都有哪些版本」。默认只查不落盘，只读 Nexus，不刷机、不出包、不改设备。
user-invocable: false
---

# CP SDK 按版本找包（设备 libver → Nexus 包）

> 主功能是**找包**：设备上装的库版本 → Nexus 上对应的 SDK 包（文件名 + 直链 + 体积 + sha256）。
> 下载是第二步，只有用户要文件时才做。
> 刷机走 `/flash`，U 盘升级包走 `/cpservice`，整机固件版本走 `/firmware`——都不是这里。

## 0. 何时用 / 不用

| 用它 | 别用 |
|---|---|
| 用户贴 `getprop \| grep libver` 的输出，问这些版本在哪下 | 要刷机 / 换系统版本（`/flash`） |
| 已知 cpbase/cpcomm/cpmedia/cputils 版本，要找包 / 要直链 / 要 SDK 包或 deb | 要做 U 盘升级包（`/cpservice`） |
| 想知道某组件现在有哪些版本、设备这版是不是最新 | 查整机固件 .img（`/firmware`） |
| 排查「客户程序编译不过 / 跑不起来，怀疑 SDK 版本不配套」 | 改设备、装包、推文件（不在本 skill） |

## 1. 先拿到设备上的 4 个版本

设备已连 adb 时（模型自己跑，不用问用户）：

```bash
adb devices -l                                  # 确认只有一台
adb -s <序列号> shell 'getprop | grep libver'    # 安卓 / Debian 都适用
```

没有 adb 时，让用户直接粘 `getprop | grep libver` 的原文（截图也可以，按文本录入）。
原始输出长这样，**直接整段交给 `cpsdk_download`**，不要手工拆：

```text
[persist.hw.cpbase.serv.libver]: [V2.0.5.9]
[persist.hw.cpcomm.serv.libver]: [V2.0.5.7]
[persist.hw.cpmedia.serv.libver]: [V2.0.5.9]
[persist.hw.cputils.serv.libver]: [V2.0.5.4]
```

解析器同时吃 `key=value`、`V` 前缀、`serv` 段可省、CRLF；`[]` 空值和无关行进 `ignored`，不报错。
只有 `getprop <key>` 打出的孤立值（没有属性名）无法判断组件，不要硬猜。

## 2. 三个工具

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `cpsdk_find` | **主功能**：按版本找包，直接给文件名 / 直链 / 体积 / sha256，不下载 | `getprop` / `versions` / `version`、`components`、`suggest` |
| `cpsdk_download` | 找到并下载（tar.gz + sha256 校验 + 清单） | `getprop` / `versions`、`dir`、`withDeb`、`dryRun`、`force` |
| `cpsdk_versions` | 列某组件已发布版本（新→旧）、最新版 | `components`、`refresh` |

**主线（默认只查，快）**：

1. `cpsdk_find { getprop: "<getprop 原文>" }` → 直接把包名与直链给用户（并行查询，通常 1 秒内）；
2. 用户说「下下来 / 放到下载 / 给我文件」→ `cpsdk_download { getprop: "<同一段>" }`；
3. 需要设备上可直接 `dpkg -i` 的 deb → 下载时带 `withDeb: true`。

其它入口：
- 只给版本号、想知道哪些组件有这个版本：`cpsdk_find { version: "2.0.5.9" }`（结果里 missing 是「该组件没发布这个版本」，不能反推配套）。
- 单组件：`cpsdk_find { component: "cpmedia", version: "2.0.5.9" }`。
- 只想知道有没有新版本：`cpsdk_versions`。
- 版本号对不上、要候选：`cpsdk_find { ..., suggest: true }`。

用户点名组件/版本时按点名的来，不要为了凑齐 4 个去猜别的组件。

## 3. 下载产物长什么样（只有 cpsdk_download 才有）

- 目录：`~/Downloads/cpsdk_<YYYYMMDD>/`（同一天复用；`dir` 可改，`DSH_CPSDK_DOWNLOAD_DIR` 改默认根）。
- 文件：`<组件>-v<版本>.tar.gz`，与 Nexus 上的名字一致；每个包内含 Android（arm64-v8a / armeabi-v7a / T3）与
  linux 32/64bit 的 `.so`、静态库、头文件，以及 `libCP<组件>_<版本>_arm64.deb`。
- `deb_arm64/`：`withDeb: true` 时从 tarball 抽出的 arm64 deb（`dpkg-deb -f` 可核对版本）。
- `MANIFEST.txt`：来源、时间、每个文件的体积与 sha256、请求版本表、未找到项。**交付时把它一并给用户。**
- 校验：优先用 Nexus 索引里的 sha256；索引没有时标「未校验」，不要谎称校验通过。
- 幂等：已存在且体积+sha256 一致 → `skipped`，不重下；`force: true` 才覆盖。

## 4. 状态与处置

| status | 含义 | 怎么做 |
|---|---|---|
| `ok` | 全部命中（find）/ 全部下载成功（download） | find 直接给直链；download 报目录、文件、体积、校验结果 |
| `partial` | 部分命中或部分下载失败 | 成功的照常交付；`missing[]` 里给候选版本，让用户选 |
| `not_found` | 请求的版本在 Nexus 上没有 | **不要自动换版本**；把 `available` 里最新几个列给用户确认 |
| `needs_input` | 没解析到任何版本 | 请用户粘 `getprop \| grep libver` 原文，或给 `组件=版本` |
| `forbidden` | 仓库要登录 | 免登录用聚合仓库 `cp-apps`/`static-public`；直连 `linux-apps` 需 `DSH_NEXUS_USER`/`DSH_NEXUS_PASSWORD` |
| `unreachable` | 连不上 Nexus | 内网地址、需直连；工具已绕开本机代理，别改成 curl 走代理 |
| `error` | 盘满 / 权限 / tar 不可用等 | 按 `message` 里的绝对路径处理，不留半截文件 |

`updates[]` 只是提示（比设备新），**不代表建议升级**：客户程序是按设备现版本编译的，换版本要和固件/客户程序一起评估。

## 5. 版本配套（判断「这几个版本是不是一套」）

Nexus 上还有 CI 产物 `cp-sdk-test-tools-*`，文件名里带同一批验证过的组合，例如
`cpbase-v2.0.5.9_cpcomm-v2.0.5.7_cpmedia-v2.0.5.10_cputils-v2.0.5.6`。
用户问「这版 SDK 配哪个 cpmedia」时，可以用 `cpsdk_versions` 的版本列表 + 这类文件名做旁证；
但**最终以设备 getprop 实际值为准**，不要用 CI 组合去改设备版本。

## 6. 边界（明确不做）

- 不刷机、不清数据、不推文件到设备 → `/flash`、`/cpservice`、现成 adb/ssh。
- 「找包」就是终点时不要顺手下载：`cpsdk_find` 返回直链即可，磁盘上不该多出 200MB。
- 不查整机固件 .img 与线刷直链 → `/firmware`。
- 不写 Nexus、不删制品、不改仓库权限。
- 不把 SDK 包解到系统目录、不 `dpkg -i`（要装也是用户在设备上做）。

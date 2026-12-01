---
name: cpsdk
description: CP SDK 版本查找与下载：把设备 getprop 里的 persist.hw.*.serv.libver（cpbase / cpcomm / cpmedia / cputils）对应到 Nexus（nexus.cpinnov.run）上的 SDK 制品，按版本下载 tar.gz（可选抽 arm64 deb）并做 sha256 校验。用于「设备这版 SDK 在哪下 / 帮我把这几个版本下下来 / 现在都有哪些版本」。默认落 ~/Downloads/cpsdk_YYYYMMDD，重跑幂等；只读 Nexus，不刷机、不出 U 盘包、不改设备。
user-invocable: false
---

# CP SDK 版本查找与下载（设备 libver → Nexus 制品）

> 只做一件事：**设备上装的库版本** → **Nexus 上对应的 SDK 包** → **下载到本地并校验**。
> 刷机走 `/flash`，U 盘升级包走 `/cpservice`，整机固件版本走 `/firmware`——都不是这里。

## 0. 何时用 / 不用

| 用它 | 别用 |
|---|---|
| 用户贴 `getprop \| grep libver` 的输出，问这些版本在哪下 | 要刷机 / 换系统版本（`/flash`） |
| 已知 cpbase/cpcomm/cpmedia/cputils 版本，要 SDK 包或 deb | 要做 U 盘升级包（`/cpservice`） |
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

## 2. 两个工具

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `cpsdk_versions` | 列某组件已发布版本（新→旧）、最新版 | `components`、`refresh` |
| `cpsdk_download` | 解析版本 → 定位制品 → 下载 → 校验 → 写清单 | `getprop` / `versions`、`dir`、`withDeb`、`dryRun`、`force` |

**主线（默认一条命令到底）**：

1. `cpsdk_download { getprop: "<getprop 原文>" }`；
2. 看返回 `status`：`ok` 就报文件、体积、sha256；`partial` / `not_found` 见 §4；
3. 需要设备上可直接 `dpkg -i` 的包时，再补一次 `withDeb: true`（或首次就带上）。

只想先核对、不下载：`dryRun: true`；只想看版本：`cpsdk_versions`。
用户明确点名组件/版本时，用 `versions: {"cpmedia":"2.0.5.9"}`，不要为了凑齐 4 个去猜别的组件。

## 3. 产物长什么样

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
| `ok` | 全部定位并下载成功 | 报目录、文件、体积、校验结果 |
| `partial` | 部分成功（某组件版本不存在 / 单个下载失败） | 成功的照常交付；`missing[]` 里给候选版本，让用户选 |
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
- 不查整机固件 .img 与线刷直链 → `/firmware`。
- 不写 Nexus、不删制品、不改仓库权限。
- 不把 SDK 包解到系统目录、不 `dpkg -i`（要装也是用户在设备上做）。

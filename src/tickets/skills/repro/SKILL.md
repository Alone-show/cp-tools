---
name: repro
description: 按 Teambition 工单链接把设备刷到工单里的 OS版本，并部署评论里的客户程序（APK/deb）做复现或验收：读任务详情与评论附件 → 取线刷直链 → flash_run 刷机 → adb 安装并校验版本/包名/进程；含「设备掉线≠刷机失败」的判断与交付表模板。触发：用户给出工单链接且要求「刷到对应版本 / 部署评论里的客户程序 / 复现」，或只要求「盯着这单、有变化通知」（§1.5，不刷机）。
---

# 复现环境部署：工单 → 刷机 → 装客户程序

> 这条线只做「把设备变成工单现场」。**判断 bug 修没修**走 `tickets` 的 `ticket_bug_*`；**出 U 盘包**走 `cpservice`；**回写工单**不在本 skill。

## 进入条件

用户给出 Teambition 任务链接（或 24 位任务 id），并且要求其中之一：

- 刷到工单里的版本 / 换到对应系统版本；
- 把评论里的客户程序（APK、deb）装上去；
- 复现工单现象；
- 盯着这单等变化（走 §1.5 监控模式，不刷机）。

只问「这单什么状态」就不要刷机 —— 用 `tickets` 的 `ticket_task` 只读汇总即可。目标版本或客户程序在工单里找不到时**停下问用户**，不要拿「最新量产」或别的安装包顶。

## 0. 解锁工具

本 skill 不带工具，先按需加载：

- `skill('tickets')` 或 `/tickets` → 拿到 `ticket_task`（读任务 + 评论 + 附件）；
- 要刷机再 `skill('flash')` → 拿到 `flash_run`；
- 要查固件直链再 `skill('firmware')` → 拿到 `firmware_find`；
- 要盯单（不刷机）直接用 `ticket_watch`（本 skill 已带，见 §1.5）。

## 1. 读工单，取三个东西

```text
ticket_task { task: "<任务链接>", download: true }
```

从返回里只取三样：

1. **目标版本**：`fields["OS版本"]`（正文「基础信息」里的那条）。它是**唯一权威**目标版本，不要换成「最新量产」。缺失 → 停，问用户。
2. **客户程序**：评论附件里的 `.apk` / `.deb`（`attachments[]` 已下到 `~/Downloads`，带 `path` 与 `sha256`）。`.zip` 一般是现场日志包，解压看，**不当安装包**。
3. **机型 / 系统 / 客户**：`fields["机型名称"]`、`fields["系统类别"]`（A=Android）或 `fields["操作系统"]`；客户默认 CP。

顺手记下 `uniqueId`（`#9105` 这种）和标题，最后交付表要用。

## 1.5 监控模式（可选，不刷机）

用户说「盯着这单 / 有阶段、子任务或评论变化就告诉我 / 帮我监控这个任务」时，不要循环刷 `ticket_task`，改用 `ticket_watch`：

```text
ticket_watch { action: "create", task: "<任务链接>", preset: "standard" }
```

- **范围**：本任务 + 子任务 + 关联任务（递归有深度/节点上限，默认深度 2、最多 30 个），父任务只作背景。相互关联不会死循环。
- **频率**：默认每 5 分钟巡检一次；创建基线时静默，有变化才通知。
- **通知**：默认回到登记监控的这个会话；可先用 `action: "channels"` 看 IM 目标，再 `update notify="im:<botId>/<targetId>"` 改成微信/企微直投。
- **管理**：`action: "list"` 看所有监控和未读；`check` 立即查一次；`stop` 停止；`update` 改频率/范围/通知。
- 只读 TB，不回写工单；**不要为同一任务重复创建**，工具会复用已有 watch。

监控只是「等变化」，不代替刷机/复现；用户要刷机时再按下面 §2 起走。

## 2. 定位固件（只取线刷直链）

```text
firmware_find { model: "<机型目录里的规范名>", system: "Android|Debian|BuildRoot", version: "<OS版本串>" }
```

- 机型写法不确定就先 `firmware_models` 拿规范名，别猜。
- 只取 `.img` 线刷直链（alist 优先、minio 备用，两条都记下）；不要 `_OTA.zip`。
- 先看 `~/Downloads` 有没有同名 `.img`：有就复用，`flash_run plan` 会打印「复用本地镜像」。
- 该版本查不到直链（客户定制版）→ 停，问用户。

## 3. 预检

```text
flash_run { action: "plan", sources: [alist, minio], serial: "<序列号>", expect_version: "<V1.xx>" }
```

核对：平台（t3-android / rk-android…）、`当前版本`、`期望版本`、设备只有一台（多台必须带 `serial`）。按 §1 核对具体 SoC 一致即可刷；跨机型同芯片不拦，当前固件是别家客户也不拦（照刷 CP，刷前那行注明「设备原为 X 客户固件」）。

当前版本已经等于目标版本 → **不刷**，直接跳到 §6 装程序。

## 4. 刷写

下发前用一行说明「要刷的版本 + 会清 userdata」，然后：

```text
flash_run { action: "flash", sources: [alist, minio], serial: "<序列号>", expect_version: "<V1.xx>" }
```

拿到 `job_id` 后用 `job_output(wait)` 收结果，不要 `sleep` 盲等。

## 5. 验收（只比版本号）

- Android：`adb -s <serial> shell getprop ro.build.cp.version`
- RK Debian：`/etc/system_info/system_info.ini` 的 `Version=`
- T3 Linux：`/Configs/system_info/system_info.ini`

版本号一致即通过，不截图、不验 UI。回线超时先看 `lsusb` 有没有 `1f3a`（T3）/ `2207`（RK）：还在下载模式就继续等；刷完重装后 **adb 序列号会变**，`adb devices` 取新的再验收。

## 6. 装客户程序

**APK（Android 主线）**

```bash
adb -s <serial> install -r -g "<~/Downloads/xxx.apk>"
adb -s <serial> shell dumpsys package <包名> | grep -E 'versionName|versionCode'
adb -s <serial> shell monkey -p <包名> -c android.intent.category.LAUNCHER 1
adb -s <serial> shell ps | grep <包名>
```

包名从 `dumpsys package` 或安装输出里取；`versionName` 要与工单/客户说的一致，进程能起来就算部署完成。

**deb（RK Debian）**：`adb push` 到 `/tmp` 后 `dpkg -i`；T3 Linux（Buildroot）没有包管理器，只 `adb push` 到位并说明自启方式，不硬装。

**zip**：解压到 `~/Downloads/<名字>/` 供排查，不安装。

## 7. 拉起后的异常怎么算

设备掉线 / 白屏 / 触摸无响应时，先分清两种：

- `adb devices` 空、`lsusb` 也没有 `1f3a`/`2207` → 设备**整机挂了或断电**：这本身就是工单现象的**复现证据**，记录「拉起后 N 分钟失联、USB 不枚举」，不要判成刷机失败，也不自动重刷。
- 还在下载模式 / 正在重启 → 继续等回线，属于正常刷机过程。

## 8. 交付表

```markdown
| 项 | 内容 |
|---|---|
| 工单 | #9105 ITR18627（标题） |
| 机型 / 系统 | T3 / SPRING2，Android LCD7-10，客户 CP |
| 版本 | CP_..._V1.19_... → CP_..._V1.14_...（目标来自工单 OS版本） |
| 刷写 | flash_run 通过，日志 <路径>；回线 <s> 秒 |
| 客户程序 | seeder24_3.4.6_release.apk，versionName 3.4.6，包名 com.xxx，sha256 前缀 |
| 部署校验 | dumpsys versionName 一致 / 进程已起 / 前台 Activity |
| 异常 | 拉起后 N 分钟失联（USB 不枚举）= 复现证据，或「无」 |
```

## 边界

- 不改工单（不评论、不改阶段/字段）；需要回写时先问用户。
- 不判断 bug 是否修复、不比对跨机型覆盖（走 `tickets`）。
- 不生成/验证 U 盘升级包（走 `cpservice`）。
- 同一版本只刷一次；版本对上就收尾，不为了「更像成功」重刷。

#!/usr/bin/env bash
# =============================================================================
# 推送并安装「开机 USB OTG 强制 device」守护（RK / T3 通用）
#
# 用法:
#   ./install.sh                    # 装到当前 adb 设备(唯一时自动选)
#   ./install.sh <serial>           # 指定设备
#   ./install.sh --reboot           # 装完重启并等 adb 回来, 验证开机即 device
#   ./install.sh --uninstall        # 卸载(恢复系统原样)
#   ./install.sh --status           # 只看当前状态, 不改任何东西
#   ./install.sh --force            # 钩子已存在时也重新注入(修复用)
#
# 为什么验证前要先跑一次: 安卓默认 OTG=Host, 刷机/整包重启后 adb 不会自己回来;
# 装了这个守护, 开机即写 device 节点, 重启后 adb 自己回线, 不用再手切 DEVICE。
#
# 做两件事:
#   1) push 50_usb_otg_peripheral.sh -> /data/bootsh/
#   2) 在 /system/bin/install-recovery.sh 顶部插入一行 setsid 启动钩子(幂等)
#      /system 不可写(verity/动态分区)时跳过, 靠 /data/bootsh + 属性兜底
#
# 节点: T3 /sys/devices/soc.0/usbc0.2/otg_role (usb_device) ;
#       RK /sys/devices/platform/fe8a0000.usb2-phy/otg_mode (otg) —— 自动探测。
#
# 坑: 老 adbd(Android 6) 不通过 adb shell 回传远端退出码, `adb shell false` 也返回 0。
#     所以本文所有远端判断一律看 stdout, 不看 $?; 且一律 </dev/null 防止 grep 之类卡 stdin。
# =============================================================================

set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
LOCAL_SCRIPT="$SCRIPT_DIR/50_usb_otg_peripheral.sh"
REMOTE_SCRIPT=/data/bootsh/50_usb_otg_peripheral.sh
TARGET_RC=/system/bin/install-recovery.sh
TMP_RC=/system/bin/.install-recovery.sh.new
HOOK='[ -x /data/bootsh/50_usb_otg_peripheral.sh ] && setsid /data/bootsh/50_usb_otg_peripheral.sh >/dev/null 2>&1 < /dev/null &'
BACKUP=/data/local/tmp/install-recovery.sh.orig
NODE=""

MODE=install
REBOOT=0
FORCE=0
SERIAL=""

die()  { echo "[FAIL] $*" >&2; exit 1; }
info() { echo "[INFO] $*"; }
ok()   { echo "[ OK ] $*"; }
warn() { echo "[WARN] $*"; }

for a in "$@"; do
    case "$a" in
        --uninstall) MODE=uninstall ;;
        --status)    MODE=status ;;
        --reboot)    REBOOT=1 ;;
        --force)     FORCE=1 ;;
        -h|--help)   awk 'NR>1 && /^set -u$/ {exit} NR>1 {print}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        -*)          die "未知参数: $a" ;;
        *)           SERIAL="$a" ;;
    esac
done

ADB_BIN=$(command -v adb || true)
[ -n "$ADB_BIN" ] || die "找不到 adb，请先装 platform-tools 或配好 PATH"

# ---------------------------------------------------------------- 挑设备 -----
pick_device() {
    local list n
    if [ -n "$SERIAL" ]; then
        for _ in {1..10}; do
            if [ "$("$ADB_BIN" -s "$SERIAL" get-state 2>/dev/null | tr -d '\r')" = "device" ]; then
                return 0
            fi
            sleep 1
        done
        die "指定设备 $SERIAL 不在线（adb devices 看一下）"
    fi

    for _ in {1..30}; do
        list=$("$ADB_BIN" devices | awk 'NR>1 && $2=="device"{print $1}')
        n=$(printf '%s\n' "$list" | grep -c . || true)
        if [ "$n" = "1" ]; then
            SERIAL=$(printf '%s\n' "$list" | head -1)
            return 0
        elif [ "$n" -gt 1 ]; then
            die "有 $n 台设备，请指定序列号：$(printf '%s' "$list" | tr '\n' ' ')"
        fi
        sleep 1
    done
    die "没有可用的 adb 设备（adb devices 看一下）"
}

# 远端执行, 返回 stdout, 屏蔽 stderr, 强制 stdin 关闭
rsh() {
    "$ADB_BIN" -s "$SERIAL" shell "$1" < /dev/null 2>/dev/null | tr -d '\r'
}

# ------------------------------------------------------------ OTG 节点 ------
detect_node() {
    local n
    for n in /sys/devices/soc.0/usbc0.2/otg_role \
             /sys/devices/platform/fe8a0000.usb2-phy/otg_mode; do
        if [ "$(rsh "test -w $n && echo YES || echo NO")" = "YES" ]; then
            NODE="$n"
            return 0
        fi
    done
    die "找不到可写 OTG 节点（otg_role / otg_mode）；这台机器的 OTG 可能不走 sysfs"
}

val_dev()  { case "$1" in *otg_mode) echo otg  ;; *) echo usb_device ;; esac; }
val_host() { case "$1" in *otg_mode) echo host ;; *) echo usb_host   ;; esac; }
role_now() { rsh "cat $NODE 2>/dev/null"; }
getprop_v() { rsh "getprop $1"; }
hook_count() { rsh "grep -c 50_usb_otg_peripheral $TARGET_RC 2>/dev/null; true" | head -1; }
file_exists() { [ "$(rsh "test -f $1 && echo YES || echo NO")" = "YES" ]; }
file_size() { rsh "wc -c < $1 2>/dev/null" | tr -d ' '; }

remount_rw() {
    rsh "mount -o remount,rw /system" >/dev/null
    case "$(rsh "grep ' /system ' /proc/mounts | head -1")" in
        *" rw,"*) return 0 ;;
    esac
    return 1
}

remount_ro() {
    rsh "sync; mount -o remount,ro /system" >/dev/null
}

show_status() {
    echo "otg node      : $NODE"
    echo "otg_role      : $(role_now)"
    echo "otgmode prop  : $(getprop_v persist.sys.usb.otgmode)"
    echo "usb.state     : $(getprop_v sys.usb.state)"
    echo "escape prop   : $(getprop_v persist.hw.usb.otg.mode)"
    echo "bootsh 脚本   : $(file_exists "$REMOTE_SCRIPT" && echo 已安装 || echo 未安装)"
    echo "开机钩子      : $([ "$(hook_count)" != "0" ] && echo 已注入 || echo 未注入)"
    echo "守护进程      : $(rsh "exec 2>/dev/null; for p in /proc/[0-9]*; do c=\$(tr '\\0' ' ' < \$p/cmdline 2>/dev/null); case \"\$c\" in *usb_otg_peripheral*) echo \${p#/proc/};; esac; done" | tr '\n' ' ')"
    echo "--- 最近日志 ---"
    rsh "tail -n 8 /data/local/tmp/usb_otg_peripheral.log 2>/dev/null"
}

pick_device
info "设备: $SERIAL"
info "型号: $(rsh "getprop ro.product.model") / 平台: $(rsh "getprop ro.board.platform")"

# ---------------------------------------------------------------- 节点 ------
detect_node
info "OTG 节点: $NODE (device=$(val_dev "$NODE") / host=$(val_host "$NODE"))"

# ---------------------------------------------------------------- status -----
if [ "$MODE" = status ]; then
    show_status
    exit 0
fi

UID_LINE=$(rsh "id")
case "$UID_LINE" in
    *uid=0*) : ;;
    *) die "设备 adb shell 不是 root（$UID_LINE），无法写 sysfs / /system" ;;
esac

# ---------------------------------------------------------------- uninstall --
if [ "$MODE" = uninstall ]; then
    info "卸载：停守护、删脚本、还原 $TARGET_RC"
    rsh "pkill -f 50_usb_otg_peripheral.sh 2>/dev/null; rm -rf /data/local/tmp/usb_otg_peripheral.lock; rm -f $REMOTE_SCRIPT; true" >/dev/null

    if [ "$(hook_count)" != "0" ]; then
        file_exists "$BACKUP" || die "找不到备份 $BACKUP，无法还原；请手工删掉 $TARGET_RC 里含 50_usb_otg_peripheral 的那行"
        remount_rw || die "/system remount rw 失败，无法还原——手工删 $TARGET_RC 里的钩子行"
        rsh "cp -f $BACKUP $TARGET_RC" >/dev/null
        rsh "chmod 750 $TARGET_RC; chown root:root $TARGET_RC; sync" >/dev/null
        remount_ro
        [ "$(hook_count)" = "0" ] || die "还原失败，$TARGET_RC 里仍有钩子"
        ok "已还原 $TARGET_RC"
    else
        info "钩子本就不在，跳过还原"
    fi

    rsh "echo $(val_host "$NODE") > $NODE 2>/dev/null; true" >/dev/null
    ok "已卸载"
    exit 0
fi

# ---------------------------------------------------------------- install ----
[ -f "$LOCAL_SCRIPT" ] || die "同目录下找不到 50_usb_otg_peripheral.sh"

ESC=$(getprop_v persist.hw.usb.otg.mode)
if [ "$ESC" = "host" ]; then
    info "清除逃生开关 persist.hw.usb.otg.mode=host，否则守护会立刻退出"
    rsh 'setprop persist.hw.usb.otg.mode ""' >/dev/null
fi

info "1/4 推送到 $REMOTE_SCRIPT"
rsh "mkdir -p /data/bootsh" >/dev/null
"$ADB_BIN" -s "$SERIAL" push "$LOCAL_SCRIPT" "$REMOTE_SCRIPT" >/dev/null 2>&1 || die "push 失败"
rsh "chmod 755 $REMOTE_SCRIPT" >/dev/null
LOCAL_SZ=$(wc -c < "$LOCAL_SCRIPT" | tr -d ' ')
REMOTE_SZ=$(file_size "$REMOTE_SCRIPT")
[ "$LOCAL_SZ" = "$REMOTE_SZ" ] || die "推送后大小不一致（本地 $LOCAL_SZ / 设备 $REMOTE_SZ）"
ok "已推送（$REMOTE_SZ 字节）"

info "2/4 检查开机钩子"
if [ "$(hook_count)" != "0" ] && [ "$FORCE" = 0 ]; then
    ok "钩子已存在，跳过（幂等；要重新注入加 --force）"
else
    if ! remount_rw; then
        warn "/system 不可写（verity/动态分区？），跳过钩子；靠 /data/bootsh + persist.sys.usb.otgmode 兜底"
    else
        TMP_ORIG=$(mktemp) || die "mktemp 失败"
        TMP_NEW=$(mktemp)  || die "mktemp 失败"
        "$ADB_BIN" -s "$SERIAL" pull "$TARGET_RC" "$TMP_ORIG" >/dev/null 2>&1 || die "拉取 $TARGET_RC 失败"

        head -n 1 "$TMP_ORIG" | grep -q '^#!' || die "$TARGET_RC 首行不是 shebang，不敢改"

        if ! file_exists "$BACKUP"; then
            "$ADB_BIN" -s "$SERIAL" push "$TMP_ORIG" "$BACKUP" >/dev/null 2>&1 || die "备份失败"
            rsh "chmod 644 $BACKUP" >/dev/null
            ok "原文件已备份到 $BACKUP"
        else
            ok "备份已存在：$BACKUP"
        fi

        # 去掉可能残留的旧钩子行，再在 shebang 后插入一行
        {
            head -n 1 "$TMP_ORIG"
            printf '%s\n' "$HOOK"
            tail -n +2 "$TMP_ORIG" | grep -v '50_usb_otg_peripheral'
        } > "$TMP_NEW"

        # 先推临时文件 -> 校验大小 -> mv 覆盖，避免写一半把 boot 脚本搞坏
        # 注意：不要用 adb shell "cat > file"，老 adbd 下会把内容打到 stdout 并卡住
        "$ADB_BIN" -s "$SERIAL" push "$TMP_NEW" "$TMP_RC" >/dev/null 2>&1 || die "推送临时文件失败"
        NEW_SZ=$(file_size "$TMP_RC")
        WANT_SZ=$(wc -c < "$TMP_NEW" | tr -d ' ')
        [ "$NEW_SZ" = "$WANT_SZ" ] || die "临时文件大小不符（$NEW_SZ != $WANT_SZ）"

        rsh "chmod 750 $TMP_RC; chown root:root $TMP_RC; mv -f $TMP_RC $TARGET_RC; sync" >/dev/null
        remount_ro

        [ "$(hook_count)" != "0" ] || die "注入后仍读不到钩子，请手工检查 $TARGET_RC"
        rm -f "$TMP_ORIG" "$TMP_NEW"
        ok "钩子已注入 $TARGET_RC"
    fi
fi

info "3/4 立即生效（不等重启）"
rsh "setsid $REMOTE_SCRIPT >/dev/null 2>&1 < /dev/null &" >/dev/null

VAL_DEV=$(val_dev "$NODE")
ROLE=""
for _ in {1..20}; do
    sleep 1
    ROLE=$(role_now)
    [ "$ROLE" = "$VAL_DEV" ] && break
done
[ "$ROLE" = "$VAL_DEV" ] || die "写入后 $NODE 仍为 '$ROLE'（期望 $VAL_DEV），查 /data/local/tmp/usb_otg_peripheral.log"
ok "$NODE = $VAL_DEV"

info "4/4 当前状态"
show_status

if [ "$REBOOT" = 1 ]; then
    echo
    info "重启验证开机行为（USB 会重新枚举）…"
    "$ADB_BIN" -s "$SERIAL" reboot
    sleep 5
    BACK=0
    for i in {1..90}; do
        sleep 2
        if [ "$("$ADB_BIN" -s "$SERIAL" get-state 2>/dev/null | tr -d '\r')" = "device" ]; then
            echo "      adb 在 t+$((i * 2))s 回来"
            BACK=1
            break
        fi
    done
    [ "$BACK" = 1 ] || die "重启后 adb 没回来，需人工看机"
    sleep 3
    show_status
fi

echo
ok "完成。开机即 device。下次重启 adb 应自己回来。"
echo "     恢复 host : setprop persist.hw.usb.otg.mode host  然后 echo $(val_host "$NODE") > $NODE"
echo "     彻底卸载 : $0 --uninstall"

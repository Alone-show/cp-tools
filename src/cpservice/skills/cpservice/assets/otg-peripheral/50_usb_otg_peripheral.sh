#!/system/bin/sh
# =============================================================================
# 开机把 USB OTG 口强制为 device / peripheral 模式（RK / T3 通用）
#
#   T3 (sun8iw11p1): /sys/devices/soc.0/usbc0.2/otg_role          usb_device / usb_host / usb_null
#   RK (rk356x 等):  /sys/devices/platform/fe8a0000.usb2-phy/otg_mode   otg / host
#
# 背景: 该口角色由内核 usb-hardware 线程按 ID/VBUS 判定, 开机默认会先进 HOST,
#       所以必须在开机后主动写一次, 并留守护兜底(被 MCU 或 hw scan 改回 host 时纠正)。
#
# 入口1: /system/bin/install-recovery.sh 里的 setsid 调用 (class main, 最早)
# 入口2: /system/bin/run_bootsh.sh 执行 /data/bootsh/*.sh (class late_start)
#        —— 两处都调, 靠下面的单实例锁保证只有一份在跑。
#
# 恢复 host:
#   setprop persist.hw.usb.otg.mode host     # 守护退出, 之后由内核/ID 自行决定
#   echo usb_host > /sys/devices/soc.0/usbc0.2/otg_role          # T3
#   echo host     > /sys/devices/platform/fe8a0000.usb2-phy/otg_mode   # RK
# =============================================================================

LOG=/data/local/tmp/usb_otg_peripheral.log

log() { echo "$(date '+%m-%d %H:%M:%S') $*" >> "$LOG" 2>/dev/null; }

# ---- 单实例: mkdir 是原子的, 避免开机钩子与手工启动同时进来跑出两份 -----------
LOCKDIR=/data/local/tmp/usb_otg_peripheral.lock
if ! mkdir "$LOCKDIR" 2>/dev/null; then
    old=$(cat "$LOCKDIR/pid" 2>/dev/null)
    c=$(tr '\000' ' ' < "/proc/$old/cmdline" 2>/dev/null)
    case "$c" in *usb_otg_peripheral*) exit 0;; esac
    # 死锁残留: 清掉重来
    rm -rf "$LOCKDIR"
    mkdir "$LOCKDIR" 2>/dev/null || exit 0
fi
echo $$ > "$LOCKDIR/pid" 2>/dev/null
trap 'rm -rf "$LOCKDIR"' EXIT

# ---- 找节点并等它就绪 (最多 30s) --------------------------------------------
# T3 的 otg_role 早于 RK 的 otg_mode；两台机器只可能命中一个。
find_node() {
    for cand in /sys/devices/soc.0/usbc0.2/otg_role \
                /sys/devices/platform/fe8a0000.usb2-phy/otg_mode; do
        if [ -w "$cand" ]; then
            NODE="$cand"
            case "$cand" in
                *otg_mode) VAL_DEV=otg ;;
                *)         VAL_DEV=usb_device ;;
            esac
            return 0
        fi
    done
    return 1
}

# 先落属性：即使下面找不到节点，靠固件读属性生效的机型也能用
setprop persist.sys.usb.otgmode peripheral

NODE=""; VAL_DEV=""
i=0
while [ $i -lt 60 ]; do
    find_node && break
    sleep 0.5
    i=$((i + 1))
done
if [ -z "$NODE" ]; then
    log "ERROR: no writable otg node (otg_role / otg_mode)，只留属性，退出"
    exit 1
fi

# ---- 首次强制 ---------------------------------------------------------------
cur=$(cat "$NODE" 2>/dev/null)
if [ "$cur" = "$VAL_DEV" ]; then
    log "boot: $NODE already $VAL_DEV"
else
    echo "$VAL_DEV" > "$NODE"
    log "boot: $NODE ${cur:-unknown} -> $VAL_DEV"
fi

# ---- 守护: 只在值被改动时重写, 避免无意义地反复重新枚举 ----------------------
#      写这个节点会让 gadget 重新 attach, 所以绝不能无脑定时写。
while [ "$(getprop persist.hw.usb.otg.mode)" != "host" ]; do
    sleep 2
    cur=$(cat "$NODE" 2>/dev/null)
    if [ -n "$cur" ] && [ "$cur" != "$VAL_DEV" ]; then
        echo "$VAL_DEV" > "$NODE"
        log "watchdog: $cur -> $VAL_DEV"
    fi
done

log "watchdog: stopped by persist.hw.usb.otg.mode=host"

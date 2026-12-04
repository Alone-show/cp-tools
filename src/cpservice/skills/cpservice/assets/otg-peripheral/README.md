# otg-peripheral —— 安卓验证/刷机前先装：开机强制 OTG=device

安卓默认 OTG 是 Host，重启/刷机后 adb 不回来。装了这个守护，开机自己写 device 节点，
重启后 adb 自动回线，不用在设备上手切。

```bash
./install.sh --status     # 看节点 / 钩子 / 守护
./install.sh              # 安装（幂等；/system 不可写时自动跳过钩子，靠 /data/bootsh + 属性）
./install.sh --reboot     # 装完重启并等 adb 回来（自证）
./install.sh --uninstall  # 摘钩子、停守护、写回 host
```

- 节点自动探测：T3 `/sys/devices/soc.0/usbc0.2/otg_role`（`usb_device`）→ RK `/sys/devices/platform/fe8a0000.usb2-phy/otg_mode`（`otg`）。
- 逃生开关：`setprop persist.hw.usb.otg.mode host` 让守护退出；`--uninstall` 会恢复。
- 写节点会让 USB 重新枚举，安装当下 adb 可能短暂掉线，属正常。
- RK 安卓实机未验证（T3 已跑通）；首次在各机型上看一眼 `install.sh --status` 的 `otg node` 行。

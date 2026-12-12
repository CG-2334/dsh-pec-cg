# 真机（P2）测试脚本

需要一台连着 USB、已授权 USB 调试的 Android 手机。脚本只在**本机临时实例/本机
Gateway** 上操作，产物落在仓库 `.tmp/p2/`（gitignored），不写工作区外。

```bash
# 1) 配对：深链 → 确认框 → 填入地址 → 连接（经 adb reverse 隧道）
bash tests/device/p2-pair.sh

# 2) 其余项手工/半自动：
#    - 深链劫持：adb shell am start -a VIEW -d "ccdsh://pair?url=http://evil.example:7317&code=000000"
#    - 备份：adb backup -f .tmp/p2/backup.ab com.ccdsh.app   （allowBackup=false → 0 字节）
#    - 日志：adb logcat -d | grep -iE "token|bearer|pairing"
#    - 上传 / 输入打断：在手机上发一张图、在回复流式输出时打字
```

2026-12-12 在 vivo V2055A / Android 14 上执行结果：深链确认框正常、伪造 host 不触发、
`allowBackup` 无 ALLOW_BACKUP 标志且 `adb backup` 产出 0 字节、logcat 无令牌、
图片上传成功（电脑端识别截图内容）、流式回复期间输入框内容与键盘保留。详见
`SECURITY-AUDIT-2.1.0.md` §6。

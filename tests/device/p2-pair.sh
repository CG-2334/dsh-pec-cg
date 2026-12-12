#!/usr/bin/env bash
# P2 真机：深链配对到本机 Gateway（adb reverse 隧道）+ 截图/UI dump 取证。
# 一次 adb 会话内完成；输出写文件（避免 adb fork 出的进程抓住管道导致 hang）。
set -u
cd "$(dirname "$0")/../.."
# adb 可来自 PATH，或用 ADB=/path/to/adb 指定。TEMP 沿用系统设置（adb 只在里面写日志）。
ADB="${ADB:-adb}"
OUT=.tmp/p2
LOG="$OUT/pair.log"
mkdir -p "$OUT"
: > "$LOG"

say() { echo "$*" | tee -a "$LOG" >&2; }
adb() { timeout 30 "$ADB" "$@" 2>>"$LOG"; }

say "== 1. adb server + reverse"
adb start-server >/dev/null
adb reverse tcp:7317 tcp:7317 >/dev/null
say "reverse: $(adb reverse --list)"

say "== 2. 回到 App"
adb shell input keyevent KEYCODE_WAKEUP >/dev/null
adb shell wm dismiss-keyguard >/dev/null 2>&1
adb shell am force-stop com.ccdsh.app >/dev/null 2>&1
adb shell am start -n com.ccdsh.app/.MainActivity >/dev/null 2>&1
sleep 3

CODE=$(curl -s -m 5 http://127.0.0.1:7317/api/server | grep -oE '"pairing":\{"value":"[0-9]+"' | grep -oE '[0-9]{6}')
say "pairing code = $CODE"

dump_ui() {
  adb shell uiautomator dump /sdcard/window.xml >/dev/null 2>&1
  adb shell cat /sdcard/window.xml > "$OUT/window.xml" 2>/dev/null
}
center_of() {
  tr '>' '\n' < "$OUT/window.xml" | grep -F "text=\"$1\"" | head -1 |
    grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' |
    sed -E 's/bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]"/\1 \2 \3 \4/' |
    awk '{ if (NF==4) printf "%d %d\n", ($1+$3)/2, ($2+$4)/2 }'
}
has_text() { grep -qF "text=\"$1\"" "$OUT/window.xml"; }

say "== 3. 深链（单引号给设备 shell，防止 & 被拆）"
adb shell "am start -W -a android.intent.action.VIEW -d 'ccdsh://pair?url=http://127.0.0.1:7317&code=$CODE'" >/dev/null
sleep 3
dump_ui
if ! has_text "确认配对"; then
  say "!! 确认框没出现，当前界面："
  grep -oE 'text="[^"]{1,30}"' "$OUT/window.xml" | head -10 | tee -a "$LOG" >&2
  adb exec-out screencap -p > "$OUT/20-no-dialog.png"
  exit 2
fi
say "确认框文本：$(grep -oE 'text="[^"]{1,60}"' "$OUT/window.xml" | tr '\n' ' ' | head -c 400)"
adb exec-out screencap -p > "$OUT/20-dialog.png"

FILL=$(center_of "填入地址")
[ -z "$FILL" ] && { say "!! 找不到「填入地址」"; exit 2; }
say "tap 填入地址 @ $FILL"
adb shell input tap $FILL
sleep 2
# 键盘可能弹起：点标题区域收起，别用 BACK（会退出页面）
adb shell input tap 300 260
sleep 1
adb exec-out screencap -p > "$OUT/21-filled.png"

dump_ui
CONNECT=$(center_of "连接")
[ -z "$CONNECT" ] && { say "!! 找不到「连接」"; grep -oE 'text="[^"]{1,30}"' "$OUT/window.xml" | head -12 | tee -a "$LOG" >&2; exit 2; }
say "tap 连接 @ $CONNECT"
adb shell input tap $CONNECT
sleep 10

adb exec-out screencap -p > "$OUT/22-connected.png"
dump_ui
say "当前页面文本：$(grep -oE 'text="[^"]{1,40}"' "$OUT/window.xml" | head -8 | tr '\n' ' ')"
say "JS 控制台：$(adb logcat -d 2>/dev/null | grep -E 'ccdsh-web' | tail -5 | tr '\n' ' ' | head -c 400)"
say "网关设备：$(curl -s -m 5 http://127.0.0.1:7317/api/server | grep -oE '"devices":\[[^]]*\]' | head -c 500)"
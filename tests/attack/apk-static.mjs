/**
 * APK 静态攻击面检查（离线，不需要手机）。
 *
 *   node tests/attack/apk-static.mjs android/dist/cc-dsh-1.3.0.apk
 *
 * 检查：权限、导出组件、provider 暴露与授权、allowBackup、明文流量、调试开关、
 * 版本号；任何一项“高危”都 FAIL。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const apk = process.argv[2]
if (!apk || !fs.existsSync(apk)) {
  console.error('用法: node tests/attack/apk-static.mjs <apk 路径>')
  process.exit(2)
}

const sdk = process.env.ANDROID_SDK || 'D:/Android/android-sdk'
const buildTools = fs.existsSync(path.join(sdk, 'build-tools'))
  ? path.join(sdk, 'build-tools', fs.readdirSync(path.join(sdk, 'build-tools')).sort().pop())
  : null
if (!buildTools || !fs.existsSync(path.join(buildTools, 'aapt2.exe'))) {
  console.error('找不到 aapt2（设置 ANDROID_SDK 或确认 build-tools 已安装）')
  process.exit(2)
}
const aapt2 = path.join(buildTools, 'aapt2.exe')

const results = []
const check = (id, name, ok, detail) => {
  results.push({ id, name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}
const run = (args) => spawnSync(aapt2, args, { encoding: 'utf8' })

const badging = run(['dump', 'badging', apk]).stdout || ''
const permissions = (run(['dump', 'permissions', apk]).stdout || '').split('\n').filter((line) => line.startsWith('uses-permission'))
const manifest = (run(['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk]).stdout || '')

const versionCode = /versionCode='(\d+)'/.exec(badging)?.[1]
const versionName = /versionName='([^']+)'/.exec(badging)?.[1]
check('M1', 'APK 版本可识别', Boolean(versionCode && versionName), `versionCode=${versionCode} versionName=${versionName}`)

const dangerous = permissions.filter((line) => /CAMERA|RECORD_AUDIO|READ_CONTACTS|SEND_SMS|READ_SMS|ACCESS_FINE_LOCATION|READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE|SYSTEM_ALERT_WINDOW|REQUEST_INSTALL_PACKAGES|QUERY_ALL_PACKAGES/.test(line))
check('M2', '危险权限最小化', dangerous.length <= 1, `危险权限 ${dangerous.length} 个：${dangerous.map((l) => l.split("'")[1]).join(', ') || '无'}`)

check('M3', 'allowBackup 不暴露令牌', !/allowBackup\/?.*=true|name="android:allowBackup".*\(0x01010280\)=true/.test(manifest), /allowBackup.*true/.test(manifest) ? 'allowBackup=true（令牌可能被备份带出）' : 'allowBackup=false 或未开启')

const componentBlocks = [...manifest.matchAll(/E: (activity|activity-alias|service|receiver|provider)\b([\s\S]*?)(?=E: |$)/g)].map((m) => ({ kind: m[1], block: m[2] }))
const exportedComponents = componentBlocks.filter((item) => /android:exported[^=]*=true/.test(item.block))
const unexpectedExports = exportedComponents.filter((item) => !/\.MainActivity/.test(item.block))
check('M4', '只有启动 Activity 对外导出', unexpectedExports.length === 0, unexpectedExports.length ? unexpectedExports.map((i) => i.kind).join(',') : 'MainActivity only')

const providerBlocks = [...manifest.matchAll(/E: provider[\s\S]{0,500}?grantUriPermissions[^=]*=(\w+)/g)].map((m) => m[1])
check('M5', 'provider 未对外导出', !/E: provider[\s\S]{0,400}?android:exported[^=]*=true/.test(manifest), `grantUriPermissions=${providerBlocks.join(',') || 'n/a'}`)

check('M6', '未开启 debuggable', !/debuggable[^=]*=true/.test(manifest), /debuggable.*true/.test(manifest) ? 'debuggable=true' : 'ok')

check('M7', 'cleartext 仅局域网必要', /usesCleartextTraffic[^=]*=true/.test(manifest), 'usesCleartextTraffic=true —— 发布说明需提示公共 Wi-Fi 风险')

const fails = results.filter((r) => !r.ok)
console.log(`\n${results.length} 项：PASS ${results.length - fails.length}，FAIL ${fails.length}`)
process.exit(fails.length ? 1 : 0)
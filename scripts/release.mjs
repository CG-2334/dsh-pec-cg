/**
 * 打包发布物：从一个干净、只含「可公开」文件的树生成 zip / tgz 与校验和。
 *
 *   node scripts/release.mjs [--out dist/release]
 *
 * 本机专有模块（朗读 TTS、千问额度、WB 额度）默认不打包；它们依赖作者机器上的
 * Python/CLI/插件，发布版由 gateway 的可选加载逻辑自动降级。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const work = path.join(root, 'work')
const pkg = JSON.parse(fs.readFileSync(path.join(work, 'package.json'), 'utf8'))
const outIndex = process.argv.indexOf('--out')
const outRoot = outIndex > -1 ? path.resolve(process.argv[outIndex + 1]) : path.join(root, 'dist', 'release')
// Never write (or delete) outside the repo: --out is a staging location only.
const distRoot = path.join(root, 'dist')
const outRelative = path.relative(distRoot, outRoot)
if (outRelative.startsWith('..') || path.isAbsolute(outRelative)) {
  throw new Error('--out must stay inside ' + distRoot + ' (got ' + outRoot + ')')
}
/** Plugin-only release: keep the APK out until it passed device validation. */
const noApk = process.argv.includes('--no-apk')

/** 随发布物提供的文件；本机专有模块不在此列。 */
const PUBLIC_FILES = [
  'package.json',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale',
  'web',
  'detail',
  'screenshots.json',
]
/** work/lib 里可公开的模块（排除本机专有）。 */
const LOCAL_ONLY_MODULES = new Set(['tts.js', 'credits.js', 'qwen-credits.js', 'wb-credits.js'])

function copy(relative) {
  const from = path.join(work, relative)
  const to = path.join(stage, relative)
  if (!fs.existsSync(from)) throw new Error('missing source: ' + relative)
  fs.cpSync(from, to, { recursive: true })
}

const stageName = 'dsh-pec-cn'
const stage = path.join(outRoot, stageName)
fs.rmSync(outRoot, { recursive: true, force: true })
fs.mkdirSync(stage, { recursive: true })

for (const entry of PUBLIC_FILES) copy(entry)
for (const entry of fs.readdirSync(path.join(work, 'lib'))) {
  if (!entry.endsWith('.js')) continue
  if (LOCAL_ONLY_MODULES.has(entry)) continue
  copy(path.join('lib', entry))
}
// 许可与用户文档
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'))
fs.copyFileSync(path.join(root, 'THIRD-PARTY-NOTICES.md'), path.join(stage, 'THIRD-PARTY-NOTICES.md'))
fs.copyFileSync(path.join(root, 'README-USER.md'), path.join(stage, 'README.md'))
fs.copyFileSync(path.join(root, 'USAGE.md'), path.join(stage, 'USAGE.md'))

// 插件身份：本地仓库沿用 dsh-pec（profile 里已按这个名字加载），发布包改成 dsh-pec-cn，
// 否则加载器会去解析官方的 dsh-pec 包。
const PLUGIN_NAME = stageName
const patchPath = path.join(stage, 'cordis.patch.yml')
if (fs.existsSync(patchPath)) {
  fs.writeFileSync(patchPath, fs.readFileSync(patchPath, 'utf8')
    .replace(/(id:\s*)dsh-pec\b/g, '$1' + PLUGIN_NAME)
    .replace(/(name:\s*)dsh-pec\b/g, '$1' + PLUGIN_NAME))
}

// 客户端模块的注册 id 必须等于包名（dsh-pec-cn）。DSH 客户端加载器按包名找注册项，
// 不一致会报 "loaded without registering" —— 设置里的「手机连接」面板不会出现。
const clientPath = path.join(stage, 'client.js')
if (fs.existsSync(clientPath)) {
  const clientSource = fs.readFileSync(clientPath, 'utf8')
  const rewritten = clientSource.replace(/(__ModuleLoader__\.load\(\{\s*id:\s*)'dsh-pec'/, "$1'dsh-pec-cn'")
  if (rewritten === clientSource) throw new Error('client.js: client module id not rewritten')
  fs.writeFileSync(clientPath, rewritten)
}

// 清单：发布包里到底有什么
const files = []
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else files.push(path.relative(stage, full).split(path.sep).join('/'))
  }
}
walk(stage)
files.sort()
fs.writeFileSync(path.join(stage, 'FILELIST.txt'), files.join('\n') + '\n')

const versioned = `${stageName}-${pkg.version}`
const zipPath = path.join(outRoot, `${versioned}.zip`)
const tgzPath = path.join(outRoot, `${versioned}.tgz`)

const tar = spawnSync('tar', ['-czf', tgzPath, '-C', outRoot, stageName], { stdio: 'inherit' })
if (tar.status !== 0) throw new Error('tar failed — 需要系统自带 tar（Windows 10+ 可用）')
const ps = spawnSync('powershell', [
  '-NoProfile',
  '-Command',
  `Compress-Archive -Path '${stage}' -DestinationPath '${zipPath}' -Force`,
], { stdio: 'inherit' })
if (ps.status !== 0) throw new Error('Compress-Archive failed')

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}
// 若本机已构建 APK，一并放进发布目录（GitHub Release 的第二个附件）。
const apkDir = path.join(root, 'android', 'dist')
let apkPath = null
if (!noApk && fs.existsSync(apkDir)) {
  const parseVersion = (name) => name.replace(/^cc-dsh-/, '').replace(/\.apk$/, '').split('.').map(Number)
  const byVersion = (a, b) => {
    const va = parseVersion(a)
    const vb = parseVersion(b)
    for (let i = 0; i < 3; i += 1) if (va[i] !== vb[i]) return va[i] - vb[i]
    return 0
  }
  const apks = fs.readdirSync(apkDir).filter((name) => /^cc-dsh-\d+\.\d+\.\d+\.apk$/.test(name)).sort(byVersion)
  if (apks.length) {
    apkPath = path.join(outRoot, apks[apks.length - 1])
    fs.copyFileSync(path.join(apkDir, apks[apks.length - 1]), apkPath)
  } else {
    console.log('注意：没有可附加的 APK（android/dist 为空）')
  }
}
const APK_ARTIFACT = apkPath
const sums = [zipPath, tgzPath, ...(apkPath ? [apkPath] : [])].map((file) => `${sha256(file)}  ${path.basename(file)}`).join('\n')
fs.writeFileSync(path.join(outRoot, 'SHA256SUMS.txt'), sums + '\n')
console.log(`\n发布包：${outRoot}`)
console.log(sums)
console.log(`文件数：${files.length}（本机专有模块已排除：${[...LOCAL_ONLY_MODULES].join(', ')}）`)
console.log(`版本：${pkg.version}  包名：${pkg.name}`)

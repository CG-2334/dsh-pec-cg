/**
 * 发布身份一致性测试（2.1.2 起）。
 *
 * DSH 客户端加载器按「包名」找客户端模块注册项：client.js 里
 * `__ModuleLoader__.load({ id })` 的 id 必须等于 package.json 的 name，
 * 否则会报 `loaded without registering "<包名>"`，设置里的「手机连接」面板不加载。
 * 另外 dsh-plugin.org 要求仓库根有 package.json（包名 + 版本），README 带授权声明
 * 和完整安装命令。
 *
 *   node tests/release/identity.test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(root, rel))

const results = []
const record = (id, name, ok, detail) => {
  results.push({ id, name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}
const clientId = (source) => {
  const m = source.match(/__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/)
  return m ? m[1] : null
}

const workPkg = JSON.parse(read('work/package.json'))
const rootPkg = JSON.parse(read('package.json'))
const workClient = read('work/client.js')
const rootClient = read('client.js')
const rootPatch = read('cordis.patch.yml')
const readme = read('README-USER.md')

const NAME = 'dsh-pec-cn'
record('I1', 'work/package.json 包名为 dsh-pec-cn', workPkg.name === NAME, `name=${workPkg.name} version=${workPkg.version}`)
record('I2', '仓库根 package.json 与 work 同名同版本（dsh-plugin.org 要求）',
  rootPkg.name === workPkg.name && rootPkg.version === workPkg.version,
  `root=${rootPkg.name}@${rootPkg.version} work=${workPkg.name}@${workPkg.version}`)
record('I3', '根 package.json 的 dsh.bundle.patch 指向存在的 patch 文件',
  Boolean(rootPkg.dsh?.bundle?.patch) && exists(rootPkg.dsh.bundle.patch.replace(/^\.\//, '')),
  String(rootPkg.dsh?.bundle?.patch))
record('I4', '根 package.json 的 exports . 与 ./client 指向存在的文件',
  exists(rootPkg.exports['.'].replace(/^\.\//, '')) && exists(rootPkg.exports['./client'].replace(/^\.\//, '')),
  JSON.stringify({ '.': rootPkg.exports['.'], './client': rootPkg.exports['./client'] }))
record('I5', '根 cordis.patch.yml 的 id/name 等于包名',
  new RegExp(`id:\\s*${NAME}\\b`).test(rootPatch) && new RegExp(`name:\\s*${NAME}\\b`).test(rootPatch),
  rootPatch.split('\n').slice(1, 3).join(' | ').trim())
record('I6', '根 client.js 的注册 id 等于包名（dsh-plugin.org / github 安装可用）',
  clientId(rootClient) === NAME, `id=${clientId(rootClient)}`)
const expectedRootClient = workClient.replace(/(__ModuleLoader__\.load\(\{\s*id:\s*)'dsh-pec'/, "$1'dsh-pec-cn'")
record('I7', '根 client.js 与 work/client.js 仅注册 id 一处差异（不漂移）',
  rootClient === expectedRootClient, rootClient === expectedRootClient ? 'identical except id' : 'content drifted')
record('I8', 'work/client.js 仍注册本地开发身份 dsh-pec（profile 里是 dsh-pec）',
  clientId(workClient) === 'dsh-pec', `id=${clientId(workClient)}`)
record('I9', 'README 含 dsh-plugin.org 授权声明', readme.includes('This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.'))
record('I10', 'README 含完整安装命令 --profile web add', readme.includes('dsh plugin --profile web add dsh-pec-cn'))
record('I11', 'README 含当前版本发布包文件名', readme.includes(`dsh-pec-cn-${workPkg.version}.zip`))

// 构建产物（dist/ 为 gitignored，存在时检查）
const stage = `dist/release/${NAME}`
if (exists(stage)) {
  const stageClient = read(`${stage}/client.js`)
  const stagePatch = read(`${stage}/cordis.patch.yml`)
  const stagePkg = JSON.parse(read(`${stage}/package.json`))
  const stageReadme = read(`${stage}/README.md`)
  record('I12', '发布包 client.js 注册 id == dsh-pec-cn（修复 2.1.1 的面板不加载）',
    clientId(stageClient) === NAME, `id=${clientId(stageClient)}`)
  record('I13', '发布包 cordis.patch.yml id/name == dsh-pec-cn',
    new RegExp(`id:\\s*${NAME}\\b`).test(stagePatch) && new RegExp(`name:\\s*${NAME}\\b`).test(stagePatch))
  record('I14', '发布包版本与包名正确', stagePkg.name === NAME && stagePkg.version === workPkg.version,
    `${stagePkg.name}@${stagePkg.version}`)
  record('I15', '发布包不含本机专有模块',
    ['lib/tts.js', 'lib/credits.js', 'lib/qwen-credits.js', 'lib/wb-credits.js'].every((f) => !exists(`${stage}/${f}`)))
  record('I16', '发布包 README 含授权声明与安装命令',
    stageReadme.includes('This project authorizes [DSH Plugin](https://dsh-plugin.org/)') &&
    stageReadme.includes('dsh plugin --profile web add dsh-pec-cn'))
} else {
  console.log('SKIP  dist/release 不存在（先跑 scripts/release.mjs 再验证发布包身份）')
}

const fails = results.filter((row) => !row.ok).length
console.log(`\n${results.length} 项：PASS ${results.length - fails}，FAIL ${fails}`)
process.exit(fails ? 1 : 0)

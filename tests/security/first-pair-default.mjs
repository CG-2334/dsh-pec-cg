// 安全默认：插件默认不再允许「首次配对免码」。
// 维护者（awesome-dsh-plugin PR #22564）指出：默认 host 0.0.0.0 + allowFirstPair
// 会让同网段陌生设备在用户扫码前直接 POST /api/pair 拿到令牌。现在：
//   - index.js 的 DEFAULTS.allowFirstPair = false
//   - gateway 也把「未显式传 allowFirstPair: true」视为拒绝
// 只有显式设置 allowFirstPair: true 时，全新电脑在私网内才恢复旧的免码首配。
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const indexSource = fs.readFileSync(path.join(here, '..', '..', 'work', 'index.js'), 'utf8')

const results = []
const record = (id, name, ok, detail) => {
  results.push({ id, name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}

record('D1', 'index.js 默认 allowFirstPair = false', /allowFirstPair:\s*false/.test(indexSource), 'DEFAULTS')
record('D2', 'index.js 仅显式 true 才开启', /allowFirstPair:\s*options\.allowFirstPair === true/.test(indexSource), 'options mapping')

const noop = () => {}
const ctx = { get: () => undefined, on: () => noop, effect: (fn) => { try { fn() } catch { /* ignore */ } return noop } }
const home = mkScratch('first-pair-')
process.env.DSH_HOME = home
const { Gateway } = await import('../../work/lib/gateway.js')

const start = async (extra) => {
  const gateway = new Gateway(ctx, {
    port: 0, host: '127.0.0.1', autoPair: false, discovery: false,
    log: { info: noop, warn: noop, error: noop },
    ...extra,
  })
  await gateway.start()
  return gateway
}
const postPair = (port, body) => new Promise((resolve) => {
  const payload = JSON.stringify(body)
  const req = http.request({
    host: '127.0.0.1', port, method: 'POST', path: '/api/pair',
    headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
  }, (res) => {
    let text = ''
    res.on('data', (c) => { text += c })
    res.on('end', () => resolve({ status: res.statusCode, body: text }))
  })
  req.on('error', () => resolve({ status: 0, body: '' }))
  req.end(payload)
})

// 1) 不传 allowFirstPair：默认必须拒绝免码
const dflt = await start({})
const dfltRes = await postPair(dflt.port, { name: 'attacker-phone', code: '' })
record('D3', '默认配置：同网段免码 POST /api/pair 被拒绝', dfltRes.status === 401, `status=${dfltRes.status} body=${dfltRes.body.slice(0, 60)}`)
const devicesDefault = dflt.state.devices().length
record('D4', '默认配置：未生成任何设备令牌', devicesDefault === 0, `devices=${devicesDefault}`)
await dflt.stop()

// 2) 显式 allowFirstPair: true：保留旧行为（用户自愿）
const opted = await start({ allowFirstPair: true })
const optedRes = await postPair(opted.port, { name: 'trusted-phone', code: '' })
record('D5', '显式 allowFirstPair: true 时可免码首配（旧行为可选）', optedRes.status === 200, `status=${optedRes.status}`)
await opted.stop()
rmScratch(home)

const fails = results.filter((row) => !row.ok).length
console.log(`\n${results.length} 项：PASS ${results.length - fails}，FAIL ${fails}`)
process.exit(fails ? 1 : 0)

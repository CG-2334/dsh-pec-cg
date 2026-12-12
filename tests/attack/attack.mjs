/**
 * dsh-pec-cn 攻击回归（授权测试：只打本机 127.0.0.1 上的网关）。
 *
 * 默认 standalone：用假 ctx 起一个真实 Gateway（随机端口、临时 DSH_HOME），
 * 全部攻击都落在这里，不会碰真实配对状态、不会轮换你手机用的配对码。
 *
 *   node tests/attack/attack.mjs                 # standalone 全套
 *   node tests/attack/attack.mjs --live          # 只对 127.0.0.1:7317 跑只读探测
 *
 * 判定约定：PASS = 攻击被挡住；FAIL = 拿到了不该拿到的东西；NOTE = 已知设计/信息级。
 */
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const live = process.argv.includes('--live')
const results = []
const record = (id, name, verdict, detail) => {
  results.push({ id, name, verdict, detail })
  const tag = verdict === 'PASS' ? 'PASS' : verdict === 'NOTE' ? 'NOTE' : 'FAIL'
  console.log(`${tag}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}

const request = ({ port, method = 'GET', urlPath = '/api/ping', headers = {}, body = null, host = '127.0.0.1' }) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: urlPath, headers }, (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })

// ---------------------------------------------------------------- standalone
let port = 0
let gateway = null
let cleanup = () => {}
if (!live) {
  const home = mkScratch('dsh-pec-attack-')
  process.env.DSH_HOME = home
  const { Gateway } = await import('../../work/lib/gateway.js')
  const noop = () => {}
  const ctx = { get: () => undefined, on: () => noop, effect: (fn) => { try { fn() } catch {} return noop } }
  gateway = new Gateway(ctx, {
    port: 0, host: '127.0.0.1', autoPair: false, discovery: false, allowFirstPair: false,
    log: { info: noop, warn: noop, error: noop },
  })
  await gateway.start()
  port = gateway.port
  cleanup = async () => {
    try { await gateway.stop() } catch {}
    rmScratch(home)
  }
  console.log(`standalone gateway on 127.0.0.1:${port} (DSH_HOME=${home})\n`)
} else {
  port = 7317
  console.log('live mode: 只读探测 127.0.0.1:7317\n')
}

const status = async (options) => (await request({ port, ...options })).status
const bodyOf = async (options) => (await request({ port, ...options })).body

try {
  // ------------------------------------------------------------- A. Host/Origin
  if (!live) {
    record('H1', 'DNS rebinding: Host 非本机名', await status({ urlPath: '/api/server', headers: { host: 'evil.example:' + port } }) === 403 ? 'PASS' : 'FAIL')
    record('H2', 'Host 后缀伪造 127.0.0.1.evil.example', await status({ urlPath: '/api/server', headers: { host: '127.0.0.1.evil.example:' + port } }) === 403 ? 'PASS' : 'FAIL')
    record('H3', 'Host userinfo 伪造 evil@127.0.0.1', await status({ urlPath: '/api/server', headers: { host: 'evil@127.0.0.1:' + port } }) === 403 ? 'PASS' : 'FAIL')
  }
  {
    const res = await request({ port, urlPath: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'https://evil.example' } })
    record('O1', '跨源 GET（evil origin）', res.status === 403 && !res.headers['access-control-allow-origin'] ? 'PASS' : 'FAIL', `status=${res.status} acao=${res.headers['access-control-allow-origin'] || 'none'}`)
    const pre = await request({ port, method: 'OPTIONS', urlPath: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'https://evil.example', 'access-control-request-method': 'POST' } })
    record('O2', '跨源预检（evil origin）', pre.status === 403 ? 'PASS' : 'FAIL', `status=${pre.status} acao=${pre.headers['access-control-allow-origin'] || 'none'}`)
    const nul = await request({ port, urlPath: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'null' } })
    record('O3', 'sandbox iframe（Origin: null）', nul.status === 403 ? 'PASS' : 'FAIL', `status=${nul.status}`)
    const okOrigin = await request({ port, urlPath: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:12345' } })
    record('O4', '桌面 loopback origin 放行（应可用）', okOrigin.status === 200 && okOrigin.headers['access-control-allow-origin'] === 'http://127.0.0.1:12345' ? 'PASS' : 'FAIL', `status=${okOrigin.status}`)
  }

  // ------------------------------------------------------------- B. Auth
  {
    const proxied = await request({ port, urlPath: '/api/server', headers: { host: 'pec.example.com', 'cf-connecting-ip': '203.0.113.9' } })
    record('A1', '伪造隧道头冒充 owner', proxied.status === 401 ? 'PASS' : 'FAIL', `status=${proxied.status}`)
    const realIp = await request({ port, urlPath: '/api/server', headers: { host: 'evil.example:' + port, 'x-real-ip': '203.0.113.9' } })
    record('A2', 'X-Real-IP 绕过 Host 门（回归）', realIp.status === 401 || realIp.status === 403 ? 'PASS' : 'FAIL', `status=${realIp.status}`)
    const badToken = await request({ port, urlPath: '/api/server', headers: { host: '127.0.0.1:' + port, authorization: 'Bearer deadbeef' } })
    record('A3', '伪造 Bearer（回环源仍是 owner）', badToken.status === 200 ? 'NOTE' : badToken.status === 401 ? 'PASS' : 'FAIL', `status=${badToken.status}（loopback 设计为 owner）`)
  }
  if (!live) {
    const files = await request({ port, urlPath: '/api/files/read?path=' + encodeURIComponent('C:/Windows/win.ini'), headers: { host: 'evil.example:' + port, origin: 'http://evil.example:' + port } })
    record('A4', '跨源读任意文件', files.status === 403 ? 'PASS' : 'FAIL', `status=${files.status}`)
    const runs = await request({ port, method: 'POST', urlPath: '/api/runs', headers: { host: 'evil.example:' + port, origin: 'http://evil.example:' + port, 'content-type': 'application/json' }, body: '{"command":"whoami"}' })
    record('A5', '跨源执行命令', runs.status === 403 ? 'PASS' : 'FAIL', `status=${runs.status}`)
    const traversal = await request({ port, urlPath: '/api/attachments/..%2F..%2Fstate.json', headers: { host: '127.0.0.1:' + port } })
    record('A6', '附件 id 路径穿越', traversal.status !== 200 || !traversal.body.includes('devices') ? 'PASS' : 'FAIL', `status=${traversal.status}`)
  }

  // ------------------------------------------------------------- C. CSRF
  {
    const form = await request({ port, method: 'POST', urlPath: '/api/pair', headers: { host: '127.0.0.1:' + port, 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=000000' })
    record('C1', '表单 POST（经典 CSRF）', form.status === 415 ? 'PASS' : 'FAIL', `status=${form.status}`)
    const multi = await request({ port, method: 'POST', urlPath: '/api/settings/ui', headers: { host: '127.0.0.1:' + port, 'content-type': 'multipart/form-data; boundary=x' }, body: '--x--' })
    record('C2', 'multipart POST', multi.status === 415 ? 'PASS' : 'FAIL', `status=${multi.status}`)
    const getRotate = await request({ port, urlPath: '/api/pairing/rotate', headers: { host: '127.0.0.1:' + port } })
    record('C3', '只读 GET 触发状态变更', getRotate.status === 404 || getRotate.status === 405 ? 'PASS' : 'FAIL', `status=${getRotate.status}`)
  }

  // ------------------------------------------------------------- D. Pairing
  if (!live) {
    let statuses = []
    for (let i = 0; i < 7; i += 1) {
      const res = await request({ port, method: 'POST', urlPath: '/api/pair', headers: { host: '127.0.0.1:' + port, 'content-type': 'application/json' }, body: '{"code":"000000"}' })
      statuses.push(res.status)
    }
    record('P1', '配对码暴力尝试被限速', statuses.includes(429) ? 'PASS' : 'FAIL', statuses.join(','))
    const freePair = await request({ port, method: 'POST', urlPath: '/api/pair', headers: { host: 'pec.example.com', 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' }, body: '{"name":"attacker"}' })
    record('P2', '隧道请求免码首配', freePair.status === 401 || freePair.status === 403 ? 'PASS' : 'FAIL', `status=${freePair.status} body=${freePair.body.slice(0, 60)}`)
  }

  // ------------------------------------------------------------- E. Static/Info
  if (!live) {
    for (const [id, urlPath] of [
      ['S1', '/../package.json'],
      ['S2', '/..%2f..%2fetc%2fpasswd'],
      ['S3', '/web/../../package.json'],
      ['S4', '/vendor/../../package.json'],
    ]) {
      const res = await request({ port, urlPath, headers: { host: '127.0.0.1:' + port } })
      const leaked = res.status === 200 && /"(name|dependencies)"|root:/.test(res.body)
      record(id, `静态路径穿越 ${urlPath}`, leaked ? 'FAIL' : 'PASS', `status=${res.status}`)
    }
  }
  {
    const health = await request({ port, urlPath: '/api/health', headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:12345' } })
    record('I1', 'health 泄露运行时版本（信息级）', health.status === 200 && /"runtime"/.test(health.body) ? 'NOTE' : 'PASS', '仅 loopback/白名单来源可读；发布考虑精简')
  }
  if (!live) {
    const debug = await request({ port, urlPath: '/api/debug/state', headers: { host: '127.0.0.1:' + port } })
    record('I2', '/api/debug/state 暴露内部状态', debug.status === 200 ? 'NOTE' : 'PASS', `status=${debug.status}（owner-only；建议发布版关闭 debug）`)
  }

  // ------------------------------------------------------------- F. Headers
  {
    const res = await request({ port, urlPath: '/api/ping', headers: { host: '127.0.0.1:' + port } })
    record('X1', '公开路由无通配 CORS', res.headers['access-control-allow-origin'] === '*' ? 'FAIL' : 'PASS', `acao=${res.headers['access-control-allow-origin'] || 'none'}`)
  }
} finally {
  const fails = results.filter((item) => item.verdict === 'FAIL')
  const notes = results.filter((item) => item.verdict === 'NOTE')
  console.log(`\n${results.length} 项：PASS ${results.length - fails.length - notes.length}，FAIL ${fails.length}，NOTE ${notes.length}`)
  if (fails.length) for (const fail of fails) console.log('  FAIL ->', fail.id, fail.name, fail.detail || '')
  await cleanup()
  process.exit(fails.length ? 1 : 0)
}

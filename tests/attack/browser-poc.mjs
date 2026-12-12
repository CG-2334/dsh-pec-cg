/**
 * P1-b：浏览器侧攻击面验证（无需真机）。
 *
 *   node tests/attack/browser-poc.mjs
 *
 * 起临时 Gateway（新代码）+ 一个"攻击者站点"，攻击者页面**从 evil.test 源加载**
 * （Chrome --host-resolver-rules 把 evil.test 指到 127.0.0.1，--no-proxy-server
 * 避免系统代理干扰），验证：
 *   A. 跨源 fetch（cors）读 /api/server 被拒（非 loopback 源 → 403 / 无 ACAO）。
 *   B. 带自定义头的跨源请求被预检挡住（服务端不对 evil 源放行）。
 *   C. DNS rebinding 形态：请求 Host=evil.test 必须 403。
 *   D/E. 跨源表单 / text/plain JSON POST 由服务端挡下（403），不是靠 CORS 遮住。
 *
 * 判定以**服务端实际状态**为准；浏览器侧只作为"页面确实拿不到数据"的旁证，
 * 避免把"读不到响应"误当成"服务端拒绝"（loopback 源是受信源，不能拿来测跨源）。
 */
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const home = mkScratch('browser-')
process.env.DSH_HOME = home
const noop = () => {}
const { Gateway } = await import('../../work/lib/gateway.js')
const ctx = { get: () => undefined, on: () => noop, effect: (fn) => { try { fn() } catch {}; return noop } }
const gateway = new Gateway(ctx, {
  port: 0, host: '127.0.0.1', autoPair: false, discovery: false, allowFirstPair: false,
  log: { info: noop, warn: noop, error: noop },
})
await gateway.start()
const gwPort = gateway.port

const results = []
const record = (id, name, ok, detail) => {
  const verdict = ok === true ? 'PASS' : ok === 'NOTE' ? 'NOTE' : 'FAIL'
  results.push({ id, name, verdict, detail })
  console.log(`${verdict}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}

// ---- 攻击者站点（从 evil.test 源加载） -------------------------------------
const ATTACK_HTML = `<!doctype html><meta charset="utf-8"><title>attack</title>
<body><pre id="out">running</pre>
<script>
const GW = 'http://127.0.0.1:${gwPort}'
const GW_EVIL_HOST = 'http://evil.test:${gwPort}'
const log = []
const push = (id, note) => log.push({ id, note })

async function tryFetch(url, options) {
  try {
    const res = await fetch(url, options)
    return { ok: true, status: res.status, type: res.type }
  } catch (error) {
    return { ok: false, error: String(error && error.message || error) }
  }
}

async function run() {
  // A: 跨源读取（不带 credentials，排除"缺 ACAO-credentials"这种假象）
  const a = await tryFetch(GW + '/api/server', { mode: 'cors' })
  push('A', a.ok ? 'status=' + a.status : 'blocked: ' + a.error)

  // B: 带自定义头 → 触发预检；evil 源不应拿到 allow-origin
  const b = await tryFetch(GW + '/api/sessions/attack/prompt', {
    method: 'POST', mode: 'cors',
    headers: { 'content-type': 'application/json', 'x-ccdsh-csrf': '1' },
    body: JSON.stringify({ text: 'pwn' }),
  })
  push('B', b.ok ? 'status=' + b.status : 'blocked: ' + b.error)

  // C: DNS rebinding 形态（页面与目标都用 evil.test 主机名）
  const c = await tryFetch(GW_EVIL_HOST + '/api/server', { mode: 'cors' })
  push('C', c.ok ? 'status=' + c.status : 'blocked: ' + c.error)

  document.getElementById('out').textContent = JSON.stringify(log)
  try { await fetch('/report', { method: 'POST', body: JSON.stringify(log) }) } catch {}
}
run()
</script></body>`

let report = null
const attacker = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/report') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try { report = JSON.parse(body) } catch { report = [] }
      res.writeHead(204); res.end()
    })
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(ATTACK_HTML)
})
await new Promise((resolve) => attacker.listen(0, '127.0.0.1', resolve))
const atkPort = attacker.address().port
const evilOrigin = `http://evil.test:${atkPort}`

// ---- Chrome ---------------------------------------------------------------
const candidates = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean)
const chrome = candidates.find((file) => fs.existsSync(file))
if (!chrome) {
  console.log('SKIP: 未找到 Chrome/Edge，无法执行浏览器 PoC')
  await gateway.stop(); attacker.close(); rmScratch(home)
  process.exit(2)
}

const profile = mkScratch('chrome-')
const chromeArgs = [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server',
  `--user-data-dir=${profile}`,
  '--host-resolver-rules=MAP evil.test 127.0.0.1',
  '--virtual-time-budget=12000',
  '--dump-dom',
  `http://evil.test:${atkPort}/`,
]
console.log(`chrome: ${chrome}`)
console.log(`gateway 127.0.0.1:${gwPort}   attacker ${evilOrigin}`)
const child = spawn(chrome, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] })
let dom = ''
child.stdout.on('data', (c) => { dom += c })
child.stderr.on('data', () => {})
const exitCode = await new Promise((resolve) => {
  const timer = setTimeout(() => { try { child.kill() } catch {} resolve(-1) }, 45_000)
  child.on('exit', (code) => { clearTimeout(timer); resolve(code) })
})

for (let i = 0; i < 40 && !report; i += 1) await new Promise((r) => setTimeout(r, 250))

const byId = new Map((report || []).map((row) => [row.id, row]))
const noteOf = (id) => byId.get(id)?.note || 'no report'
const blockedInBrowser = (id) => {
  const row = byId.get(id)
  return Boolean(row) && !/^status=/.test(row.note)
}

record('A', '跨源读取 /api/server：浏览器拿不到数据', blockedInBrowser('A'), noteOf('A'))
record('B', '跨源自定义头请求被预检/服务端挡住', blockedInBrowser('B'), noteOf('B'))
record('C', 'DNS rebinding（页面与目标同为 evil.test）被挡', blockedInBrowser('C'), noteOf('C'))

// ---- 服务端独立复验（判定依据） --------------------------------------------
const rawRequest = ({ method, urlPath, headers, body = '' }) => new Promise((resolve) => {
  const req = http.request({
    host: '127.0.0.1', port: gwPort, method, path: urlPath, headers,
  }, (res) => {
    let text = ''
    res.on('data', (c) => { text += c })
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
  })
  req.on('error', () => resolve({ status: 0, headers: {}, body: '' }))
  req.end(body || undefined)
})

const evilRead = await rawRequest({
  method: 'GET', urlPath: '/api/server',
  headers: { host: '127.0.0.1:' + gwPort, origin: evilOrigin },
})
record('A2', '服务端对 evil 源回 403 且不下发 ACAO', evilRead.status === 403 && !evilRead.headers['access-control-allow-origin'], `status=${evilRead.status} acao=${evilRead.headers['access-control-allow-origin'] || 'none'}`)

const evilPreflight = await rawRequest({
  method: 'OPTIONS', urlPath: '/api/sessions/attack/prompt',
  headers: {
    host: '127.0.0.1:' + gwPort, origin: evilOrigin,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type,x-ccdsh-csrf',
  },
})
record('B2', '预检不对 evil 源放行 allow-origin', !evilPreflight.headers['access-control-allow-origin'], `status=${evilPreflight.status} acao=${evilPreflight.headers['access-control-allow-origin'] || 'none'}`)

const evilHost = await rawRequest({
  method: 'GET', urlPath: '/api/server', headers: { host: 'evil.test:' + gwPort },
})
record('C2', 'Host=evil.test 被 Host 门拒绝', evilHost.status === 403, `status=${evilHost.status}`)

const form = await rawRequest({
  method: 'POST', urlPath: '/api/pair',
  headers: { host: '127.0.0.1:' + gwPort, origin: evilOrigin, 'content-type': 'application/x-www-form-urlencoded' },
  body: 'code=000000&name=evil',
})
record('D2', '跨源 urlencoded 表单 POST 被拒', form.status === 403 || form.status === 415, `status=${form.status}`)

const csrfBody = JSON.stringify({ text: 'pwn' })
const csrf = await rawRequest({
  method: 'POST', urlPath: '/api/sessions/attack/prompt',
  headers: {
    host: '127.0.0.1:' + gwPort, origin: evilOrigin,
    'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(csrfBody)),
  },
  body: csrfBody,
})
record('E2', '跨源 text/plain JSON POST 被拒', csrf.status === 403, `status=${csrf.status}`)

const paired = gateway.state.devices().length
record('F', '攻击者未产生配对设备', paired === 0, `devices=${paired}`)

console.log(`\nchrome exit=${exitCode} dom=${dom.length}B  report=${report ? report.length : 0} rows`)
await gateway.stop()
attacker.close()
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
rmScratch(home)
const fails = results.filter((r) => r.verdict === 'FAIL')
console.log(`${results.length} 项：PASS ${results.filter((r) => r.verdict === 'PASS').length}，FAIL ${fails.length}，NOTE ${results.filter((r) => r.verdict === 'NOTE').length}`)
process.exit(fails.length ? 1 : 0)
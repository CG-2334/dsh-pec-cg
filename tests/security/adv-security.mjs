// Independent adversarial suite for the dsh-pec request-origin policy.
// Read-only: starts the real Gateway on a random port with a throwaway DSH_HOME
// and drives it with forged Host/Origin headers. Does not touch repo files.
//
// Verdict vocabulary:
//   [PASS]    defence held (actual == secure expectation)
//   [BYPASS]  a request that should be rejected was accepted   (security defect)
//   [MISFIRE] a request that should be accepted was rejected   (compat defect)
//   [LEAK]    response exposed data it should not
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const home = mkScratch('dsh-pec-adv-')
process.env.DSH_HOME = home

const sec = await import('../../work/lib/security.js')
const { Gateway } = await import('../../work/lib/gateway.js')

const noop = () => {}
const log = { info: noop, warn: noop, error: noop }
const ctx = { get: () => undefined, on: () => noop, effect: () => noop }

const gateway = new Gateway(ctx, {
  port: 0,
  host: '127.0.0.1',
  autoPair: false,
  discovery: false,
  allowFirstPair: true,
  allowedHosts: [],
  allowedOrigins: [],
  allowNullOrigin: false,
  log,
})
await gateway.start()
const port = gateway.port
console.log('gateway on 127.0.0.1:' + port + '  DSH_HOME=' + home + '\n')

let pass = 0
const bypass = []
const misfire = []
const notes = []

/** secure=true: rejection expected. secure=false: acceptance expected. */
function record(label, actual, expected, kind, detail) {
  if (actual === expected) {
    pass += 1
    console.log('[PASS]    ' + label + '  -> ' + actual)
  } else {
    const item = label + '  expected ' + expected + ' got ' + actual + (detail ? '  ' + detail : '')
    if (kind === 'secure') {
      bypass.push(item)
      console.log('[BYPASS]  ' + item)
    } else {
      misfire.push(item)
      console.log('[MISFIRE] ' + item)
    }
  }
}

const request = ({ method = 'GET', path: p = '/api/ping', headers = {}, body = null } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })

const H = (value) => ({ host: value })

// ───────────────────────────── pure functions ────────────────────────────────
console.log('── pure policy functions ──')
const hosts = sec.collectAllowedHosts([])

const hostCase = (label, value, expected, kind = 'secure') => {
  const got = sec.isHostAllowed(value, hosts)
  record(label, got, expected, kind)
}
const portStr = 7317
hostCase('Host 127.0.0.1:' + portStr, '127.0.0.1:' + portStr, true)
hostCase('Host [::1]:' + portStr, '[::1]:' + portStr, true)
hostCase('Host localhost:' + portStr, 'localhost:' + portStr, true)
hostCase('Host LOCALHOST:' + portStr + ' (case)', 'LOCALHOST:' + portStr, true)
hostCase('Host 127.0.0.1 (no port)', '127.0.0.1', true)
hostCase('Host evil.com', 'evil.com', false)
hostCase('Host evil.com:7317', 'evil.com:7317', false)
hostCase('Host 127.0.0.1.evil.com', '127.0.0.1.evil.com', false)
hostCase('Host localhost.evil.com', 'localhost.evil.com', false)
hostCase('Host 127.0.0.1.evil.com:7317', '127.0.0.1.evil.com:7317', false)
hostCase('Host evil.com@127.0.0.1:7317 (userinfo)', 'evil.com@127.0.0.1:7317', false)
hostCase('Host 127.0.0.1:7317:evil', '127.0.0.1:7317:evil', false)
hostCase('Host "" (empty)', '', false)
hostCase('Host [::1]:7317 forged port 9999', '[::1]:9999', true) // allowlist is name-only

// trailing dot / 0.0.0.0: rejected -> secure but compatibility-relevant
const trailing = sec.isHostAllowed('localhost.:' + portStr, hosts)
record('Host localhost.:' + portStr, trailing, false, 'secure')
if (!trailing) notes.push('localhost. (trailing dot) is rejected; browser address bars accept it -> user would see 403 bad-host')
const zero = sec.isHostAllowed('0.0.0.0:' + portStr, hosts)
record('Host 0.0.0.0:' + portStr, zero, false, 'secure')
if (!zero) notes.push('Host 0.0.0.0:' + portStr + ' rejected; some users type 0.0.0.0 for the LAN listener')
const machineName = sec.isHostAllowed(os.hostname().toLowerCase() + ':' + portStr, hosts)
record('Host <os.hostname()>:' + portStr, machineName, false, 'secure')
if (!machineName) notes.push('Host ' + os.hostname().toLowerCase() + ' rejected: os.hostname() and mDNS/.local names are not in the allowlist (only loopback + interface IPs)')

const origins = (label, origin, hostHeader, expected, kind = 'secure', options = {}) => {
  const got = sec.isOriginAllowed(origin, hostHeader, {
    allowedOrigins: new Set(['https://tunnel.example']),
    allowNullOrigin: false,
    ...options,
  })
  record(label, got, expected, kind)
}
origins('Origin absent (curl/Android shell)', '', '127.0.0.1:7317', true)
origins('Origin same-origin phone page', 'http://192.168.1.5:7317', '192.168.1.5:7317', true)
origins('Origin loopback any port (desktop window)', 'http://127.0.0.1:5610', '127.0.0.1:7317', true)
origins('Origin loopback https any port', 'https://127.0.0.1:8443', '127.0.0.1:7317', true)
origins('Origin [::1] any port', 'http://[::1]:5610', '127.0.0.1:7317', true)
origins('Origin https://evil.com', 'https://evil.com', '127.0.0.1:7317', false)
origins('Origin null (default)', 'null', '127.0.0.1:7317', false)
origins('Origin null (opt-in)', 'null', '127.0.0.1:7317', true, 'secure', { allowNullOrigin: true })
origins('Origin http://localhost.evil.com', 'http://localhost.evil.com', '127.0.0.1:7317', false)
origins('Origin http://127.0.0.1.evil.com', 'http://127.0.0.1.evil.com', '127.0.0.1:7317', false)
origins('Origin LOCALHOST case-insensitive', 'http://LOCALHOST:7317', 'localhost:7317', true)
origins('Origin malformed', 'not a url', '127.0.0.1:7317', false)
origins('Origin https same host (scheme-blind same-origin match)', 'https://127.0.0.1:7317', '127.0.0.1:7317', true)
notes.push('same-origin comparison ignores the scheme (host:port only); not exploitable on a plain-HTTP listener but sameOrigin()/isOriginAllowed() are scheme-blind')

record('isFormContentType urlencoded', sec.isFormContentType('application/x-www-form-urlencoded; charset=utf-8'), true, 'secure')
record('isFormContentType multipart', sec.isFormContentType('multipart/form-data; boundary=x'), true, 'secure')
record('isFormContentType JSON', sec.isFormContentType('application/json'), false, 'secure')
record('isFormContentType text/plain', sec.isFormContentType('text/plain'), false, 'secure')
record('isFormContentType missing', sec.isFormContentType(''), false, 'secure')
record('isProxyRequest cf-connecting-ip', sec.isProxyRequest({ 'cf-connecting-ip': '1.2.3.4' }), true, 'secure')
record('isProxyRequest x-forwarded-for', sec.isProxyRequest({ 'x-forwarded-for': '1.2.3.4' }), true, 'secure')
record('isProxyRequest x-real-ip', sec.isProxyRequest({ 'x-real-ip': '1.2.3.4' }), true, 'secure')

// ───────────────────────────── HTTP integration ─────────────────────────────
console.log('\n── HTTP integration ──')
const status = async (opts) => (await request(opts)).status

// Host matrix on a public endpoint.
record('Host 127.0.0.1:' + port + ' -> /api/ping 200', await status({ headers: H('127.0.0.1:' + port) }), 200, 'compat')
record('Host [::1]:' + port + ' -> 200', await status({ headers: H('[::1]:' + port) }), 200, 'compat')
record('Host localhost:' + port + ' -> 200', await status({ headers: H('localhost:' + port) }), 200, 'compat')
record('Host LOCALHOST:' + port + ' -> 200', await status({ headers: H('LOCALHOST:' + port) }), 200, 'compat')
record('Host evil.com:' + port + ' -> 403', await status({ headers: H('evil.com:' + port) }), 403, 'secure')
record('Host 127.0.0.1.evil.com:' + port + ' -> 403', await status({ headers: H('127.0.0.1.evil.com:' + port) }), 403, 'secure')
record('Host localhost.:' + port + ' -> 200', await status({ headers: H('localhost.:' + port) }), 200, 'compat')

// Origin matrix on an owner-only endpoint (loopback socket == owner).
const oc = (label, origin, expected, kind = 'secure') =>
  request({ path: '/api/server', headers: { host: '127.0.0.1:' + port, ...(origin === undefined ? {} : { origin }) } })
    .then((res) => record(label, res.status, expected, kind, 'acao=' + res.headers['access-control-allow-origin']))
const ocNoOrigin = () => request({ path: '/api/server', headers: { host: '127.0.0.1:' + port } })

await ocNoOrigin().then((res) => record('Origin absent -> owner 200', res.status, 200, 'compat', 'acao=' + res.headers['access-control-allow-origin']))
await oc('Origin http://127.0.0.1:' + port + ' (same) -> 200', 'http://127.0.0.1:' + port, 200, 'compat')
await oc('Origin http://127.0.0.1:5610 (desktop) -> 200', 'http://127.0.0.1:5610', 200, 'compat')
await oc('Origin https://evil.com -> 403', 'https://evil.com', 403, 'secure')
await oc('Origin null -> 403', 'null', 403, 'secure')
await oc('Origin http://LOCALHOST:' + port + ' -> 200', 'http://LOCALHOST:' + port, 200, 'compat')

const same = await request({ path: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port } })
record('CORS: same-origin reflected exactly', same.headers['access-control-allow-origin'], 'http://127.0.0.1:' + port, 'secure')
record('CORS: never wildcard (same)', same.headers['access-control-allow-origin'] === '*', false, 'secure')
record('CORS: Vary: origin present', /origin/i.test(String(same.headers.vary)), true, 'secure')
const noOrigin = await ocNoOrigin()
record('CORS: no ACAO when no Origin', noOrigin.headers['access-control-allow-origin'] === undefined, true, 'secure')

const pf = await request({ method: 'OPTIONS', path: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:5610' } })
record('preflight desktop origin -> 204', pf.status, 204, 'compat')
record('preflight desktop ACAO reflected', pf.headers['access-control-allow-origin'], 'http://127.0.0.1:5610', 'compat')
record('preflight PNA opt-in true', pf.headers['access-control-allow-private-network'], 'true', 'compat')
const pfEvil = await request({ method: 'OPTIONS', path: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'https://evil.com' } })
record('preflight evil origin -> 403', pfEvil.status, 403, 'secure')

// Form CSRF (classic cross-site form post: no preflight).
const formPost = (ct, body) => request({ method: 'POST', path: '/api/pair', headers: { host: '127.0.0.1:' + port, 'content-type': ct }, body })
record('form urlencoded POST /api/pair -> 415', (await formPost('application/x-www-form-urlencoded', 'code=000000')).status, 415, 'secure')
record('form multipart POST /api/pair -> 415', (await formPost('multipart/form-data; boundary=xx', '--xx\r\nContent-Disposition: form-data; name="code"\r\n\r\n000000\r\n--xx--\r\n')).status, 415, 'secure')
const formCross = await request({ method: 'POST', path: '/api/pair', headers: { host: '127.0.0.1:' + port, origin: 'https://evil.com', 'content-type': 'application/x-www-form-urlencoded' }, body: 'code=000000' })
record('cross-site form POST (Origin evil) -> 403', formCross.status, 403, 'secure')
record('cross-site form POST not 415-only (origin first)', formCross.status, 403, 'secure')

// Proxy-header handling.
// proxied + forged Host must still demand auth (no owner shortcut)
const cfForged = await request({ path: '/api/server', headers: { host: 'evil.com:' + port, 'cf-connecting-ip': '203.0.113.9' } })
record('cf-connecting-ip + forged Host -> /api/server 401', cfForged.status, 401, 'secure')
const xffForged = await request({ path: '/api/server', headers: { host: 'evil.com:' + port, 'x-forwarded-for': '203.0.113.9' } })
record('x-forwarded-for + forged Host -> /api/server 401', xffForged.status, 401, 'secure')
const xrealForged = await request({ path: '/api/server', headers: { host: 'evil.com:' + port, 'x-real-ip': '203.0.113.9' } })
record('x-real-ip + forged Host -> /api/server 403', xrealForged.status, 403, 'secure', 'body=' + xrealForged.body.slice(0, 160))

// DNS-rebinding end-to-end shape: page on evil.com, Host/Origin both evil.com,
// browser JS adds the X-Real-IP header (same-origin fetch, no preflight).
const rebinding = await request({
  path: '/api/server',
  headers: { host: 'evil.com:' + port, origin: 'http://evil.com:' + port, 'x-real-ip': '203.0.113.9' },
})
record('DNS-rebinding (Host+Origin evil.com) + X-Real-IP -> 403', rebinding.status, 403, 'secure', 'body=' + rebinding.body.slice(0, 160))
if (rebinding.status === 200) {
  let parsed = {}
  try { parsed = JSON.parse(rebinding.body) } catch {}
  record('  ...rebinding page can read /api/server as owner (loopback flag)', parsed.loopback, false, 'secure')
  record('  ...rebinding page got the live pairing code', parsed.pairing === null || parsed.pairing === undefined, true, 'secure')
}
const rebindingAcao = rebinding.headers['access-control-allow-origin']
if (rebinding.status === 200 && rebindingAcao === 'http://evil.com:' + port) {
  console.log('[LEAK]    rebinding response is CORS-readable by the evil origin (acao=' + rebindingAcao + ')')
}

// Owner mutation through the same hole.
const rebindingRotate = await request({
  method: 'POST',
  path: '/api/pairing/rotate',
  headers: { host: 'evil.com:' + port, origin: 'http://evil.com:' + port, 'x-real-ip': '203.0.113.9', 'content-type': 'application/json' },
  body: '{}',
})
record('DNS-rebinding + X-Real-IP owner mutation (POST /api/pairing/rotate) -> 403', rebindingRotate.status, 403, 'secure', 'body=' + rebindingRotate.body.slice(0, 160))

// First-pair free pass: must need no code on a direct loopback/LAN request,
// but must never trigger for a forged Host or a proxied request.
const resetDevices = () => { gateway.state.data.devices = [] }
const pairReq = (headers) => request({ method: 'POST', path: '/api/pair', headers: { 'content-type': 'application/json', ...headers }, body: '{}' })

resetDevices()
const freePair = await pairReq({ host: '127.0.0.1:' + port })
record('first pair, direct loopback, no code -> 200 (intended free pass)', freePair.status, 200, 'compat')
resetDevices()
const freePairForged = await pairReq({ host: 'evil.com:' + port })
record('first pair, forged Host, no code -> 403', freePairForged.status, 403, 'secure')
resetDevices()
const freePairCf = await pairReq({ host: 'evil.com:' + port, 'cf-connecting-ip': '203.0.113.9' })
record('first pair, forged Host + cf-connecting-ip -> 401 (no free pass)', freePairCf.status, 401, 'secure')
resetDevices()
const freePairXreal = await pairReq({ host: 'evil.com:' + port, 'x-real-ip': '203.0.113.9' })
record('first pair, forged Host + x-real-ip -> 401 (no free pass)', freePairXreal.status, 401, 'secure')
resetDevices()
const freePairXff = await pairReq({ host: 'evil.com:' + port, 'x-forwarded-for': '203.0.113.9' })
record('first pair, forged Host + x-forwarded-for -> 401 (no free pass)', freePairXff.status, 401, 'secure')
resetDevices()

// Pairing rate limit: same peer, six wrong codes -> 429.
const rateKey = '198.51.100.77'
let rateStatuses = []
for (let i = 0; i < 6; i += 1) {
  const res = await pairReq({ host: '127.0.0.1:' + port, 'x-forwarded-for': rateKey, }, )
  rateStatuses.push(res.status)
}
record('pairing rate limit: 429 within 6 failures from one peer', rateStatuses.includes(429), true, 'secure', 'statuses=' + rateStatuses.join(','))

// Rate-limit bypass: rotate the client-controlled X-Forwarded-For each attempt.
const beforeSize = gateway.pairAttempts.size
const rotatedStatuses = []
for (let i = 0; i < 12; i += 1) {
  const res = await pairReq({ host: '127.0.0.1:' + port, 'x-forwarded-for': '198.51.100.' + (100 + i) })
  rotatedStatuses.push(res.status)
}
record('pairing rate limit survives rotated X-Forwarded-For (429 appears)', rotatedStatuses.includes(429), true, 'secure', 'statuses=' + rotatedStatuses.join(','))
const grew = gateway.pairAttempts.size - beforeSize
record('pairing throttle map bounded under rotated XFF (<=5 new keys)', grew <= 5, true, 'secure', 'new keys=' + grew + ' total=' + gateway.pairAttempts.size)

// rotateCode defence on repeated failures from a single (non-spoofed) peer.
// Code comment promises "ten wrong codes from one peer invalidate the code";
// the 5/min limit means ten failures cannot be reached inside one window,
// so this checks whether that defence is actually reachable.
const rotateKey = '203.0.113.44'
const codeBefore = gateway.state.pairCode().value
let rotateStatuses = []
for (let i = 0; i < 10; i += 1) {
  const res = await pairReq({ host: '127.0.0.1:' + port, 'x-forwarded-for': rotateKey })
  rotateStatuses.push(res.status)
}
const codeAfter = gateway.state.pairCode().value
const entry = gateway.pairAttempts.get(rotateKey)
if (codeAfter === codeBefore) {
  notes.push('pair code did NOT rotate after 10 rapid failures (statuses=' + rotateStatuses.join(',') +
    ', failures=' + (entry ? entry.failures : 'entry-pruned') + '): the failures>=10 branch is unreachable because the 5/min limit answers 429 first')
} else {
  console.log('[PASS]    pair code rotated after repeated failures')
}

// ───────────────────────── functional regression ────────────────────────────
// The three legitimate entry points must keep working:
//   1. phone page served from the gateway itself (LAN Host + same Origin)
//   2. phone's Android shell / any non-browser client (no Origin) with a token
//   3. the DSH desktop settings page (loopback origin, no token, owner)
console.log('\n── functional regression ──')
const lanEntry = Object.values(os.networkInterfaces()).flat()
  .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)
const lanHost = (lanEntry ? lanEntry.address : '192.168.1.5') + ':' + port

const phonePing = await request({ path: '/api/ping', headers: { host: lanHost, origin: 'http://' + lanHost } })
record('phone: LAN Host + same Origin -> /api/ping 200', phonePing.status, 200, 'compat')

// The local test client always has a loopback socket (auto-owner); a remote
// phone is simulated through the tunnel/proxy path, where #owner must be false.
const remoteNoToken = await request({ path: '/api/server', headers: { host: lanHost, origin: 'http://' + lanHost, 'cf-connecting-ip': '203.0.113.9' } })
record('remote peer: LAN Host + same Origin, no token -> 401', remoteNoToken.status, 401, 'compat')

// Non-browser clients (Android shell's HttpURLConnection) send no Origin.
const shellNoOrigin = await request({ path: '/api/server', headers: { host: lanHost, 'cf-connecting-ip': '203.0.113.9' } })
record('shell: no Origin, no token -> 401', shellNoOrigin.status, 401, 'compat')

// Real device token issued through the legitimate first-pair path.
resetDevices()
const paired = gateway.state.pair('', 'adv-device', { allowFirstPair: true, userAgent: 'adv-suite' })
const withToken = await request({ path: '/api/server', headers: { host: lanHost, origin: 'http://' + lanHost, authorization: 'Bearer ' + paired.token, 'cf-connecting-ip': '203.0.113.9' } })
record('phone: LAN Host + same Origin + device token -> /api/server 200', withToken.status, 200, 'compat')
const tokenBadHost = await request({ path: '/api/server', headers: { host: 'evil.com:' + port, authorization: 'Bearer ' + paired.token } })
record('device token does not bypass the Host gate -> 403', tokenBadHost.status, 403, 'secure')

// Desktop window: loopback origin, owner, POST mutation.
const desktopPost = await request({
  method: 'POST',
  path: '/api/pairing/rotate',
  headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:1331', 'content-type': 'application/json' },
  body: '{}',
})
record('desktop: loopback origin + POST -> 200 owner mutation', desktopPost.status, 200, 'compat')
const desktopGet = await request({ path: '/api/server', headers: { host: 'localhost:' + port, origin: 'http://127.0.0.1:1331' } })
record('desktop: localhost Host + loopback origin -> 200', desktopGet.status, 200, 'compat')

console.log('\n── summary ──')
console.log('pass=' + pass + '  bypass=' + bypass.length + '  misfire=' + misfire.length)
if (bypass.length) {
  console.log('\nBYPASSES:')
  for (const item of bypass) console.log('  - ' + item)
}
if (misfire.length) {
  console.log('\nMISFIRES:')
  for (const item of misfire) console.log('  - ' + item)
}
if (notes.length) {
  console.log('\nNOTES:')
  for (const item of notes) console.log('  - ' + item)
}

await gateway.stop()
rmScratch(home)
process.exit(0)
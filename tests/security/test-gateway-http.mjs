// Integration: start the real Gateway class on a random port with a fake Host
// context and drive it with raw HTTP so Host/Origin can be forged.
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const home = mkScratch('dsh-pec-sec-')
process.env.DSH_HOME = home

const { Gateway } = await import('../../work/lib/gateway.js')

const noop = () => {}
const log = { info: noop, warn: noop, error: noop }
const ctx = {
  get: () => undefined,
  on: () => noop,
  effect: (fn) => {
    try { fn() } catch { /* ignore */ }
    return noop
  },
}

const gateway = new Gateway(ctx, {
  port: 0,
  host: '127.0.0.1',
  autoPair: false,
  discovery: false,
  allowFirstPair: false,
  allowedHosts: [],
  allowedOrigins: [],
  allowNullOrigin: false,
  log,
})
await gateway.start()
const port = gateway.port
console.log('gateway on', port)

const request = (options) => new Promise((resolve, reject) => {
  const { method = 'GET', path: urlPath = '/api/ping', headers = {}, body = null } = options
  const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
    let text = ''
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
  })
  req.on('error', reject)
  if (body) req.write(body)
  req.end()
})

let failed = 0
const check = async (label, fn) => {
  try {
    await fn()
    console.log('PASS  ' + label)
  } catch (error) {
    failed += 1
    console.log('FAIL  ' + label + ' -> ' + (error?.message || error))
  }
}
const expectStatus = (res, status) => {
  if (res.status !== status) throw new Error('status ' + res.status + ' != ' + status + ' body=' + res.body.slice(0, 120))
}
const expectHeader = (res, name, value) => {
  const got = res.headers[name.toLowerCase()]
  if (String(got) !== String(value)) throw new Error(name + '=' + got + ' != ' + value)
}
const expectNoWildcard = (res) => {
  if (res.headers['access-control-allow-origin'] === '*') throw new Error('CORS still wildcard')
}

await check('normal loopback Host -> public ping 200', async () => {
  const res = await request({ headers: { host: '127.0.0.1:' + port } })
  expectStatus(res, 200)
})
await check('localhost Host allowed', async () => {
  const res = await request({ headers: { host: 'localhost:' + port } })
  expectStatus(res, 200)
})
await check('LAN address Host allowed', async () => {
  const lan = Object.values(os.networkInterfaces()).flat().find((entry) => entry && entry.family === 'IPv4' && !entry.internal)
  if (!lan) return
  const res = await request({ headers: { host: lan.address + ':' + port } })
  expectStatus(res, 200)
})
await check('DNS-rebinding Host rejected', async () => {
  const res = await request({ headers: { host: 'evil.example:' + port } })
  expectStatus(res, 403)
  if (!res.body.includes('bad-host')) throw new Error('unexpected body ' + res.body)
})
await check('cross-site Origin rejected on GET', async () => {
  const res = await request({ headers: { host: '127.0.0.1:' + port, origin: 'https://evil.example' } })
  expectStatus(res, 403)
  if (!res.body.includes('bad-origin')) throw new Error('unexpected body ' + res.body)
  expectNoWildcard(res)
})
await check('cross-site Origin rejected on preflight', async () => {
  const res = await request({ method: 'OPTIONS', path: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'https://evil.example' } })
  expectStatus(res, 403)
})
await check('desktop loopback origin accepted and reflected', async () => {
  const res = await request({ headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:5610' } })
  expectStatus(res, 200)
  expectHeader(res, 'access-control-allow-origin', 'http://127.0.0.1:5610')
})
await check('preflight from allowed origin reflects it', async () => {
  const res = await request({ method: 'OPTIONS', path: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:5610' } })
  expectStatus(res, 204)
  expectHeader(res, 'access-control-allow-origin', 'http://127.0.0.1:5610')
})
await check('same-origin phone page accepted', async () => {
  const res = await request({ method: 'GET', path: '/api/server', headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port } })
  expectStatus(res, 200)
})
await check('form POST rejected with 415', async () => {
  const res = await request({
    method: 'POST',
    path: '/api/pair',
    headers: { host: '127.0.0.1:' + port, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'code=123456',
  })
  expectStatus(res, 415)
})
await check('JSON pairing without code is 401', async () => {
  const res = await request({
    method: 'POST',
    path: '/api/pair',
    headers: { host: '127.0.0.1:' + port, 'content-type': 'application/json' },
    body: '{"code":"000000"}',
  })
  expectStatus(res, 401)
})
await check('text/plain pairing is not rejected as a form', async () => {
  const res = await request({
    method: 'POST',
    path: '/api/pair',
    headers: { host: '127.0.0.1:' + port, 'content-type': 'text/plain' },
    body: '{"code":"000000"}',
  })
  if (res.status === 415) throw new Error('text/plain treated as a form')
})
await check('tunnel (proxied) request skips Host check but demands auth', async () => {
  const res = await request({ path: '/api/server', headers: { host: 'pec.example.com', 'cf-connecting-ip': '203.0.113.9' } })
  expectStatus(res, 401)
})
await check('pairing rate limit kicks in after repeated failures', async () => {
  let saw429 = false
  for (let i = 0; i < 7; i += 1) {
    const res = await request({
      method: 'POST',
      path: '/api/pair',
      headers: { host: '127.0.0.1:' + port, 'content-type': 'application/json' },
      body: '{"code":"000000"}',
    })
    if (res.status === 429) { saw429 = true; break }
  }
  if (!saw429) throw new Error('no 429 within 7 bad attempts')
})

await gateway.stop()
rmScratch(home)
console.log(failed === 0 ? 'ALL CHECKS PASSED' : failed + ' FAILED')
process.exit(failed === 0 ? 0 : 1)
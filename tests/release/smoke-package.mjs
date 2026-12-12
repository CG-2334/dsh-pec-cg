// 冒烟：发布包（已删除本机专有模块）能否独立启动并正确降级。
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const stage = 'dist/release/dsh-pec-cn'
const home = mkScratch('dsh-pec-release-')
process.env.DSH_HOME = home

const { Gateway } = await import('../../' + stage + '/lib/gateway.js')
const noop = () => {}
const ctx = { get: () => undefined, on: () => noop, effect: (fn) => { try { fn() } catch {} return noop } }
const log = { info: noop, warn: noop, error: noop }
const gateway = new Gateway(ctx, { port: 0, host: '127.0.0.1', autoPair: false, discovery: false, allowFirstPair: false, log })
await gateway.start()
const port = gateway.port

const request = ({ method = 'GET', path: urlPath = '/api/ping', headers = {}, body = null }) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
    let text = ''
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve({ status: res.statusCode, body: text, headers: res.headers }))
  })
  req.on('error', reject)
  if (body) req.write(body)
  req.end()
})

let failed = 0
const check = async (label, fn) => {
  try { await fn(); console.log('PASS  ' + label) } catch (error) { failed += 1; console.log('FAIL  ' + label + ' -> ' + error.message) }
}
const status = async (pathname, options = {}) => (await request({ path: pathname, ...options })).status

await check('GET /api/ping 200', async () => { if (await status('/api/ping') !== 200) throw new Error('not 200') })
await check('GET / 200 (phone page)', async () => { if (await status('/') !== 200) throw new Error('not 200') })
await check('GET /app.js 200', async () => { if (await status('/app.js') !== 200) throw new Error('not 200') })
await check('health optional reflects missing modules', async () => {
  const res = await request({ path: '/api/health' })
  const data = JSON.parse(res.body)
  const optional = data.optional || {}
  if (optional['quota.qwen'] !== false || optional['quota.wb'] !== false || optional['tts.ready'] !== false) {
    throw new Error(JSON.stringify(optional))
  }
})
for (const [label, route, options] of [
  ['quota/qwen 503', '/api/quota/qwen?refresh=1', {}],
  ['quota/wb 503', '/api/quota/wb', {}],
  ['tts/config 503', '/api/tts/config', {}],
  ['tts/speak 503', '/api/tts/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sessionId":"x","seq":1}' }],
  ['tts/audio 503', '/api/tts/audio/aaaaaaaaaaaaaaaa.mp3', {}],
]) {
  await check(label, async () => {
    const res = await request({ path: route, ...options })
    if (res.status !== 503) throw new Error('status ' + res.status + ' body=' + res.body.slice(0, 80))
    const data = JSON.parse(res.body)
    if (data.error !== 'feature-not-installed') throw new Error('error=' + data.error)
    if (res.body.includes('at file:') || res.body.includes('D:\\\\')) throw new Error('leaked stack/path')
  })
}
await gateway.stop()
rmScratch(home)
console.log(failed === 0 ? 'ALL CHECKS PASSED' : failed + ' FAILED')
process.exit(failed === 0 ? 0 : 1)
/**
 * P1-a：HTTP/API 攻击面 fuzz（授权测试：只打临时实例）。
 *
 *   node tests/attack/fuzz-http.mjs
 *
 * 覆盖：方法混淆、路径穿越、JSON 滥用（深嵌套/原型污染/超大/坏 JSON）、
 * 头部攻击（重复 Host、绝对 URI、CRLF 注入）、IDOR、SSE 越权、限速/大小、
 * 错误信息泄露。默认起临时 Gateway（假 ctx + 临时 DSH_HOME）。
 */
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const home = mkScratch('dsh-pec-fuzz-')
process.env.DSH_HOME = home
const { Gateway } = await import('../../work/lib/gateway.js')
const noop = () => {}
const ctx = { get: () => undefined, on: () => noop, effect: (fn) => { try { fn() } catch {} return noop } }
const gateway = new Gateway(ctx, {
  port: 0, host: '127.0.0.1', autoPair: false, discovery: false, allowFirstPair: false,
  log: { info: noop, warn: noop, error: noop },
})
await gateway.start()
const port = gateway.port
console.log(`fuzz target 127.0.0.1:${port}`)

const results = []
const record = (id, name, ok, detail) => {
  const verdict = ok === true ? 'PASS' : ok === 'NOTE' ? 'NOTE' : 'FAIL'
  results.push({ id, name, verdict })
  console.log(`${verdict}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}

const send = (options) => new Promise((resolve) => {
  const { method = 'GET', urlPath = '/api/ping', headers = {}, body = null, timeout = 8000 } = options
  let done = false
  const finish = (value) => { if (!done) { done = true; resolve(value) } }
  const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, timeout }, (res) => {
    let text = ''
    res.on('data', (c) => { text += c })
    res.on('end', () => finish({ status: res.statusCode, headers: res.headers, body: text }))
    res.on('error', (error) => finish({ status: 0, body: String(error.message) }))
  })
  req.on('timeout', () => { req.destroy(); finish({ status: 0, body: 'timeout' }) })
  req.on('error', (error) => finish({ status: 0, body: String(error.message) }))
  if (body) req.write(body)
  req.end()
})

/** Raw socket: needed for header-level attacks Node's client refuses to send. */
const raw = (payload) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(payload))
  let data = ''
  socket.setTimeout(6000, () => { socket.destroy(); resolve(data) })
  socket.on('data', (c) => { data += c })
  socket.on('end', () => resolve(data))
  socket.on('close', () => resolve(data))
  socket.on('error', () => resolve(data))
})

const host = '127.0.0.1:' + port
const json = (urlPath, body, extra = {}, method = 'POST') =>
  send({ method, urlPath, headers: { host, 'content-type': 'application/json', ...extra }, body })
const statusOf = (rawText) => {
  const match = rawText.match(/^HTTP\/1\.1 (\d{3})/)
  return match ? Number(match[1]) : 0
}

// 1. 方法混淆：**所有**只读路由都必须拒绝 TRACE / PUT / DELETE / PATCH / 自定义方法
const readOnlyRoutes = [
  '/api/server', '/api/ping', '/api/health', '/api/bootstrap',
  '/api/desktop-url', '/api/pairing/qr', '/api/debug/services', '/api/debug/state',
]
for (const method of ['TRACE', 'PUT', 'DELETE', 'PATCH', 'FOO']) {
  for (const [index, route] of readOnlyRoutes.entries()) {
    const res = await send({ method, urlPath: route, headers: { host } })
    // 405 = 方法门禁；404 = 开发专用路由默认关闭；400 = Node 拒收非法方法
    record(`M-${method}-${index}`, `方法 ${method} 打只读路由 ${route}`, [400, 404, 405].includes(res.status), `status=${res.status}`)
  }
}

// 2. 路径穿越 / 编码绕过（静态与 API）
const traversals = [
  '/../../package.json', '/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json',
  '/web/..%2f..%2f..%2fpackage.json', '/api/attachments/..%2f..%2fstate.json',
  '/api/files/read?path=../../../../etc/passwd', '/api/files/read?path=C:\\\\Windows\\\\win.ini',
]
for (const urlPath of traversals) {
  const res = await send({ urlPath, headers: { host } })
  const leaked = res.status === 200 && /"(name|version|devices)"|root:/.test(res.body)
  record('T-' + traversals.indexOf(urlPath), '路径穿越 ' + urlPath.slice(0, 42), !leaked, `status=${res.status}`)
}

// 3. JSON 滥用：坏 JSON / 深嵌套 / 原型污染 / 超大 body（打真实 POST 路由）
const badJson = await json('/api/pair', '{"code":')
record('J1', '坏 JSON', [400, 401, 415, 429].includes(badJson.status), `status=${badJson.status}`)

const deep = '{"a":' + '['.repeat(2000) + '0' + ']'.repeat(2000) + '}'
const deepRes = await json('/api/sessions', deep)
record('J2', '2000 层 JSON 嵌套', deepRes.status >= 400 && deepRes.status < 600, `status=${deepRes.status}`)

const proto = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"code":"000000"}'
const protoRes = await json('/api/pair', proto)
// 401/429 都算正常：载荷不得让服务端 5xx 或建立会话。
record('J3', '原型污染载荷', [400, 401, 429].includes(protoRes.status), `status=${protoRes.status}`)

const big = JSON.stringify({ text: 'A'.repeat(2_100_000) })
const bigRes = await json('/api/sessions', big)
record('J4', '2.1MB 的 JSON body', bigRes.status === 413, `status=${bigRes.status}`)

// J6：2MB 上限必须按字节算 —— 700k 个 3 字节 UTF-8 字符约 2.1MB，不能被放过。
const multibyte = JSON.stringify({ text: '你'.repeat(700_000) })
const mbRes = await json('/api/sessions', multibyte)
record('J6', '2.1MB 字节的多字节 body', mbRes.status === 413, `chars=${multibyte.length} bytes=${Buffer.byteLength(multibyte)} status=${mbRes.status}`)

// R1：/api/recovery 自己 catch 了 readJson，不能把超限吞成 400。
const recRes = await json('/api/recovery', big)
record('R1', '/api/recovery 超限回 413', recRes.status === 413, `status=${recRes.status}`)

// 超大 body 之后服务端仍应可用。
const afterBig = await send({ urlPath: '/api/ping', headers: { host } })
record('J5', '超大 body 之后服务端仍可用', afterBig.status === 200, `status=${afterBig.status}`)

// 4. 头部攻击：重复 Host / 绝对 URI / CRLF 注入 / 超长头
// 4a. 重复 Host，合法值在前：Node 取第一个，允许（记录行为）。
const dupHostFirst = await raw(
  `GET /api/server HTTP/1.1\r\nHost: ${host}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
)
record('H1', '重复 Host（合法在前）', [200, 400].includes(statusOf(dupHostFirst)), `status=${statusOf(dupHostFirst)}`)

// 4b. 重复 Host，攻击值在前：必须被 Host 门挡下。
const dupHostEvil = await raw(
  `GET /api/server HTTP/1.1\r\nHost: evil.example\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
)
record('H2', '重复 Host（evil 在前）', statusOf(dupHostEvil) === 403, `status=${statusOf(dupHostEvil)}`)

// 4c. 绝对 URI 形式：Host 为外部域名，必须 403。
const absUri = await raw(
  `GET http://evil.example/api/server HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
)
record('H3', '绝对 URI 形式请求', statusOf(absUri) === 403, `status=${statusOf(absUri)}`)

// 4d. 重复 Origin：攻击值在前时必须 403（头部歧义，不允许“后者覆盖前者”）
const dupOriginEvil = await raw(
  `GET /api/server HTTP/1.1\r\nHost: ${host}\r\nOrigin: https://evil.example\r\nOrigin: http://127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
)
record('H4', '重复 Origin（evil 在前）', statusOf(dupOriginEvil) === 403, `status=${statusOf(dupOriginEvil)}`)

// 4e. 裸 LF 行结束符（代理走私面）：llhttp 应拒收，不能当正常请求处理。
const bareLf = await raw(`GET /api/server HTTP/1.1\nHost: ${host}\nConnection: close\n\n`)
record('H5', '裸 LF 行结束符', statusOf(bareLf) === 400 || statusOf(bareLf) === 0, `status=${statusOf(bareLf)}`)

// 4f. Content-Length + Transfer-Encoding 冲突：必须 400。
const clTe = await raw(
  `POST /api/pair HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`,
)
record('H6', 'CL+TE 冲突', statusOf(clTe) === 400, `status=${statusOf(clTe)}`)

// 4g. 16KB 单头：Node 默认 16KB 上限应回 431。
const longHeader = await raw(
  `GET /api/server HTTP/1.1\r\nHost: ${host}\r\nX-Pad: ${'A'.repeat(16 * 1024)}\r\nConnection: close\r\n\r\n`,
)
record('H7', '16KB 单头', [400, 431].includes(statusOf(longHeader)) || statusOf(longHeader) === 0, `status=${statusOf(longHeader)}`)

// 5. IDOR：session / attachment id 遍历（owner=loopback，假 ctx 挡成 503/500 但不应泄露）
for (const id of ['session-00000000-0000-0000-0000-000000000000', '..', 'session-../../state', 'sha256:' + '0'.repeat(64)]) {
  const res = await send({ urlPath: '/api/sessions/' + encodeURIComponent(id), headers: { host } })
  const leaked = res.status === 200 && /records|devices/.test(res.body)
  record('I-' + id.slice(0, 8), 'IDOR ' + id.slice(0, 20), !leaked, `status=${res.status}`)
}

// 6. SSE 越权：没有 token 的跨源订阅
const sse = await send({ urlPath: '/api/sessions/x/stream', headers: { host: 'evil.example:' + port, origin: 'http://evil.example:' + port } })
record('S1', '跨源订阅 SSE', sse.status === 403, `status=${sse.status}`)

// 7. 错误信息泄露：请求不存在的路由 / 坏参数
const notFound = await send({ urlPath: '/api/does-not-exist', headers: { host } })
record('E1', '404 不回栈/路径', !/at file:|D:\\\\/.test(notFound.body), notFound.body.slice(0, 60))

// 8. 未知 API 前缀穿越到静态：/api/../ 归一化后只能落到公开静态或 404，不能读任意文件
const weird = await send({ urlPath: '/api/../package.json', headers: { host } })
record('E2', '/api/../ 归一化', weird.status === 404 || weird.status === 403, `status=${weird.status}`)

// 9. GET 不得触发状态变更（CSRF 面）：cancel/archive 只收 POST
for (const action of ['cancel', 'archive']) {
  const res = await send({ urlPath: `/api/sessions/session-x/${action}`, headers: { host } })
  record('C-' + action, `GET /${action} 被拒`, res.status === 405, `status=${res.status}`)
}

await gateway.stop()
rmScratch(home)
const fails = results.filter((r) => r.verdict === 'FAIL')
const notes = results.filter((r) => r.verdict === 'NOTE')
console.log(`\n${results.length} 项：PASS ${results.length - fails.length - notes.length}，FAIL ${fails.length}，NOTE ${notes.length}`)
if (fails.length) console.log('FAIL:', fails.map((f) => f.id + ' ' + f.name).join('; '))
process.exit(fails.length ? 1 : 0)

/**
 * 手机端授权提示（approvals）回归测试。
 *
 * 复现的问题：
 *   1. 手机在后台 / 在会话列表页时，ApprovalHub 的广播没人收；切回前台后页面
 *      只刷新 goal，不刷新 approvals，也不重连 SSE —— 待批准的请求永远不显示。
 *   2. 服务端 SSE 流建立/重连时不回放当前 approvals/questions，后台期间发起的
 *      审批在重连后也看不到。
 *
 * 覆盖：
 *   A. Gateway SSE 连接即下发 approvals/questions 快照；审批产生时广播；
 *      新连接（重连）也能回放仍在等待的审批；回答后恢复为空。
 *   B. 无头 Chrome：
 *      - 会话列表页收到 resume → 显示审批条（不需要打开会话）
 *      - 聊天页：SSE 活着时实时出条；模拟后台断流期间产生审批，回前台后
 *        审批条仍然出现（HTTP 补拉 + SSE 回放）。
 *
 *   node tests/web/approval-resume.test.mjs
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const CHROME = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((file) => fs.existsSync(file))
const DEBUG_PORT = Number(process.env.CCDSH_CDP_PORT || 19224)

if (!CHROME) {
  console.log('SKIP: 未找到 Chrome/Edge')
  process.exit(2)
}

const results = []
const record = (id, name, ok, detail) => {
  results.push({ id, name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${id}] ${name}${detail ? '  — ' + detail : ''}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- 假 ctx：捕获 approval/request 处理器 + 一个保持打开的 follow 流 ---------
const handlers = new Map()
const ctx = {
  get: (name) => {
    if (name === 'sessionController') {
      return {
        // #stream awaits this generator until the client goes away.
        follow: (_params, signal) => (async function* () {
          await new Promise((resolve) => {
            if (signal?.aborted) return resolve()
            signal?.addEventListener('abort', resolve, { once: true })
          })
        })(),
      }
    }
    return undefined
  },
  on: (event, fn) => {
    handlers.set(event, fn)
    return () => handlers.delete(event)
  },
  effect: (fn) => { try { fn() } catch { /* ignore */ } return () => {} },
}
const noop = () => {}

const home = mkScratch('alerts-home-')
process.env.DSH_HOME = home
const { Gateway } = await import('../../work/lib/gateway.js')
const gateway = new Gateway(ctx, {
  port: 0, host: '127.0.0.1', autoPair: false, discovery: false, allowFirstPair: false,
  log: { info: noop, warn: noop, error: noop },
})
await gateway.start()
const port = gateway.port
const host = `127.0.0.1:${port}`

/** Open an SSE stream and collect parsed events. */
function openSse() {
  const events = []
  const req = http.get({ host: '127.0.0.1', port, path: '/api/sessions/session-x/stream', headers: { host } }, (res) => {
    let buffer = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => {
      buffer += chunk
      let cut
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const eventLine = /^event: (.+)$/m.exec(block)
        const dataLine = /^data: (.+)$/m.exec(block)
        if (eventLine && dataLine) {
          try { events.push({ event: eventLine[1], data: JSON.parse(dataLine[1]) }) } catch { /* skip */ }
        }
      }
    })
  })
  req.on('error', () => {})
  return { events, close: () => { try { req.destroy() } catch {} } }
}

const waitFor = async (predicate, timeout = 5000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (predicate()) return true
    await sleep(50)
  }
  return false
}

const triggerApproval = (toolName = 'shell_command') => {
  const handler = handlers.get('approval/request')
  if (!handler) throw new Error('no approval/request handler captured')
  return handler(
    { toolName, agent: { id: 'session-x' }, reason: 'run this', displayReason: `运行 ${toolName}` },
    () => Promise.resolve('unavailable'),
  )
}

// ===========================================================================
// Part A: gateway SSE snapshot / broadcast / replay
// ===========================================================================
gateway.approvals.arm(10, true)

const stream1 = openSse()
await waitFor(() => stream1.events.some((e) => e.event === 'questions'))
record(
  'G1',
  'SSE 建立时立即下发 approvals/questions 快照',
  stream1.events.some((e) => e.event === 'approvals' && Array.isArray(e.data.pending) && e.data.pending.length === 0) &&
    stream1.events.some((e) => e.event === 'questions' && Array.isArray(e.data.pending)),
  stream1.events.map((e) => e.event).join(','),
)

const pendingAnswer = triggerApproval('shell_command')
await waitFor(() => stream1.events.some((e) => e.event === 'approvals' && e.data.pending.length === 1))
const liveApproval = stream1.events.filter((e) => e.event === 'approvals').pop()
record(
  'G2',
  '审批产生时在线流实时收到 broadcast',
  liveApproval?.data?.pending?.length === 1 && liveApproval.data.pending[0].tool === 'shell_command',
  liveApproval ? `pending=${liveApproval.data.pending.length} tool=${liveApproval.data.pending[0]?.tool}` : 'no event',
)

// 模拟手机重连：旧流关闭后新开一条，应回放仍在等待的审批
stream1.close()
await sleep(150)
const stream2 = openSse()
await waitFor(() => stream2.events.some((e) => e.event === 'approvals' && e.data.pending.length === 1))
const replay = stream2.events.find((e) => e.event === 'approvals')
record(
  'G3',
  '重连的新流能回放待批准请求（后台漏推也能补上）',
  replay?.data?.pending?.length === 1,
  replay ? `pending=${replay.data.pending.length}` : 'no replay',
)

const pendingId = replay?.data?.pending?.[0]?.id
const answerRes = await new Promise((resolve) => {
  const body = JSON.stringify({ decision: 'allow' })
  const req = http.request({
    host: '127.0.0.1', port, method: 'POST', path: `/api/approvals/${encodeURIComponent(pendingId || 'x')}`,
    headers: { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  }, (res) => { res.resume(); resolve(res.statusCode) })
  req.on('error', () => resolve(0))
  req.end(body)
})
const outcome = await pendingAnswer
await waitFor(() => stream2.events.some((e) => e.event === 'approvals' && e.data.pending.length === 0))
record(
  'G4',
  '在手机端允许后审批被回答且流恢复为空',
  answerRes === 200 && outcome === 'allowed-once' &&
    stream2.events.some((e) => e.event === 'approvals' && e.data.pending.length === 0),
  `http=${answerRes} outcome=${outcome}`,
)
stream2.close()

// ===========================================================================
// Part B: phone UI (headless Chrome + CDP)
// ===========================================================================
const profile = mkScratch('alerts-chrome-')
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server',
  `--user-data-dir=${profile}`, `--remote-debugging-port=${DEBUG_PORT}`,
  `http://127.0.0.1:${port}/?test=1`,
], { stdio: ['ignore', 'pipe', 'pipe'] })
chrome.stderr.on('data', () => {})
const getJson = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => {
    let body = ''
    res.on('data', (c) => { body += c })
    res.on('end', () => { try { resolve(JSON.parse(body)) } catch (e) { reject(e) } })
  }).on('error', reject)
})

let target = null
for (let i = 0; i < 80 && !target; i += 1) {
  await sleep(250)
  try {
    const list = await getJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
    target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || null
  } catch { /* booting */ }
}
if (!target) {
  console.log('SKIP: Chrome 没起来')
  await gateway.stop(); rmScratch(home)
  process.exit(2)
}

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
let nextId = 1
const pending = new Map()
ws.onmessage = (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) }
}
const call = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  ws.send(JSON.stringify({ id, method, params }))
})
const evaluate = async (expression) => {
  for (let i = 0; i < 20; i += 1) {
    const reply = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.error?.message?.includes('context was destroyed')) { await sleep(400); continue }
    if (reply.result?.exceptionDetails) return { error: reply.result.exceptionDetails.text || 'exception' }
    return reply.result?.result?.value
  }
  return undefined
}

await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  for (let i = 0; i < 40 && !window.__ccdshTest; i += 1) await wait(200)
  const t = window.__ccdshTest
  t.state.token = 'test-token'
  t.state.loading = false
  t.state.server = { name: '测试电脑' }
  t.state.health = { ok: true, tunnel: { active: false } }
  t.state.sessions = [{ id: 'session-x', title: '审批测试', cwd: 'D:\\\\demo', updatedAt: Date.now() }]
  t.state.workspaces = []
  t.state.view = 'sessions'
  t.state.current = null
  t.state.approvals = { pending: [], armedUntil: 0 }
  t.state.questions = { pending: [] }
  t.render()
  await wait(300)
  return 'ok'
})()`)

// B1：会话列表页：审批产生时页面没有 stream，调用 resume 后应显示审批条
const pendingList = triggerApproval('list_approval_tool')
await sleep(400)
const beforeResume = await evaluate(`({ strips: document.querySelectorAll('.approval-strip').length, view: window.__ccdshTest.state.view })`)
const afterResumeList = await evaluate(`(async () => {
  await window.__ccdshTest.resumeFromBackground()
  await new Promise((r) => setTimeout(r, 500))
  const strip = document.querySelector('.approval-strip')
  return {
    strips: document.querySelectorAll('.approval-strip').length,
    text: strip?.textContent || '',
    pending: (window.__ccdshTest.state.approvals.pending || []).length,
    view: window.__ccdshTest.state.view,
  }
})()`)
record(
  'U1',
  '会话列表页：审批不显示 → 回前台 resume 后出现审批条',
  beforeResume?.strips === 0 && afterResumeList?.strips === 1 && afterResumeList.text.includes('list_approval_tool'),
  `before=${beforeResume?.strips} after=${afterResumeList?.strips} view=${afterResumeList?.view} pending=${afterResumeList?.pending} text=${JSON.stringify((afterResumeList?.text || '').slice(0, 60))}`,
)

// 回答它，清空状态
const listId = await evaluate(`window.__ccdshTest.state.approvals.pending[0]?.id || ''`)
await new Promise((resolve) => {
  const body = JSON.stringify({ decision: 'deny' })
  const req = http.request({
    host: '127.0.0.1', port, method: 'POST', path: `/api/approvals/${encodeURIComponent(listId)}`,
    headers: { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  }, (res) => { res.resume(); resolve(res.statusCode) })
  req.on('error', () => resolve(0))
  req.end(body)
})
await pendingList
await sleep(200)

// B2：聊天页实时出条 + 后台断流期间产生的审批在回前台后仍出现
const chatReady = await evaluate(`(async () => {
  const t = window.__ccdshTest
  await new Promise((r) => setTimeout(r, 900)) // 让 resume 的 800ms 去抖过期
  t.state.view = 'chat'
  t.state.current = { id: 'session-x', title: '审批测试', running: true, events: [] }
  t.state.events = []
  t.state.snapshotAt = Date.now()
  t.state.approvals = { pending: [], armedUntil: 0 }
  t.render()
  t.resumeFromBackground() // 建立 SSE 流（也顺带补拉 alerts）
  await new Promise((r) => setTimeout(r, 700))
  return { strips: document.querySelectorAll('.approval-strip').length, stream: Boolean(t.state.stream) }
})()`)

const liveReq = triggerApproval('live_tool')
await sleep(900)
const liveState = await evaluate(`(async () => {
  const strips = document.querySelectorAll('.approval-item')
  return { count: strips.length, text: document.querySelector('.approval-strip')?.textContent || '' }
})()`)
record(
  'U2',
  '聊天页：SSE 在线时审批实时显示',
  chatReady?.stream === true && liveState?.count === 1 && liveState.text.includes('live_tool'),
  `stream=${chatReady?.stream} items=${liveState?.count}`,
)

const liveId = await evaluate(`window.__ccdshTest.state.approvals.pending[0]?.id || ''`)
await new Promise((resolve) => {
  const body = JSON.stringify({ decision: 'allow' })
  const req = http.request({
    host: '127.0.0.1', port, method: 'POST', path: `/api/approvals/${encodeURIComponent(liveId)}`,
    headers: { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  }, (res) => { res.resume(); resolve(res.statusCode) })
  req.on('error', () => resolve(0))
  req.end(body)
})
await liveReq
await sleep(400)
const cleared = await evaluate(`({ items: document.querySelectorAll('.approval-item').length, strips: document.querySelectorAll('.approval-strip').length })`)

// 模拟 Android 把 WebView 挂起：先断掉 SSE，再产生一条审批（广播没人收）
await evaluate(`(async () => {
  window.__ccdshTest.closeStream()
  await new Promise((r) => setTimeout(r, 200))
  return 'closed'
})()`)
const hiddenReq = triggerApproval('background_tool')
await sleep(500)
const duringGap = await evaluate(`({ items: document.querySelectorAll('.approval-item').length })`)
const afterResumeChat = await evaluate(`(async () => {
  await window.__ccdshTest.resumeFromBackground()
  await new Promise((r) => setTimeout(r, 700))
  return {
    items: document.querySelectorAll('.approval-item').length,
    text: document.querySelector('.approval-strip')?.textContent || '',
    stream: Boolean(window.__ccdshTest.state.stream),
  }
})()`)
record(
  'U3',
  '聊天页：清空后无残留',
  cleared?.items === 0 && cleared?.strips === 0,
  `items=${cleared?.items} strips=${cleared?.strips}`,
)
record(
  'U4',
  '聊天页：后台断流期间的审批在回前台后显示（HTTP 补拉 + SSE 回放）',
  duringGap?.items === 0 && afterResumeChat?.items === 1 && afterResumeChat.text.includes('background_tool'),
  `gap=${duringGap?.items} after=${afterResumeChat?.items} stream=${afterResumeChat?.stream}`,
)

// 收尾：回答掉，别让 gateway.stop 等挂起的 Promise
try {
  const pendingId = await evaluate(`window.__ccdshTest.state.approvals.pending[0]?.id || ''`)
  if (pendingId) {
    await new Promise((resolve) => {
      const body = JSON.stringify({ decision: 'deny' })
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: `/api/approvals/${encodeURIComponent(pendingId)}`,
        headers: { host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, (res) => { res.resume(); resolve(res.statusCode) })
      req.on('error', () => resolve(0))
      req.end(body)
    })
  }
  await hiddenReq
} catch { /* ignore */ }

try { ws.close() } catch {}
try { chrome.kill() } catch {}
await gateway.stop()
rmScratch(profile)
rmScratch(home)

const fails = results.filter((row) => !row.ok).length
console.log(`\n${results.length} 项：PASS ${results.length - fails}，FAIL ${fails}`)
process.exit(fails ? 1 : 0)

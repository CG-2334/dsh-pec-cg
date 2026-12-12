/**
 * 手机端输入框回归测试：流帧重渲染不得打断输入。
 *
 *   node tests/web/composer-input.test.mjs
 *
 * 复现用户报的 bug：正在打字（尤其中文输入法组词中）时，新任务/工具调用推来
 * 一个流帧触发 render()，旧实现会把整个页面（含 textarea）重建 —— 键盘收起、
 * 输入法组词被取消。现在 render() 原地更新，composer 节点不离开文档。
 *
 * 自给自足：起一个临时 Gateway（仓库里的 web 资源），无头 Chrome 打开页面后
 * 用 ?test=1 暴露的钩子把一个测试会话塞进状态，再模拟两次流帧重渲染。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const DEBUG_PORT = Number(process.env.CCDSH_CDP_PORT || 19222)
const CHROME = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((file) => fs.existsSync(file))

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
const getJson = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => {
    let body = ''
    res.on('data', (c) => { body += c })
    res.on('end', () => {
      try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
    })
  }).on('error', reject)
})

// ---- 临时 Gateway（仓库代码 + 假 ctx，只用来发静态页） ---------------------
const home = mkScratch('dsh-pec-ui-home-')
process.env.DSH_HOME = home
const noop = () => {}
const ctx = { get: () => undefined, on: () => noop, effect: (fn) => { try { fn() } catch {} ; return noop } }
const { Gateway } = await import('../../work/lib/gateway.js')
const gateway = new Gateway(ctx, {
  port: 0, host: '127.0.0.1', autoPair: false, discovery: false, allowFirstPair: false,
  log: { info: noop, warn: noop, error: noop },
})
await gateway.start()
const base = `http://127.0.0.1:${gateway.port}`

const profile = mkScratch('dsh-pec-ui-')
const child = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--disable-dev-shm-usage',
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${DEBUG_PORT}`,
  `${base}/?test=1`,
], { stdio: ['ignore', 'pipe', 'pipe'] })
child.stderr.on('data', () => {})

let target = null
for (let attempt = 0; attempt < 80 && !target; attempt += 1) {
  await sleep(250)
  try {
    const list = await getJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`)
    target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) || null
  } catch { /* chrome still booting */ }
}
if (!target) {
  console.log('SKIP: 无头 Chrome 没起来（端口占用？）')
  try { child.kill() } catch {}
  process.exit(2)
}

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
let nextId = 1
const pending = new Map()
ws.onmessage = (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message)
    pending.delete(message.id)
  }
}
const call = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  ws.send(JSON.stringify({ id, method, params }))
})
const evaluate = async (expression) => {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const reply = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    // The target may still be navigating while Chrome boots; retry a torn context.
    if (reply.error?.message?.includes('context was destroyed')) {
      await sleep(400)
      continue
    }
    if (reply.result?.exceptionDetails) return { error: reply.result.exceptionDetails.text || 'exception' }
    return reply.result?.result?.value
  }
  return undefined
}

const report = await evaluate(`(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  for (let i = 0; i < 40 && !window.__ccdshTest; i += 1) await wait(200)
  const test = window.__ccdshTest
  if (!test) return { error: 'test hook missing (opened without ?test=1?)' }

  // 无 token 时 boot() 会停在配对页；直接把一个测试会话放进状态并渲染。
  test.state.token = 'ui-test-token'
  test.state.loading = false
  test.state.current = { id: 'session-ui-test', title: '输入回归测试', running: false, events: [] }
  test.state.events = []
  test.state.snapshotAt = Date.now()
  test.state.view = 'chat'
  test.state.stats = null
  test.render()

  const field = document.querySelector('.composer-card textarea')
  if (!field) return { error: 'composer never appeared', view: test.state.view }

  field.focus()
  field.value = '你好，测试输入'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.setSelectionRange(2, 2)
  let compositionEnded = false
  field.addEventListener('compositionend', () => { compositionEnded = true })
  field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))

  // 一次流帧 = 一次 render(); 连续两次模拟工具调用突发
  test.render()
  test.render()

  // 统计条回归：数据从无到有必须出现；数据清空时不能留下字面 "null"
  test.state.stats = {
    sessionStats: { turns: 3, steps: 5, decodeMs: 0, decodeTokens: 0 },
    tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 },
    contextPressure: null,
  }
  test.render()
  const barAppeared = Boolean(document.querySelector('.composer-wrap #stats-bar'))
  test.state.stats = null
  test.render()
  const wrap = document.querySelector('.composer-wrap')
  const literalNull = Boolean(wrap && /(^|\s)null(\s|$)/.test(wrap.textContent || ''))

  const after = document.querySelector('.composer-card textarea')
  return {
    sameNode: after === field,
    connected: field.isConnected,
    focused: document.activeElement === field,
    value: field.value,
    caret: field.selectionStart,
    compositionEnded,
    attachedToApp: Boolean(field.closest('#app')),
    expected: '你好，测试输入',
    barAppeared,
    literalNull,
  }
})()`)

console.log(`target ${base}  chrome pid=${child.pid}`)
if (report?.error) {
  record('E0', '测试页面可用', false, report.error)
} else {
  record('E1', '重渲染后仍是同一个 textarea 节点', report.sameNode === true, `sameNode=${report.sameNode}`)
  record('E2', 'textarea 仍在文档中', report.connected === true && report.attachedToApp === true, `connected=${report.connected}`)
  record('E3', '重渲染后焦点仍在输入框（键盘不收起）', report.focused === true, `focused=${report.focused}`)
  record('E4', '输入内容保留', report.value === report.expected, `value=${JSON.stringify(report.value)}`)
  record('E5', '光标位置保留（不再跳到末尾）', report.caret === 2, `caret=${report.caret}`)
  record('E6', '输入法组词未被取消', report.compositionEnded === false, `compositionEnded=${report.compositionEnded}`)
  record('E7', '统计条从无到有会出现（原地更新）', report.barAppeared === true, `barAppeared=${report.barAppeared}`)
  record('E8', '统计清空后不留字面 "null"', report.literalNull === false, `literalNull=${report.literalNull}`)
}

try { ws.close() } catch {}
try { child.kill() } catch {}
await gateway.stop()
for (const dir of [profile, home]) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* chrome still holds it */ }
}
const fails = results.filter((row) => !row.ok).length
console.log(`\n${results.length} 项：PASS ${results.length - fails}，FAIL ${fails}`)
process.exit(fails ? 1 : 0)
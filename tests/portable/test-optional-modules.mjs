// Portability test: the gateway must run from a copy of `work/` that has the
// desktop-only modules DELETED — that is exactly what the release build ships.
//
// The four local-only modules (qwen quota via the `bl` CLI, WorkBuddy quota via
// the desktop bundle, read-aloud via a local Python edge-tts venv) are pruned
// from the release. A static `import` of any of them would make the whole
// gateway fail to load there, so gateway.js imports them on demand and answers
// `503 {ok:false,error:'feature-not-installed'}` when they are absent.
//
// What this asserts, on a real Gateway listening on a random loopback port:
//   1. the process starts and stops cleanly with the modules gone;
//   2. /api/quota/qwen, /api/quota/wb and every /api/tts/* route answer
//      503 (never 500, never a stack trace);
//   3. /api/health reports optional['quota.qwen'|'quota.wb'|'tts.ready'] = false
//      while the public routes still answer 200;
//   4. a PARTIALLY trimmed build (only the qwen side deleted) still works and
//      reports exactly the missing feature as false — the degradation is per
//      module, not all-or-nothing.
//
// Run with the runtime Node (see tests/portable/README.md):
//   node tests/portable/test-optional-modules.mjs
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkScratch, rmScratch } from '../helpers/scratch.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const workDir = path.join(repoRoot, 'work')

/** Modules the release build deletes. `credits.js` is qwen-credits' parser. */
const LOCAL_MODULES = ['lib/qwen-credits.js', 'lib/credits.js', 'lib/wb-credits.js', 'lib/tts.js']

const noop = () => {}
const makeLog = () => {
  const lines = []
  return {
    lines,
    info: (...args) => lines.push(['info', args.join(' ')]),
    warn: (...args) => lines.push(['warn', args.join(' ')]),
    error: (...args) => lines.push(['error', args.join(' ')]),
  }
}

const fakeCtx = () => ({
  get: () => undefined,
  on: () => noop,
  effect: (fn) => {
    try { fn() } catch { /* ignore */ }
    return noop
  },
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

const expect = (condition, message) => {
  if (!condition) throw new Error(message)
}
const expectStatus = (res, status) => {
  expect(res.status === status, 'status ' + res.status + ' != ' + status + ' body=' + res.body.slice(0, 200))
}
const parseJson = (res) => {
  try {
    return JSON.parse(res.body)
  } catch {
    throw new Error('body is not JSON: ' + res.body.slice(0, 200))
  }
}
const expectNoStack = (res) => {
  expect(!/\n\s+at\s|Error:\s+\w*Error|\bstack\b/i.test(res.body), 'response leaks a stack trace: ' + res.body.slice(0, 160))
}

/** Raw HTTP against the gateway (Host is the loopback name, so it is "owner"). */
const request = (port) => (options = {}) => new Promise((resolve, reject) => {
  const { method = 'GET', path: urlPath = '/api/ping', headers = {}, body = null } = options
  const req = http.request(
    { host: '127.0.0.1', port, method, path: urlPath, headers: { host: '127.0.0.1:' + port, ...headers } },
    (res) => {
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
    },
  )
  req.on('error', reject)
  if (body) req.write(body)
  req.end()
})

/**
 * Copy work/ to a fresh directory and delete the named local modules.
 * Returns { root, home, gatewayPath }.
 */
function stageWork(modulesToDelete) {
  const root = mkScratch('dsh-pec-portable-')
  const stagedWork = path.join(root, 'work')
  fs.cpSync(workDir, stagedWork, { recursive: true })
  for (const relative of modulesToDelete) {
    const target = path.join(stagedWork, relative)
    expect(fs.existsSync(target), 'staging is missing ' + relative)
    fs.rmSync(target, { force: true })
    expect(!fs.existsSync(target), 'could not delete ' + relative)
  }
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  return { root, home, gatewayPath: path.join(stagedWork, 'lib', 'gateway.js') }
}

/** Start a Gateway from a staged copy; returns { gateway, port, log }. */
async function startStagedGateway(staged) {
  process.env.DSH_HOME = staged.home
  const { Gateway } = await import(pathToFileURL(staged.gatewayPath).href)
  const log = makeLog()
  const gateway = new Gateway(fakeCtx(), {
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
  return { gateway, port: gateway.port, log }
}

async function dispose(staged, gateway, port) {
  // /api/health is what the UIs ask before hiding an entry; it must also stay
  // healthy after all the feature routes answered 503.
  const res = await request(port)({ path: '/api/health' })
  expectStatus(res, 200)
  await gateway.stop()
  fs.rmSync(staged.root, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// 1. Full release layout: all four local modules deleted.
// ---------------------------------------------------------------------------
const released = stageWork(LOCAL_MODULES)
let gateway = null
let port = 0
let log = null
try {
  ;({ gateway, port, log } = await startStagedGateway(released))
} catch (error) {
  console.log('FAIL  release layout: gateway failed to start -> ' + (error?.stack || error))
  fs.rmSync(released.root, { recursive: true, force: true })
  process.exit(1)
}
console.log('staged release gateway on port ' + port)
const get = request(port)

await check('release layout: gateway starts and binds a random port', async () => {
  expect(Number.isInteger(port) && port > 0, 'bad port ' + port)
})

await check('release layout: /api/ping is public and answers 200', async () => {
  const res = await get({ path: '/api/ping' })
  expectStatus(res, 200)
  expect(parseJson(res).ok === true, 'ping body: ' + res.body)
})

await check('release layout: / (phone page) still serves 200', async () => {
  const res = await get({ path: '/' })
  expectStatus(res, 200)
  expect(String(res.headers['content-type'] || '').includes('text/html'), 'not html: ' + res.headers['content-type'])
})

await check('release layout: /app.js still serves 200', async () => {
  const res = await get({ path: '/app.js' })
  expectStatus(res, 200)
})

await check('release layout: /api/health answers 200 with the three flags false', async () => {
  const res = await get({ path: '/api/health' })
  expectStatus(res, 200)
  const body = parseJson(res)
  expect(body.optional && typeof body.optional === 'object', 'no optional map: ' + res.body.slice(0, 200))
  for (const name of ['quota.qwen', 'quota.wb', 'tts.ready']) {
    expect(body.optional[name] === false, name + ' = ' + JSON.stringify(body.optional[name]))
  }
  // The host capabilities upstream reports must still be merged in, not replaced.
  expect(Object.keys(body.optional).length > 3, 'optional map lost the host capabilities: ' + res.body.slice(0, 200))
})

await check('release layout: /api/quota/qwen is 503 feature-not-installed', async () => {
  const res = await get({ path: '/api/quota/qwen' })
  expectStatus(res, 503)
  expectNoStack(res)
  const body = parseJson(res)
  expect(body.ok === false, 'ok should be false: ' + res.body)
  expect(body.error === 'feature-not-installed', 'error = ' + JSON.stringify(body.error))
})

await check('release layout: /api/quota/qwen?refresh=1 is also 503 (no 500)', async () => {
  const res = await get({ path: '/api/quota/qwen?refresh=1' })
  expectStatus(res, 503)
  expectNoStack(res)
})

await check('release layout: /api/quota/wb is 503 feature-not-installed', async () => {
  const res = await get({ path: '/api/quota/wb' })
  expectStatus(res, 503)
  expectNoStack(res)
  const body = parseJson(res)
  expect(body.ok === false && body.error === 'feature-not-installed', 'body=' + res.body)
})

await check('release layout: GET /api/tts/config is 503 feature-not-installed', async () => {
  const res = await get({ path: '/api/tts/config' })
  expectStatus(res, 503)
  expectNoStack(res)
  const body = parseJson(res)
  expect(body.ok === false && body.error === 'feature-not-installed', 'body=' + res.body)
})

await check('release layout: POST /api/tts/speak is 503 feature-not-installed', async () => {
  const res = await get({
    method: 'POST',
    path: '/api/tts/speak',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ text: 'hello' }),
  })
  expectStatus(res, 503)
  expectNoStack(res)
  const body = parseJson(res)
  expect(body.error === 'feature-not-installed', 'body=' + res.body)
})

await check('release layout: /api/tts/audio/<id> is 503 (not 404/500)', async () => {
  const res = await get({ path: '/api/tts/audio/' + 'a'.repeat(32) + '.mp3' })
  expectStatus(res, 503)
  expectNoStack(res)
})

await check('release layout: feature routes never answer 5xx other than 503', async () => {
  const paths = ['/api/quota/qwen', '/api/quota/wb', '/api/tts/config', '/api/tts/audio/' + 'b'.repeat(32) + '.mp3']
  for (const urlPath of paths) {
    const res = await get({ path: urlPath })
    expect(res.status === 503, urlPath + ' -> ' + res.status)
    expectNoStack(res)
  }
})

await check('release layout: gateway logged the missing modules instead of crashing', async () => {
  const text = log.lines.map(([, line]) => line).join('\n')
  for (const name of ['qwen', 'wb', 'tts']) {
    expect(text.includes(`optional feature "${name}" not installed`), 'no log line for ' + name + ':\n' + text)
  }
})

await dispose(released, gateway, port)

// ---------------------------------------------------------------------------
// 2. Partial trim: only the qwen side deleted. The gateway must still report
//    exactly that feature as missing while the others keep working.
// ---------------------------------------------------------------------------
const partial = stageWork(['lib/qwen-credits.js', 'lib/credits.js'])
let partialGateway = null
let partialPort = 0
let partialLog = null
try {
  ;({ gateway: partialGateway, port: partialPort, log: partialLog } = await startStagedGateway(partial))
} catch (error) {
  console.log('FAIL  partial trim: gateway failed to start -> ' + (error?.stack || error))
  fs.rmSync(partial.root, { recursive: true, force: true })
  process.exit(1)
}
const partialGet = request(partialPort)

await check('partial trim: /api/health reports qwen missing but wb present', async () => {
  const res = await partialGet({ path: '/api/health' })
  expectStatus(res, 200)
  const optional = parseJson(res).optional
  expect(optional['quota.qwen'] === false, 'quota.qwen = ' + JSON.stringify(optional['quota.qwen']))
  expect(optional['quota.wb'] === true, 'quota.wb = ' + JSON.stringify(optional['quota.wb']))
})

await check('partial trim: /api/quota/qwen is 503 while /api/quota/wb still answers', async () => {
  expectStatus(await partialGet({ path: '/api/quota/qwen' }), 503)
  const res = await partialGet({ path: '/api/quota/wb' })
  expectStatus(res, 200)
  // The fake ctx has no desktop web app, so the module itself reports why it
  // could not read — the point is that the route is alive (not 503/500).
  const body = parseJson(res)
  expect(typeof body.ok === 'boolean', 'wb body: ' + res.body.slice(0, 200))
})

await check('partial trim: public route still 200', async () => {
  expectStatus(await partialGet({ path: '/api/ping' }), 200)
})

await dispose(partial, partialGateway, partialPort)

console.log('')
if (failed > 0) {
  console.log('FAILED (' + failed + ')')
  process.exit(1)
}
console.log('ALL CHECKS PASSED')
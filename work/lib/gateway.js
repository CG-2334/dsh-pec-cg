import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { GatewayState } from './state.js'
import { Dsh } from './dsh.js'
import { ApprovalHub } from './approvals.js'
import { TunnelManager } from './tunnel.js'
import { QuestionHub } from './questions.js'
import {
  collectAllowedHosts,
  isHostAllowed,
  isOriginAllowed,
  isProxyRequest,
  isFormContentType,
  isMutatingMethod,
} from './security.js'

/**
 * Desktop-only extras, imported on demand instead of statically.
 *
 * QWEN quota (official `bl` CLI), WorkBuddy 积分 (the desktop bundle's web
 * route) and read-aloud (a local Python + edge-tts venv) only make sense on
 * this machine, and the release build deletes their modules. A static import
 * would make the whole gateway fail to load there, so each one is imported
 * lazily and "not installed" is a SUPPORTED state: `/api/health` reports it
 * under `optional`, the matching API routes answer
 * `503 {error:'feature-not-installed'}`, and the desktop/phone UIs hide the
 * entry (input left pill / turn-tail button / 额度与用量 card) instead of
 * showing an error.
 */
const OPTIONAL_MODULES = {
  qwen: './qwen-credits.js',
  wb: './wb-credits.js',
  tts: './tts.js',
}

const here = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.join(here, '..', 'web')
const DISCOVERY_PORT = 55901
const DISCOVERY_MAGIC = 'CCDSH-DISCOVER-1'
// Local patch: read-aloud preference, owned by the TTS patch (see lib/tts.js).
// Kept inside DSH_HOME (like the pairing state) instead of an absolute install
// path, so the gateway never writes outside the Harness data directory. The old
// location is read once and migrated, so a voice pick is not lost on upgrade.
// Never touched when lib/tts.js is absent (the release build), because every
// /api/tts/* route refuses to run without it.
const TTS_DIR =
  process.env.DSH_PEC_TTS_DIR ||
  path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-pec', 'tts')
const TTS_CONFIG_FILE = path.join(TTS_DIR, 'config.json')
const LEGACY_TTS_CONFIG_FILE = 'D:\\dsh\\plugins\\tts\\config.json'

// A file sent from the phone is staged in the Host's attachment store first, so
// the prompt body stays small. 25 MiB is well past a phone document and still
// fits comfortably in memory (base64 adds ~33% while it is staged).
const FILE_UPLOAD_LIMIT = 25 * 1024 * 1024

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

export class Gateway {
  // Lazily imported desktop-only modules (see OPTIONAL_MODULES). `null` means
  // "tried, not installed"; a resolved module namespace means "installed".
  #optionalModules = { qwen: null, wb: null, tts: null }
  #optionalLoads = { qwen: null, wb: null, tts: null }

  constructor(ctx, options) {
    this.ctx = ctx
    this.options = options
    this.log = options.log
    this.state = new GatewayState(options.log)
    this.dsh = new Dsh(ctx, options.log)
    this.approvals = new ApprovalHub(ctx, options.log)
    this.tunnel = new TunnelManager(options.log)
    this.questions = new QuestionHub(ctx, options.log, {
      // A phone on this session, or one with the screen on, is the surface the
      // person is actually looking at; otherwise the desktop keeps its dialog.
      phoneOnSession: (sessionId) =>
        [...this.streams].some((stream) => stream.sessionId === sessionId && this.#phoneFresh()),
      phoneActive: () => this.#phoneFresh(),
      desktopAttached: () => this.approvals.desktopAttached(),
      onChange: (snapshot) => this.#broadcast('questions', snapshot),
    })
    this.presenceAt = 0
    this.server = null
    this.port = 0
    this.discovery = null
    this.streams = new Set()
    // Local patch: QWEN Token Plan quota (composer pill), WorkBuddy 积分 (phone
    // usage panel) and read-aloud are OPTIONAL desktop-only modules. Their
    // instances are created on first use by #qwenCredits() / #wbCredits() /
    // #ttsEngine(), so a release build without those files still starts.
    this.qwenCredits = null
    this.wbCredits = null
    this.tts = null
    this.ttsVoices = []
    // `config.tts` is passed through from index.js: synthesiser paths and the
    // read-aloud settings file. Nothing here is required by the release build
    // (it has no tts module at all), but an install may point them elsewhere.
    this.ttsOptions = options.tts && typeof options.tts === 'object' ? options.tts : {}
    this.ttsConfigFile = this.ttsOptions.configFile || TTS_CONFIG_FILE
    // Request-origin policy (see lib/security.js): the gateway listens on the
    // LAN, so it must never let an arbitrary web page act as the PC owner.
    this.allowedHosts = collectAllowedHosts(options.allowedHosts)
    this.allowedOrigins = new Set(
      (options.allowedOrigins || [])
        .map((value) => {
          const text = String(value || '').trim()
          if (!text) return ''
          try {
            // Normalize `https://host/` to `https://host`, matching how browsers
            // serialize the Origin header.
            return new URL(text).origin.toLowerCase()
          } catch {
            return text.toLowerCase()
          }
        })
        .filter(Boolean),
    )
    this.allowNullOrigin = options.allowNullOrigin === true
    // /api/debug/state is a developer aid, not a product surface.
    this.debug = options.debug === true
    /** Failed /api/pair attempts per peer, for the simple rate limit below. */
    this.pairAttempts = new Map()
  }

  // ------------------------------------------------------------------
  // Optional desktop-only modules (see OPTIONAL_MODULES)
  // ------------------------------------------------------------------

  /**
   * Import one optional module once, remembering both success and failure.
   *
   * Never rejects: a pruned release reports "not installed" instead of taking
   * the gateway down. Called from the routes and from `/api/health`.
   */
  #optionalModule(name) {
    const loaded = this.#optionalModules[name]
    if (loaded) return Promise.resolve(loaded)
    const pending = this.#optionalLoads[name]
    if (pending) return pending
    const file = OPTIONAL_MODULES[name]
    this.#optionalLoads[name] = import(file)
      .then((module) => {
        this.#optionalModules[name] = module || null
        return this.#optionalModules[name]
      })
      .catch((error) => {
        const detail = String(error?.message || error)
        this.log?.info?.(`[dsh-pec] optional feature "${name}" not installed (${file}): ${detail}`)
        return null
      })
    return this.#optionalLoads[name]
  }

  async #qwenCredits() {
    const module = await this.#optionalModule('qwen')
    if (!module || typeof module.QwenCredits !== 'function') return null
    if (!this.qwenCredits) this.qwenCredits = new module.QwenCredits(this.options.log)
    return this.qwenCredits
  }

  async #wbCredits() {
    const module = await this.#optionalModule('wb')
    if (!module || typeof module.WbCredits !== 'function') return null
    if (!this.wbCredits) this.wbCredits = new module.WbCredits(this.ctx, this.options.log)
    return this.wbCredits
  }

  async #ttsEngine() {
    const module = await this.#optionalModule('tts')
    if (!module || typeof module.Tts !== 'function') return null
    if (!this.tts) {
      this.tts = new module.Tts(this.options.log, this.ttsOptions)
      this.ttsVoices = Array.isArray(module.VOICES) ? module.VOICES : []
    }
    return this.tts
  }

  /**
   * Feature flags for `/api/health`'s `optional` map.
   *
   * The module loading is not quite enough for read-aloud: synthesis also spawns
   * the Python wrapper that lib/tts.js points at, and a build that ships the
   * module but not the script would look installed and then fail on every
   * button press. Check the script too, so the UI can hide the button.
   */
  async #optionalCapabilities() {
    const [qwen, wb, tts] = await Promise.all([
      this.#optionalModule('qwen'),
      this.#optionalModule('wb'),
      this.#optionalModule('tts'),
    ])
    let ttsReady = Boolean(tts && typeof tts.Tts === 'function')
    if (ttsReady) {
      const engine = await this.#ttsEngine()
      try {
        ttsReady = Boolean(engine && engine.script && fs.existsSync(engine.script))
      } catch {
        ttsReady = false
      }
    }
    return {
      'quota.qwen': Boolean(qwen && typeof qwen.QwenCredits === 'function'),
      'quota.wb': Boolean(wb && typeof wb.WbCredits === 'function'),
      'tts.ready': ttsReady,
    }
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this.#handle(req, res).catch((error) => {
        this.log.error('request failed:', error?.stack || error)
        if (!res.headersSent) {
          if (error?.code === 'BODY_TOO_LARGE') {
            return sendJson(res, 413, { error: 'payload-too-large' })
          }
          // Surface which Host capability is missing instead of a bare 500, so a
          // Harness update that renamed something is immediately obvious.
          sendJson(res, 503, {
            error: 'internal',
            message: String(error?.message || error),
            missing: this.dsh.health(this.port).missing,
          })
        } else {
          res.end()
        }
      })
    })
    this.server.on('clientError', (_error, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      } catch {
        /* ignore */
      }
    })

    this.port = await this.#listen(this.options.port)
    // Resolve the optional desktop-only modules once, early: the result is
    // cached for the routes and `/api/health`, and one log line makes a pruned
    // release obvious without opening any UI.
    this.#optionalCapabilities()
      .then((optional) => {
        const off = Object.entries(optional).filter(([, on]) => !on).map(([name]) => name)
        this.log.info(`local optional features: ${off.length ? `unavailable (${off.join(', ')})` : 'all available'}`)
      })
      .catch((error) => this.log.warn('local optional feature probe failed:', error?.message || error))
    this.#injectOrigin()
    this.approvals.onChange((pending) => this.#broadcast('approvals', pending))
    this.offGoalActivation = this.ctx.on('goal/activation-changed', (event) => this.#broadcast('goal-activation', event))
    if (this.options.discovery) this.#startDiscovery()

    const urls = this.urls()
    this.log.info(`phone gateway ready on ${urls.map((u) => u.url).join('  ')}`)
    if (this.options.autoPair) {
      const code = this.state.pairCode()
      this.log.info(`pairing code: ${code.value} (valid ${Math.round((code.expiresAt - Date.now()) / 60000)} min)`)
    }
  }

  async stop() {
    for (const close of this.streams) {
      try {
        close()
      } catch {
        /* ignore */
      }
    }
    this.streams.clear()
    try {
      this.disposeIndex?.()
    } catch {
      /* ignore */
    }
    this.disposeIndex = null
    // A PTY is a child process: never leave one behind when the plugin unloads.
    try {
      for (const id of [...this.dsh.ptys.keys()]) await this.dsh.ptyKill(id)
    } catch {
      /* ignore */
    }
    this.offGoalActivation?.()
    this.offGoalActivation = null
    this.approvals.dispose()
    this.questions.dispose()
    if (this.discovery) {
      try {
        this.discovery.close()
      } catch {
        /* ignore */
      }
      this.discovery = null
    }
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()))
      this.server = null
    }
  }

  #listen(port) {
    return new Promise((resolve, reject) => {
      const server = this.server
      const onError = (error) => {
        server.removeListener('listening', onListening)
        if (error.code === 'EADDRINUSE' && port !== 0) {
          this.log.warn(`port ${port} is busy, using an ephemeral port`)
          this.#listen(0).then(resolve, reject)
          return
        }
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        server.on('error', (error) => this.log.error('server error:', error?.message || error))
        const bound = server.address().port
        this.port = bound
        // One compatibility line per start: after a Harness update this is the
        // fastest way to see whether something the plugin needs disappeared.
        try {
          const health = this.dsh.health(bound)
          if (health.ok) {
            const off = Object.entries(health.optional).filter(([, on]) => !on).map(([name]) => name)
            this.log.info(`capabilities ok; optional unavailable: ${off.length ? off.join(', ') : 'none'}`)
          } else {
            this.log.warn(`missing Host capabilities: ${health.missing.join(', ')} — affected features are disabled`)
          }
        } catch (error) {
          this.log.warn('capability probe failed:', error?.message || error)
        }
        resolve(bound)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, this.options.host)
    })
  }

  urls() {
    const result = [{ kind: 'lan', label: '局域网', url: `http://127.0.0.1:${this.port}` }]
    const interfaces = os.networkInterfaces()
    const tailscale = []
    const lan = []
    for (const [name, addresses] of Object.entries(interfaces)) {
      for (const address of addresses || []) {
        if (address.family !== 'IPv4' || address.internal) continue
        const entry = { kind: 'lan', label: name, url: `http://${address.address}:${this.port}` }
        if (address.address.startsWith('100.')) tailscale.push({ ...entry, kind: 'tailscale', label: 'Tailscale' })
        else lan.push(entry)
      }
    }
    result.push(...lan, ...tailscale)
    return result
  }

  // Local patch: read-aloud settings live in their own file, next to the
// synthesiser, NOT in the gateway's state.json. Two reasons: they are a
// personal preference rather than pairing state (so they survive a state reset),
// and the file is readable/editable by hand when the UI is unavailable.
  //
  // `auto` defaults to FALSE on purpose: this machine is also used for studying,
  // and a feature that starts talking the moment it is installed is a feature
  // that gets uninstalled.
  #ttsConfig() {
    const voices = this.ttsVoices
    const fallback = { voice: 'zh-CN-YunxiNeural', auto: false, voices }
    this.#migrateLegacyTtsConfig()
    try {
      const raw = fs.readFileSync(this.ttsConfigFile, 'utf8')
      const parsed = JSON.parse(raw)
      const voice = voices.some((entry) => entry.id === parsed?.voice) ? parsed.voice : fallback.voice
      return { voice, auto: parsed?.auto === true, voices }
    } catch {
      return fallback
    }
  }

  /** One-time copy of the old absolute-path TTS config into DSH_HOME. */
  #migrateLegacyTtsConfig() {
    try {
      if (this.ttsConfigFile === LEGACY_TTS_CONFIG_FILE) return
      if (fs.existsSync(this.ttsConfigFile) || !fs.existsSync(LEGACY_TTS_CONFIG_FILE)) return
      fs.mkdirSync(path.dirname(this.ttsConfigFile), { recursive: true })
      fs.copyFileSync(LEGACY_TTS_CONFIG_FILE, this.ttsConfigFile)
    } catch {
      /* best effort: the built-in defaults just apply again */
    }
  }

  #writeTtsConfig(patch) {
    const voices = this.ttsVoices
    const current = this.#ttsConfig()
    const next = {
      voice: voices.some((entry) => entry.id === patch?.voice) ? patch.voice : current.voice,
      auto: typeof patch?.auto === 'boolean' ? patch.auto : current.auto,
    }
    try {
      fs.mkdirSync(path.dirname(this.ttsConfigFile), { recursive: true })
      fs.writeFileSync(this.ttsConfigFile, JSON.stringify(next, null, 2), 'utf8')
    } catch (error) {
      this.log?.warn?.('[dsh-pec] tts config write failed:', error?.message || error)
      return { ...current, ok: false, error: String(error?.message || error) }
    }
    return { ...next, voices, ok: true }
  }

  // Local patch: the deep link the phone shell already understands
  // (`ccdsh://pair?url=...&code=...`), so one scan fills both fields.
  #pairDeepLink() {
    const urls = this.urls()
    const lan = urls.find((entry) => entry.kind === 'lan' && !entry.url.includes('127.0.0.1'))
    const base = (lan || urls.find((entry) => entry.kind === 'lan') || urls[0] || { url: '' }).url
    const code = this.state.pairCode().value
    return `ccdsh://pair?url=${encodeURIComponent(base)}&code=${encodeURIComponent(code)}`
  }

  // The Settings panel runs on the Harness page origin, which differs from the
  // gateway port, so publish the gateway origin to the page.
  #injectOrigin() {
    try {
      const webServer = this.ctx.get('webServer')
      if (!webServer || typeof webServer.tapIndex !== 'function') return
      const origin = `http://127.0.0.1:${this.port}`
      const script = `<script>window.__CCDSH__=${JSON.stringify({ origin })}</script>`
      this.disposeIndex = webServer.tapIndex((html) =>
        html.includes('</head>') ? html.replace('</head>', `${script}</head>`) : `${html}${script}`,
      )
      this.log.info(`page origin injected: ${origin}`)
    } catch (error) {
      this.log.warn('cannot inject page origin:', error?.message || error)
    }
  }

  #startDiscovery() {
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      socket.on('error', (error) => this.log.warn('discovery socket error:', error?.message || error))
      socket.on('message', (message, rinfo) => {
        if (!message.subarray(0, DISCOVERY_MAGIC.length).equals(Buffer.from(DISCOVERY_MAGIC))) return
        const reply = Buffer.from(
          JSON.stringify({
            magic: DISCOVERY_MAGIC,
            serverId: this.state.serverId,
            name: this.state.name,
            port: this.port,
            scheme: 'http',
          }),
        )
        socket.send(reply, rinfo.port, rinfo.address, () => {})
      })
      socket.bind(DISCOVERY_PORT, () => {
        try {
          socket.setBroadcast(true)
        } catch {
          /* ignore */
        }
      })
      this.discovery = socket
    } catch (error) {
      this.log.warn('discovery unavailable:', error?.message || error)
    }
  }

  #broadcast(event, data) {
    for (const stream of this.streams) stream.send(event, data)
  }

  /**
   * True while the phone app is on screen: the page pings `/api/presence` every
   * few seconds and stops when it is backgrounded. Deciding by presence rather
   * than by "a stream exists" keeps a phone left open on the desk from silently
   * swallowing the desktop's dialogs.
   */
  #phoneFresh() {
    return Date.now() - (this.presenceAt || 0) < 45_000
  }

  #owner(req) {
    // A Cloudflare Tunnel (cloudflared) forwards requests from localhost, so a
    // remote phone would look like loopback - the "PC owner" identity. Any
    // proxied hop therefore disqualifies the loopback shortcut; those requests
    // must present a device token. Use the SAME predicate as the Host gate in
    // #handle, or a forwarded header the gate accepts would skip the Host check
    // while still counting as loopback owner.
    if (isProxyRequest(req.headers)) return false
    const address = req.socket.remoteAddress || ''
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  }

  /**
   * Peer identity for the pairing rate limit.
   *
   * Forwarding headers are only trusted when the immediate hop is loopback
   * (cloudflared runs locally); otherwise a client could pick its own bucket and
   * both defeat the limit and grow the map without bound.
   */
  #pairClient(req) {
    const direct = req.socket.remoteAddress || 'unknown'
    const loopback = direct === '127.0.0.1' || direct === '::1' || direct === '::ffff:127.0.0.1'
    // Only Cloudflare's own header is trusted, and only from a local hop: the
    // generic X-Forwarded-For / X-Real-IP pair can be set by any client, which
    // would let one peer rotate buckets and defeat the limit.
    if (loopback && req.headers['cf-connecting-ip']) {
      return String(req.headers['cf-connecting-ip']).split(',')[0].trim()
    }
    return direct
  }

  /** Drop stale buckets so a spray of peers cannot grow the map forever. */
  #prunePairAttempts(now) {
    if (this.pairAttempts.size < 200) return
    for (const [key, entry] of this.pairAttempts) {
      if (now - entry.windowStart > 10 * 60_000) this.pairAttempts.delete(key)
    }
    if (this.pairAttempts.size > 1000) this.pairAttempts.clear()
  }

  /** At most five pairing attempts per minute from one peer. */
  #pairRateAllowed(req) {
    const key = this.#pairClient(req)
    const entry = this.pairAttempts.get(key)
    if (!entry) return true
    const now = Date.now()
    if (now - entry.windowStart > 60_000) {
      // Reset the rate window but keep the lifetime failure count: deleting the
      // entry here would make the code-rotation branch below unreachable.
      entry.windowStart = now
      entry.count = 0
      this.pairAttempts.set(key, entry)
      return true
    }
    return entry.count < 5
  }

  #notePairFailure(req) {
    const key = this.#pairClient(req)
    const now = Date.now()
    this.#prunePairAttempts(now)
    const entry = this.pairAttempts.get(key) || { windowStart: now, count: 0, failures: 0 }
    if (now - entry.windowStart > 60_000) {
      // The rate window resets, but lifetime failures survive it: the code
      // rotation below must stay reachable even when attempts are throttled.
      entry.windowStart = now
      entry.count = 0
    }
    entry.count += 1
    entry.failures = (entry.failures || 0) + 1
    this.pairAttempts.set(key, entry)
    // Ten wrong codes from one peer invalidate the current pairing code; the
    // real owner simply reads the new one off the desktop panel.
    if (entry.failures >= 10) {
      try {
        this.state.rotateCode()
      } catch {
        /* best effort */
      }
      this.pairAttempts.delete(key)
      this.log.warn('pairing code rotated after repeated failures from ' + key)
    }
  }

  #clearPairFailures(req) {
    this.pairAttempts.delete(this.#pairClient(req))
  }

  #authenticate(req, url) {
    const header = req.headers.authorization || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
    const token = bearer || url.searchParams.get('token') || cookie(req, 'ccdsh_token') || ''
    const device = this.state.authenticate(token)
    return device || null
  }

  /** One line per minute at most, so a future disconnect is diagnosable. */
  #noteAuthFailure(req, url) {
    const now = Date.now()
    if (now - (this.lastAuthWarning || 0) < 60_000) return
    this.lastAuthWarning = now
    const header = req.headers.authorization || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7) : ''
    const token = bearer || url.searchParams.get('token') || cookie(req, 'ccdsh_token') || ''
    this.log.warn(
      `unauthorized ${req.method} ${url.pathname} from ${req.socket.remoteAddress} ` +
        `(token ${token ? `${token.slice(0, 6)}…` : 'none'}, devices ${this.state.devices().length})`,
    )
  }

  /** Raw terminal bytes as SSE; each event carries its absolute byte offset. */
  #termStream(req, res, sessionId, url) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    })
    res.write(': terminal\n\n')

    const send = (event, data) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    let subscription
    try {
      subscription = this.dsh.termSubscribe(sessionId, Number(url.searchParams.get('from')) || 0, (offset, data) => {
        send('data', { offset, data: Buffer.from(data).toString('base64') })
      })
    } catch (error) {
      send('error', { message: String(error?.message || error) })
      res.end()
      return
    }
    send('ready', { mode: subscription.mode, shell: subscription.shell, cursor: subscription.cursor })

    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n')
    }, 20_000)
    const watcher = setInterval(() => {
      const status = this.dsh.ptyStatus(sessionId)
      if (!status.running) {
        send('exit', { exitCode: null })
        cleanup()
      }
    }, 1000)

    const cleanup = () => {
      clearInterval(keepalive)
      clearInterval(watcher)
      try {
        subscription.dispose()
      } catch {
        /* ignore */
      }
      if (!res.writableEnded) res.end()
    }

    req.on('close', cleanup)
  }

  async #handle(req, res) {
    // Remember that a Cloudflare Tunnel client was here recently; /api/health
    // surfaces it so the desktop can show the tunnel is the active entry.
    const proxied = isProxyRequest(req.headers)
    if (req.headers['cf-connecting-ip']) this.tunnelSeenAt = Date.now()
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = decodeURIComponent(url.pathname)
    res.setHeader('cache-control', 'no-store')

    // ---- request-origin policy (lib/security.js) --------------------------
    // A proxied (tunnel) request never counts as the loopback owner and its Host
    // is the public domain rather than this machine; auth below still applies.
    if (!proxied && !isHostAllowed(req.headers.host, this.allowedHosts)) {
      return sendJson(res, 403, { error: 'bad-host' })
    }
    const origin = req.headers.origin || ''
    const originAllowed = isOriginAllowed(origin, req.headers.host, {
      allowedOrigins: this.allowedOrigins,
      allowNullOrigin: this.allowNullOrigin,
    })
    if (origin && !originAllowed) return sendJson(res, 403, { error: 'bad-origin' })
    const isApi = pathname.startsWith('/api/')
    if (isApi && origin && originAllowed) {
      // Reflect only the allowed origin: `*` would let any page read responses.
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'origin')
      // Private Network Access: the DSH window (loopback origin) fetches this
      // gateway on the loopback - Chromium requires the server to opt in.
      res.setHeader('access-control-allow-private-network', 'true')
    }

    if (req.method === 'OPTIONS') {
      const preflight = {
        'access-control-allow-headers':
          'authorization, content-type, x-ccdsh-csrf, access-control-request-private-network',
        'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'access-control-allow-private-network': 'true',
        'access-control-max-age': '600',
        vary: 'origin',
      }
      if (origin && originAllowed) preflight['access-control-allow-origin'] = origin
      res.writeHead(204, preflight)
      res.end()
      return
    }

    // A plain HTML form can POST cross-site without a preflight; the API only
    // accepts JSON / text-plain / raw bytes, never form encodings.
    if (isApi && isMutatingMethod(req.method) && isFormContentType(req.headers['content-type'])) {
      return sendJson(res, 415, { error: 'unsupported-media-type' })
    }

    // ---- public surface -------------------------------------------------
    if (pathname === '/' || pathname === '/index.html') return this.#static(res, 'index.html')
    if (pathname === '/app.js') return this.#static(res, 'app.js')
    if (pathname === '/progress.js') return this.#static(res, 'progress.js')
    if (pathname === '/models.js') return this.#static(res, 'models.js')
    if (pathname === '/groups.js') return this.#static(res, 'groups.js')
    if (pathname === '/style.css') return this.#static(res, 'style.css')
    if (pathname === '/icon.svg') return this.#static(res, 'icon.svg')
    if (pathname === '/manifest.webmanifest') return this.#static(res, 'manifest.webmanifest')
    if (pathname.startsWith('/vendor/')) return this.#static(res, pathname.slice(1))
    if (pathname === '/api/ping') {
      if (rejectNonRead(req, res)) return
      return sendJson(res, 200, { ok: true, server: { id: this.state.serverId, name: this.state.name } })
    }
    if (pathname === '/api/health') {
      if (rejectNonRead(req, res)) return
      const report = this.dsh.health(this.port)
      report.tunnel = { active: Boolean(this.tunnelSeenAt && Date.now() - this.tunnelSeenAt < 86_400_000), lastSeenAt: this.tunnelSeenAt || null }
      // Desktop-only modules (qwen quota / wb quota / read-aloud) are imported
      // on demand; report whether they are installed so the UIs can hide the
      // entries instead of offering a button that cannot work.
      report.optional = { ...report.optional, ...(await this.#optionalCapabilities()) }
      return sendJson(res, 200, report)
    }

    if (pathname === '/api/pair' && req.method === 'POST') {
      if (!this.#pairRateAllowed(req)) return sendJson(res, 429, { error: 'too-many-attempts' })
      const body = await readJson(req)
      const result = this.state.pair(body.code, body.name, {
        // Explicit opt-in only (off by default): allow an unpaired device on a
        // private network to claim the very first pairing without the code.
        // A tunnel forwards the client through loopback, so a proxied request
        // never gets that free pass.
        allowFirstPair:
          this.options.allowFirstPair === true &&
          !proxied &&
          isPrivateAddress(req.socket.remoteAddress),
        platform: body.platform || '',
        userAgent: body.userAgent || req.headers['user-agent'] || '',
        recoveryCode: body.recoveryCode || '',
      })
      if (!result.ok) {
        this.#notePairFailure(req)
        return sendJson(res, 401, { error: result.reason })
      }
      this.#clearPairFailures(req)
      if (result.recoveryCode) this.log.info('device re-paired via recovery code: ' + result.deviceName)
      this.log.info(`paired new device: ${result.deviceName}`)
      return sendJson(res, 200, {
        token: result.token,
        deviceId: result.deviceId,
        deviceName: result.deviceName,
        server: { id: this.state.serverId, name: this.state.name },
        ...(result.recoveryCode ? { recoveryCode: result.recoveryCode } : {}),
      })
    }

    // ---- everything below needs a device token or loopback --------------
    const owner = this.#owner(req)
    const device = owner ? null : this.#authenticate(req, url)
    if (!owner && !device) {
      this.#noteAuthFailure(req, url)
      return sendJson(res, 401, { error: 'unauthorized' })
    }

    const attachmentMatch = pathname.match(/^\/api\/attachments\/(.+)$/)
    if (attachmentMatch && req.method === 'GET') {
      // Images already inside a transcript: served from the Host's attachment
      // store so the bubble can show what was actually sent.
      const file = await this.dsh.attachment(decodeURIComponent(attachmentMatch[1]))
      res.writeHead(200, {
        'content-type': file.mediaType,
        'content-length': file.data.length,
        'cache-control': 'private, max-age=31536000, immutable',
      })
      return res.end(file.data)
    }

    if (pathname === '/api/desktop-url') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      if (rejectNonRead(req, res)) return
      const webApp = this.ctx.get('webApp')
      const connection = this.ctx.get('connection')
      let base = null
      try {
        base = webApp?.getAdvertisedUrl?.() || null
      } catch {
        base = null
      }
      let authenticated = base
      try {
        if (base && connection?.authenticatedUrl) authenticated = connection.authenticatedUrl(base)
      } catch {
        authenticated = base
      }
      return sendJson(res, 200, { base, url: authenticated })
    }

    if (pathname === '/api/tunnel') {
      // Owner-only: the tunnel switch is a desktop-settings concern, and the
      // service control RPC must never be reachable from a paired phone.
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      if (req.method === 'GET') return sendJson(res, 200, await this.tunnel.status())
      if (req.method === 'POST') {
        const body = await readJson(req)
        if (body.action === 'start') return sendJson(res, 200, await this.tunnel.setRunning(true))
        if (body.action === 'stop') return sendJson(res, 200, await this.tunnel.setRunning(false))
        if (body.action === 'install') return sendJson(res, 200, await this.tunnel.install(body.binary, body.token))
        return sendJson(res, 400, { error: 'bad-action' })
      }
      return sendJson(res, 405, { error: 'method-not-allowed' })
    }

    if (pathname === '/api/recovery') {
      this.log.info('recovery ' + req.method + ' origin=' + (req.headers.origin || 'none'))
      // Owner-only: the recovery code authorizes re-pairing from anywhere.
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      // POST with an action field (same shape as /api/tunnel): PUT/DELETE from
      // the DSH window trip CORS preflights that Chromium treats differently,
      // while POST matches the already-working tunnel switch.
      if (req.method === 'GET') return sendJson(res, 200, { set: this.state.hasRecovery() })
      if (req.method === 'POST') {
        const body = await readJson(req)
        const action = body.action || ''
        if (action === 'generate') return sendJson(res, 200, this.state.generateRecovery())
        if (action === 'clear') {
          this.state.clearRecovery()
          return sendJson(res, 200, { ok: true })
        }
        return sendJson(res, 400, { error: 'unknown-action' })
      }
      return sendJson(res, 405, { error: 'method-not-allowed' })
    }

    if (pathname === '/api/server') {
      // Read-only: any other verb (TRACE/PUT/PATCH/…) must not look like success.
      if (rejectNonRead(req, res)) return
      return sendJson(res, 200, {
        id: this.state.serverId,
        name: this.state.name,
        urls: this.urls(),
        loopback: owner,
        devices: this.state.devices(),
        pairing: owner ? this.state.pairCode() : null,
        approvals: this.approvals.snapshot(),
        questions: this.questions.snapshot(),
      })
    }

    if (pathname === '/api/pairing/rotate' && req.method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      return sendJson(res, 200, this.state.rotateCode())
    }

    // Local patch: QWEN Token Plan quota for the composer pill and the phone's
    // usage panel. Read-only, so a paired phone may read it too. Optional: the
    // release build has no qwen-credits module (it needs this machine's `bl` CLI)
    // and answers "not installed" instead of throwing.
    if (pathname === '/api/quota/qwen') {
      const credits = await this.#qwenCredits()
      if (!credits) return sendJson(res, 503, { ok: false, error: 'feature-not-installed' })
      const force = url.searchParams.get('refresh') === '1'
      return sendJson(res, 200, await credits.read(force))
    }

    // Local patch: WorkBuddy 积分余额 for the phone. The desktop bundle keeps
    // the credentials and serves the data on the DSH web server's loopback
    // route; this proxies it, so the phone never sees the desktop token.
    // Optional, see /api/quota/qwen above.
    if (pathname === '/api/quota/wb') {
      const credits = await this.#wbCredits()
      if (!credits) return sendJson(res, 503, { ok: false, error: 'feature-not-installed' })
      const force = url.searchParams.get('refresh') === '1'
      return sendJson(res, 200, await credits.read(force))
    }

    // ---- Local patch: read-aloud (text-to-speech) ------------------------
    // Three routes, deliberately small: the client asks for / speak to, then the
    // browser plays the clip straight out of <audio src>. The synthesiser module
    // only exists on a machine that has the local Python/edge-tts install; in a
    // release build every route below answers 503 feature-not-installed.
    if (pathname === '/api/tts/config') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      if (!(await this.#ttsEngine())) return sendJson(res, 503, { ok: false, error: 'feature-not-installed' })
      if (req.method === 'GET') return sendJson(res, 200, this.#ttsConfig())
      if (req.method === 'POST') {
        const body = await readJson(req)
        return sendJson(res, 200, this.#writeTtsConfig(body))
      }
      return sendJson(res, 405, { error: 'method-not-allowed' })
    }

    if (pathname === '/api/tts/speak' && req.method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      const tts = await this.#ttsEngine()
      if (!tts) return sendJson(res, 503, { ok: false, error: 'feature-not-installed' })
      const body = await readJson(req)
      try {
        // Preferred shape: {sessionId, seq}, so the TEXT is read from the
        // session itself. A client-supplied `text` is accepted as a fallback
        // (it lets the same endpoint serve a "read this selection" future)
        // but is never trusted to be the whole story.
        let text = typeof body.text === 'string' ? body.text : ''
        if (text === '' && body.sessionId !== undefined && body.seq !== undefined) {
          const spoken = await this.dsh.speechText(body.sessionId, body.seq)
          text = spoken.text
        }
        if (text.trim() === '') return sendJson(res, 200, { ok: false, error: '没有可朗读的内容' })
        const clip = await tts.speak(text, body.voice || this.#ttsConfig().voice)
        return sendJson(res, 200, { ok: true, ...clip })
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: String(error?.message || error) })
      }
    }

    if (pathname.startsWith('/api/tts/audio/')) {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      const tts = await this.#ttsEngine()
      if (!tts) return sendJson(res, 503, { ok: false, error: 'feature-not-installed' })
      const id = pathname.slice('/api/tts/audio/'.length).replace(/\.mp3$/, '')
      const file = tts.fileOf(id)
      if (file === null) return sendJson(res, 404, { error: 'not-found' })
      return sendAudio(res, file)
    }

    // Local patch: a QR of `ccdsh://pair?...` so the phone scans instead of
    // typing the address and the 6-digit code. The encoder is loaded lazily and
    // failure is soft — a missing `qrcode` must not break the settings panel.
    if (pathname === '/api/pairing/qr') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      if (rejectNonRead(req, res)) return
      const link = this.#pairDeepLink()
      try {
        const qr = await loadQr()
        const svg = await qr.toString(link, { type: 'svg', margin: 1, width: 240 })
        return sendJson(res, 200, { link, svg, ok: true })
      } catch (error) {
        return sendJson(res, 200, { link, svg: null, ok: false, error: String(error?.message || error) })
      }
    }

    if (pathname === '/api/devices/revoke' && req.method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      const body = await readJson(req)
      return sendJson(res, 200, { revoked: this.state.revoke(body.id), devices: this.state.devices() })
    }

    if (pathname === '/api/devices/rename' && req.method === 'POST') {
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      const body = await readJson(req)
      return sendJson(res, 200, { renamed: this.state.rename(body.id, body.name), devices: this.state.devices() })
    }

    if (pathname === '/api/debug/state') {
      // Developer aid only: off unless the host opted in, so a release build
      // never serves internal state (state-file path, device list) to whatever
      // can reach loopback.
      if (!this.debug) return sendJson(res, 404, { error: 'not-found' })
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      if (rejectNonRead(req, res)) return
      return sendJson(res, 200, this.state.snapshot())
    }

    if (pathname === '/api/debug/services') {
      // Same developer-only gate as /api/debug/state: a release build must not
      // enumerate Host services (settings sample, terminal backends) either.
      if (!this.debug) return sendJson(res, 404, { error: 'not-found' })
      if (!owner) return sendJson(res, 403, { error: 'owner-only' })
      if (rejectNonRead(req, res)) return
      const names = ['llm', 'terminals', 'terminalController', 'settings', 'settingsController', 'configEditor', 'fs', 'workingDirectory', 'agents', 'sessions', 'shell', 'subprocess', 'jobs', 'tools', 'commands', 'ptcRuntime', 'sandbox', 'bash', 'pwsh']
      const present = names.filter((name) => Boolean(this.ctx.get(name)))
      let settingsSample = null
      try {
        const rows = this.ctx.get('settings')?.describe?.({ redactSecrets: true }) || []
        settingsSample = {
          count: rows.length,
          first: rows[0] ? { ns: rows[0].ns, revision: rows[0].revision, schema: rows[0].schema, value: rows[0].value } : null,
        }
      } catch (error) {
        settingsSample = { error: String(error?.message || error) }
      }
      let terminalInfo = null
      try {
        const terminals = this.ctx.get('terminals')
        terminalInfo = terminals ? { backends: terminals.listBackends?.() ?? null, keys: Object.getOwnPropertyNames(Object.getPrototypeOf(terminals)) } : null
      } catch (error) {
        terminalInfo = { error: String(error?.message || error) }
      }
      return sendJson(res, 200, { present, settingsSample, terminalInfo })
    }

    if (pathname === '/api/bootstrap') {
      if (rejectNonRead(req, res)) return
      return this.#bootstrap(res)
    }

    // ---- workspace files ------------------------------------------------
    if (pathname === '/api/files' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.listFiles(url.searchParams.get('session') || '', url.searchParams.get('path') || ''))
    }
    if (pathname === '/api/files/read' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.readFile(url.searchParams.get('session') || '', url.searchParams.get('path') || ''))
    }

    // ---- command runs (portable "terminal") -----------------------------
    if (pathname === '/api/runs' && req.method === 'GET') {
      return sendJson(res, 200, this.dsh.listRuns(url.searchParams.get('session') || ''))
    }
    if (pathname === '/api/runs' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.runCommand(body.session, body.command))
    }
    const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(?:\/(kill))?$/)
    if (runMatch) {
      const id = decodeURIComponent(runMatch[1])
      if (runMatch[2] === 'kill') {
        if (rejectNonPost(req, res)) return
        return sendJson(res, 200, await this.dsh.killRun(id))
      }
      if (rejectNonRead(req, res)) return
      return sendJson(res, 200, this.dsh.readRun(id, url.searchParams.get('cursor') || 0))
    }

    // ---- raw terminal transport (xterm.js on the phone) ------------------
    if (pathname === '/api/term/open' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.ptyOpen(body.session, body))
    }
    const termMatch = pathname.match(/^\/api\/term\/([^/]+)\/(stream|input|resize|close)$/)
    if (termMatch) {
      const sessionId = decodeURIComponent(termMatch[1])
      const action = termMatch[2]
      if (action === 'stream') {
        if (rejectNonRead(req, res)) return
        return this.#termStream(req, res, sessionId, url)
      }
      if (rejectNonPost(req, res)) return
      const body = await readJson(req)
      if (action === 'input') return sendJson(res, 200, await this.dsh.termWrite(sessionId, body.data))
      if (action === 'resize') return sendJson(res, 200, await this.dsh.ptyResize(sessionId, body.cols, body.rows))
      if (action === 'close') return sendJson(res, 200, await this.dsh.ptyKill(sessionId))
    }

    // ---- real PTY -------------------------------------------------------
    if (pathname === '/api/pty' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.ptyOpen(body.session, body))
    }
    if (pathname === '/api/pty' && req.method === 'GET') {
      return sendJson(res, 200, this.dsh.ptyStatus(url.searchParams.get('session') || ''))
    }
    const ptyMatch = pathname.match(/^\/api\/pty\/([^/]+)(?:\/(input|resize|kill))?$/)
    if (ptyMatch) {
      const sessionId = decodeURIComponent(ptyMatch[1])
      const action = ptyMatch[2] || ''
      if (!action) {
        if (rejectNonRead(req, res)) return
        return sendJson(res, 200, this.dsh.ptyRead(sessionId, url.searchParams.get('cursor') || 0))
      }
      if (rejectNonPost(req, res)) return
      const body = await readJson(req)
      if (action === 'input') return sendJson(res, 200, await this.dsh.ptyInput(sessionId, body.text))
      if (action === 'resize') return sendJson(res, 200, await this.dsh.ptyResize(sessionId, body.cols, body.rows))
      if (action === 'kill') return sendJson(res, 200, await this.dsh.ptyKill(sessionId))
    }

    // ---- goal + schedules ----------------------------------------------
    if (pathname === '/api/goal' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.goal(url.searchParams.get('session') || ''))
    }
    const goalMatch = pathname.match(/^\/api\/goal\/(pause|resume|complete|clear)$/)
    if (goalMatch && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.goalAction(body.session, goalMatch[1]))
    }
    if (pathname === '/api/schedules' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.schedules())
    }
    if (pathname === '/api/schedules' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.createSchedule(body.session, body))
    }
    if (pathname === '/api/schedules/delete' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.deleteSchedule(body.session, body.id))
    }

    // ---- providers (Settings → Models → add provider) -------------------
    if (pathname === '/api/providers' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.providers())
    }
    if (pathname === '/api/providers' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.addProvider(body))
    }
    if (pathname === '/api/providers/delete' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.removeProvider(body.route))
    }
    if (pathname === '/api/providers/key' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.setProviderKey(body.route, body.apiKey))
    }
    if (pathname === '/api/providers/update' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.updateProvider(body))
    }
    if (pathname === '/api/providers/discover' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.discoverModels(body))
    }

    // ---- settings -------------------------------------------------------
    if (pathname === '/api/settings' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.settings())
    }
    const settingsMatch = pathname.match(/^\/api\/settings\/(.+)$/)
    if (settingsMatch && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.updateSettings(decodeURIComponent(settingsMatch[1]), body.patch || {}, body.revision))
    }

    if (pathname === '/api/sessions' && req.method === 'GET') {
      // Metadata only (no rows): the archived set lets the phone mirror the
      // desktop's hidden-archive behaviour between full bootstraps.
      return sendJson(res, 200, { archivedSessionIds: await this.dsh.archivedIds() })
    }

    if (pathname === '/api/sessions' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.createSession(body))
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/([a-z]+)(?:\/([\w-]+))?)?$/)
    if (sessionMatch) {
      const sessionId = sessionMatch[1]
      const action = sessionMatch[2] || ''
      if (!action && req.method === 'GET') return sendJson(res, 200, await this.dsh.sessionPage(sessionId, url))

      if (action === 'prompt') {
        if (rejectNonPost(req, res)) return
        const body = await readJson(req)
        return sendJson(res, 200, await this.dsh.prompt(sessionId, body))
      }
      // Raw bytes, not JSON: base64-in-JSON would hit the 2,000,000-character
      // readJson cap long before a normal document does. The page uploads each
      // file here first, then references the returned receipt from /prompt.
      if (action === 'file' && req.method === 'POST') {
        const name = String(url.searchParams.get('name') || 'file').slice(0, 200)
        const bytes = await readBinary(req, FILE_UPLOAD_LIMIT)
        if (bytes == null) return sendJson(res, 413, { error: 'file-too-large', limit: FILE_UPLOAD_LIMIT })
        if (bytes.length === 0) return sendJson(res, 400, { error: 'empty-file' })
        return sendJson(res, 200, await this.dsh.uploadFile(sessionId, {
          name,
          data: bytes.toString('base64'),
        }))
      }
      if (action === 'queue' && req.method === 'POST' && sessionMatch[3]) {
        // sessionMatch[3] is the queued item id: edit / remove / steer, matching
        // the desktop queue dock's session.updateQueue RPC.
        const body = await readJson(req)
        return sendJson(res, 200, await this.dsh.updateQueue(sessionId, sessionMatch[3], body))
      }
      if (action === 'cancel') {
        if (rejectNonPost(req, res)) return
        return sendJson(res, 200, await this.dsh.cancel(sessionId))
      }
      if (action === 'rename') {
        if (rejectNonPost(req, res)) return
        const body = await readJson(req)
        return sendJson(res, 200, await this.dsh.rename(sessionId, body.title))
      }
      if (action === 'model') {
        if (req.method === 'GET') {
          // Authoritative current selection for the phone header; cold summaries
          // carry no projection, so the UI would otherwise fall back to the
          // global default and show a stale model.
          return sendJson(res, 200, { selection: await this.dsh.modelSelection(sessionId) })
        }
        if (rejectNonPost(req, res)) return
        const body = await readJson(req)
        return sendJson(res, 200, await this.dsh.selectModel(sessionId, body))
      }
      if (action === 'history' && req.method === 'GET') {
        // Backwards pagination for "load earlier": the phone passes the opening
        // cursor plus the seq its window starts at.
        return sendJson(res, 200, await this.dsh.older(sessionId, {
          through: url.searchParams.get('through'),
          before: url.searchParams.get('before'),
          limit: url.searchParams.get('limit'),
        }))
      }
      if (action === 'preset') {
        if (rejectNonPost(req, res)) return
        const body = await readJson(req)
        return sendJson(res, 200, await this.dsh.selectPreset(sessionId, body.preset))
      }
      if (action === 'permission') {
        if (rejectNonPost(req, res)) return
        const body = await readJson(req)
        return sendJson(res, 200, await this.dsh.setPermission(sessionId, body.preset))
      }
      if (action === 'archive') {
        if (rejectNonPost(req, res)) return
        return sendJson(res, 200, await this.dsh.archiveSession(sessionId))
      }
      if (action === 'stream') {
        if (rejectNonRead(req, res)) return
        return this.#stream(req, res, sessionId, url)
      }
    }

    if (pathname === '/api/plugins' && req.method === 'GET') {
      return sendJson(res, 200, { items: await this.dsh.plugins() })
    }
    const pluginToggle = pathname.match(/^\/api\/plugins\/(.+)\/toggle$/)
    if (pluginToggle && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, await this.dsh.setPlugin(decodeURIComponent(pluginToggle[1]), body.enabled))
    }
    if (pathname === '/api/permissions' && req.method === 'GET') {
      return sendJson(res, 200, await this.dsh.permissionCatalog())
    }

    if (pathname === '/api/approvals/arm' && req.method === 'POST') {      const body = await readJson(req)
      return sendJson(res, 200, this.approvals.arm(Number(body.minutes) || 10, Boolean(body.force)))
    }
    if (pathname === '/api/approvals') {
      if (rejectNonRead(req, res)) return
      return sendJson(res, 200, this.approvals.snapshot())
    }
    const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/)
    if (approvalMatch && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, { answered: this.approvals.answer(approvalMatch[1], body.decision) })
    }
    if (pathname === '/api/questions' && req.method === 'GET') {
      return sendJson(res, 200, this.questions.snapshot())
    }
    const questionMatch = pathname.match(/^\/api\/questions\/([^/]+)$/)
    if (questionMatch && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, { answered: this.questions.answer(questionMatch[1], body.answers) })
    }
    // Cheap heartbeat from the phone page while it is on screen; it decides
    // whether a question is answered here or left to the desktop dialog.
    if (pathname === '/api/presence' && req.method === 'POST') {
      this.presenceAt = Date.now()
      return sendJson(res, 200, { ok: true, questions: this.questions.snapshot() })
    }

    return sendJson(res, 404, { error: 'not-found', path: pathname })
  }

  async #bootstrap(res) {
    const [sessions, models, presets, workspaces, permissions, plugins] = await Promise.all([
      this.dsh.listSessions().catch((e) => ({ error: String(e?.message || e) })),
      this.dsh.models().catch((e) => ({ error: String(e?.message || e) })),
      this.dsh.presets().catch((e) => ({ error: String(e?.message || e) })),
      this.dsh.workspaces().catch(() => []),
      this.dsh.permissionCatalog().catch(() => ({ options: [] })),
      this.dsh.plugins().catch(() => []),
    ])
    sendJson(res, 200, {
      server: { id: this.state.serverId, name: this.state.name, urls: this.urls() },
      sessions,
      models,
      presets,
      workspaces,
      permissions,
      plugins,
      approvals: this.approvals.snapshot(),
      questions: this.questions.snapshot(),
    })
  }

  #static(res, file) {
    const target = path.join(WEB_DIR, file)
    if (!target.startsWith(WEB_DIR)) return sendJson(res, 403, { error: 'forbidden' })
    fs.readFile(target, (error, data) => {
      if (error) return sendJson(res, 404, { error: 'not-found' })
      res.writeHead(200, { 'content-type': MIME[path.extname(target)] || 'application/octet-stream' })
      res.end(data)
    })
  }

  #stream(req, res, sessionId, url) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    })
    res.write(': connected\n\n')

    const send = (event, data) => {
      if (res.writableEnded) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    send('hello', { sessionId, from: url.searchParams.get('from') || null })
    // Replay the current alert state on every stream open. The onChange
    // broadcast only reaches streams that are open *at that moment*: a phone
    // that was backgrounded (WebView suspended, socket dropped) or was sitting
    // on the session list missed the approval event entirely and never saw it
    // after reconnecting, even though the request was still pending.
    send('approvals', this.approvals.snapshot())
    send('questions', this.questions.snapshot())

    const stream = { send, sessionId }
    this.streams.add(stream)

    const from = Number(url.searchParams.get('from'))
    const abort = new AbortController()
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n')
    }, 20_000)

    ;(async () => {
      try {
        for await (const frame of this.dsh.follow(sessionId, Number.isFinite(from) ? from : undefined, abort.signal)) {
          send('frame', frame)
        }
        send('end', {})
      } catch (error) {
        if (!abort.signal.aborted) send('error', { message: String(error?.message || error) })
      } finally {
        clearInterval(keepalive)
        this.streams.delete(stream)
        if (!res.writableEnded) res.end()
      }
    })()

    req.on('close', () => {
      abort.abort()
      clearInterval(keepalive)
      this.streams.delete(stream)
    })
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  const body = JSON.stringify(payload === undefined ? { ok: true } : payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/**
 * Stream one cached mp3 back to the browser.
 *
 * Local patch. A separate helper rather than a branch in `sendJson` because the
 * body is bytes, not a JSON string, and `sendJson` would corrupt it.
 *
 * `no-store` is deliberate: a clip's id is a content hash, so the body can never
 * change under a given URL, but the FILE can be evicted — a stale 304 from the
 * browser would then point at audio that no longer exists.
 *
 * Range requests are not supported. Every clip is a few seconds of speech and
 * the only consumer is `<audio>` playback of the whole thing.
 */
function sendAudio(res, file) {
  if (res.writableEnded) return
  fs.readFile(file, (error, buffer) => {
    if (error) {
      if (!res.writableEnded) sendJson(res, 404, { error: 'not-found' })
      return
    }
    if (res.writableEnded) return
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'content-length': buffer.length,
      'cache-control': 'no-store',
    })
    res.end(buffer)
  })
}

function isPrivateAddress(address) {
  if (!address) return false
  const value = String(address).replace('::ffff:', '')
  if (value === '::1' || value.startsWith('127.')) return true
  const parts = value.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 100 && b >= 64 && b <= 127) return true // Tailscale CGNAT range
  return false
}

function cookie(req, name) {  const header = req.headers.cookie || ''
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return ''
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    let bytes = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      body += chunk
      bytes += chunk.length
      if (bytes > 2_000_000) {
        // Reject rather than destroy the socket: the dispatcher turns this into a
        // real 413 (a destroyed socket leaves the client with a bare reset) and
        // the remaining bytes are drained and discarded.
        settled = true
        const error = new Error('request body too large')
        error.code = 'BODY_TOO_LARGE'
        reject(error)
      }
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      if (!body) return resolve({})
      try {
        resolve(JSON.parse(body))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => {
      if (settled) return
      settled = true
      resolve({})
    })
  })
}

/** Reply 405 unless the route is read with GET/HEAD; true means "already replied". */
function rejectNonRead(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') return false
  sendJson(res, 405, { error: 'method-not-allowed' })
  return true
}

/** Reply 405 unless the route is called with POST; true means "already replied". */
function rejectNonPost(req, res) {
  if (req.method === 'POST') return false
  sendJson(res, 405, { error: 'method-not-allowed' })
  return true
}

/**
 * Raw request body with a hard byte cap. `null` means "over the cap": the rest
 * of the upload is drained and discarded so the socket still ends cleanly.
 */
function readBinary(req, limit) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks)))
    req.on('error', () => resolve(null))
  })
}

/**
 * Local patch: lazy, optional QR encoder for the pairing deep link.
 *
 * `qrcode` is not a declared dependency of this plugin (it happens to sit in the
 * profile's node_modules), so it is resolved at call time and any failure is
 * reported to the panel instead of thrown — the Settings page keeps working and
 * the address/code are still shown as text.
 */
let qrModule
async function loadQr() {
  if (qrModule) return qrModule
  const mod = await import('qrcode')
  qrModule = mod.default && typeof mod.default.toString === 'function' ? mod.default : mod
  if (typeof qrModule.toString !== 'function') throw new Error('qrcode has no toString()')
  return qrModule
}


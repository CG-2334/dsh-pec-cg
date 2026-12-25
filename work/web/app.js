/* dsh-PEC mobile client: talks to the dsh-PEC Host plugin on the PC. */
import { emptyProgress, progressFromSnapshot, applyProgressEvent, applyGoalActivation, composerAction, todoCounts, goalPhaseLabel } from './progress.js'
import { matchModel, isSelectedModel } from './models.js'
import { groupSessionsByWorkspace, toggleWorkspace } from './groups.js'

const app = document.getElementById('app')
const toastEl = document.getElementById('toast')

/* Paint the last-known theme before the first frame. index.html tries to do
 * this inline, but it runs in <head> where document.body does not exist yet, so
 * the attribute is never set and everything flashes white. The pairing screen
 * never reaches the settings endpoint, so without this it stayed light even
 * when the desktop (and the phone) were dark. */
try {
  applyTheme(localStorage.getItem('ccdsh_theme') || 'system', Number(localStorage.getItem('ccdsh_font_size')) || 0)
} catch {
  /* private mode: keep the default theme */
}

/* ------------------------------------------------------------------ theme */

/**
 * Mirror the desktop's appearance: the phone reads DSH's own `ui-theme`
 * settings (light / dark / system plus the text font size), so both screens
 * agree. `system` falls back to the phone's prefers-color-scheme.
 */
function applyTheme(preference, fontSize) {
  const pref = ['light', 'dark', 'system'].includes(preference) ? preference : 'system'
  const dark =
    pref === 'dark' ||
    (pref === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.body.toggleAttribute('data-ds-dark-theme', dark)
  if (fontSize) document.documentElement.style.setProperty('--dsh-content-font-size', `${fontSize}px`)
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', dark ? '#151517' : '#ffffff')
  try {
    localStorage.setItem('ccdsh_theme', pref)
    if (fontSize) localStorage.setItem('ccdsh_font_size', String(fontSize))
  } catch {
    /* private mode */
  }
}

async function syncDesktopTheme() {
  try {
    const settings = await api('/api/settings')
    const namespace = (settings?.namespaces || []).find((row) => row.ns === 'ui-theme')
    if (!namespace) return
    const field = (key) => (namespace.fields || []).find((row) => row.key === key)?.value
    state.theme = field('preference') || 'system'
    state.fontSize = Number(field('fontSize')) || 14
    applyTheme(state.theme, state.fontSize)
  } catch {
    /* cosmetic: never block boot */
  }
}

if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if ((state.theme || 'system') === 'system') applyTheme('system', state.fontSize || 14)
  })
}

const state = {
  token: '',
  server: null,
  sessions: [],
  models: { groups: [], default: null, failures: [] },
  presets: [],
  workspaces: [],
  permissions: { options: [] },
  plugins: [],
  view: 'sessions',
  current: null,
  progress: emptyProgress(),
  tasksExpanded: false,
  statsExpanded: false, // 底部统计条是否展开了轮/步、tok/s、总 tok
  collapsedWorkspaces: [],
  stats: null, // 桌面同款会话统计（轮/步、tok/s、总 tok、缓存命中、上下文）
  inbox: { 'next-turn': [], 'next-step': [] },
  queueEditing: null, // {id, text} 正在编辑的排队消息
  events: [],
  snapshotAt: null,
  turnStartedAt: null,  // start time of the running turn, for the live clock
  cursor: null,        // inclusive log cut from the opening snapshot
  hasMore: false,      // older history available on the host
  preserveScroll: null, // distance from the bottom to keep while prepending
  live: null,
  toolResults: new Map(),
  running: false,
  stream: null,
  approvals: { pending: [], armedUntil: 0 },
  questions: { pending: [] },
  /** Answers typed into the open question card, keyed by question id. */
  questionDrafts: {},
  archivedIds: [],
  filter: '',
  loading: true,
  error: '',
  /** `/api/health` from the desktop gateway (optional capabilities). */
  health: null,
}

/* ------------------------------------------------------------------ utils */

// Surface runtime errors on the phone instead of failing silently.
window.addEventListener('error', (event) => {
  const message = event?.message || 'unknown error'
  try {
    toast('页面出错：' + message, 4000)
  } catch {
    /* ignore */
  }
})
window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason
  if (reason && reason.code === 401) return // the pairing screen handles this
  try {
    toast('请求出错：' + (reason?.message || reason), 3000)
  } catch {
    /* ignore */
  }
})

const el = (tag, props = {}, children = []) => {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key === 'html') node.innerHTML = value
    else if (key === 'onmount') queueMicrotask(() => { try { value(node) } catch { /* ignore */ } })
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value)
    else if (key === 'dataset') Object.assign(node.dataset, value)
    else node.setAttribute(key, value)
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue
    node.append(child.nodeType ? child : document.createTextNode(String(child)))
  }
  return node
}

const svg = (path, size = 20) => {
  const ns = 'http://www.w3.org/2000/svg'
  const node = document.createElementNS(ns, 'svg')
  node.setAttribute('viewBox', '0 0 24 24')
  node.setAttribute('width', size)
  node.setAttribute('height', size)
  node.setAttribute('fill', 'none')
  node.setAttribute('stroke', 'currentColor')
  node.setAttribute('stroke-width', '1.7')
  node.setAttribute('stroke-linecap', 'round')
  node.setAttribute('stroke-linejoin', 'round')
  node.innerHTML = path
  return node
}

const ICON = {
  back: '<path d="M15 18l-6-6 6-6"/>',
  camera: '<path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.2l1.1-1.7h6.4L16.3 6h1.2A2.5 2.5 0 0 1 20 8.5v8A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.3" r="3.4"/>',
  photo: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.4"/><path d="M4.5 17l4.3-4.3a1.6 1.6 0 0 1 2.3 0l2.1 2.1 1.6-1.6a1.6 1.6 0 0 1 2.3 0l2.4 2.4"/>',
  send: '<path d="M4 12l16-8-6 16-3-7-7-1z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  menu: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v4h-4"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>',
  clip: '<path d="M20 11.5l-7.6 7.6a4.5 4.5 0 0 1-6.4-6.4l8-8a3 3 0 0 1 4.3 4.3l-8 8a1.5 1.5 0 0 1-2.1-2.1l7.3-7.3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3"/><path d="M13 15h4"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M15 5.5A2.5 2.5 0 0 0 12.5 3H6a3 3 0 0 0-3 3v6.5A2.5 2.5 0 0 0 5.5 15"/>',
  speaker: '<path d="M4 9.5h3l4.5-3.6v12.2L7 14.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18 6.6a7.4 7.4 0 0 1 0 10.8"/>',
}

function toast(message, ms = 2200) {
  toastEl.textContent = message
  toastEl.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => {
    toastEl.hidden = true
  }, ms)
}

/**
 * Optional desktop-only features (QWEN / WB quota).
 *
 * A release build ships without the local modules behind them; the desktop
 * gateway reports which ones it could load under `/api/health` → `optional`.
 * Only an explicit `false` hides the entry — if the probe has not run yet (or
 * an older gateway has no such flags), everything stays as before.
 */
function featureAvailable(name) {
  const optional = state.health && state.health.optional
  if (!optional || typeof optional !== 'object') return true
  return optional[name] !== false
}

function ago(time) {
  if (!time) return ''
  const seconds = Math.max(1, Math.round((Date.now() - time) / 1000))
  if (seconds < 60) return '刚刚'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(time).toLocaleDateString()
}

/* ------------------------------------------------------------------ auth */

function readToken() {
  try {
    if (window.CCDSH && typeof window.CCDSH.token === 'function') {
      const fromApp = window.CCDSH.token()
      if (fromApp) return fromApp
    }
  } catch {}
  const stored = localStorage.getItem('ccdsh_token') || ''
  if (stored) return stored
  const match = document.cookie.match(/(?:^|;\s*)ccdsh_token=([^;]+)/)
  return match ? decodeURIComponent(match[1]) : ''
}

function rememberToken(token) {
  state.token = token
  try {
    localStorage.setItem('ccdsh_token', token)
    document.cookie = `ccdsh_token=${encodeURIComponent(token)}; path=/; max-age=31536000`
  } catch {}
}

async function api(path, options = {}) {
  const headers = Object.assign({ 'content-type': 'application/json' }, options.headers || {})
  if (state.token) headers.authorization = `Bearer ${state.token}`
  const response = await fetch(path, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  })
  if (response.status === 401) {
    const error = new Error('unauthorized')
    error.code = 401
    throw error
  }
  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!response.ok) {
    const error = new Error((data && (data.message || data.error)) || `HTTP ${response.status}`)
    error.code = response.status
    throw error
  }
  return data
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  state.token = readToken()
  if (!state.token) return renderPairing()

  await syncDesktopTheme()

  try {
    const bootstrap = await api('/api/bootstrap')
    state.server = bootstrap.server
    state.sessions = bootstrap.sessions?.items || []
    state.models = bootstrap.models?.groups ? bootstrap.models : { groups: [], default: null, failures: [] }
    state.presets = Array.isArray(bootstrap.presets) ? bootstrap.presets : []
    state.workspaces = Array.isArray(bootstrap.workspaces) ? bootstrap.workspaces : []
    state.permissions = bootstrap.permissions || { options: [] }
    state.plugins = Array.isArray(bootstrap.plugins) ? bootstrap.plugins : []
    state.approvals = bootstrap.approvals || { pending: [], armedUntil: 0 }
    state.questions = bootstrap.questions || { pending: [] }
    state.archivedIds = bootstrap.sessions?.archivedSessionIds || state.archivedIds || []
    // Compatibility self-check: the plugin reports which Host capabilities the
    // running DSH still offers, so a Harness update is visible in the UI.
    try {
      state.health = await api('/api/health')
    } catch {
      state.health = null
    }
    state.loading = false
    startPresence()
    const remembered = localStorage.getItem('ccdsh_last_session')
    if (remembered && state.sessions.some((s) => s.id === remembered)) openSession(remembered)
    else render()
  } catch (error) {
    state.loading = false
    if (error.code === 401) {
      localStorage.removeItem('ccdsh_token')
      renderPairing('配对已失效，请重新输入电脑上显示的 6 位配对码')
      return
    }
    renderError(error)
  }
}

/**
 * Tell the gateway the app is on screen. It matters for questions: a request is
 * answered here only while this page is visible, so a phone left idle in a
 * pocket never swallows the dialog that belongs on the desktop.
 */
let presenceTimer = null
function startPresence() {
  if (presenceTimer) return
  const beat = () => {
    if (document.visibilityState !== 'visible') return
    api('/api/presence', { method: 'POST', body: { session: state.current?.id || null } }).catch(() => {
      /* offline; the next beat retries */
    })
  }
  beat()
  presenceTimer = setInterval(beat, 15_000)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') beat()
  })
}

function renderError(error) {
  app.replaceChildren(
    el('div', { class: 'pair' }, [
      el('div', { class: 'pair-card' }, [
        el('div', { class: 'pair-brand' }, [brandMark(), el('span', { class: 'pair-wordmark', text: 'dsh-PEC' })]),
        el('h1', { text: '连不上电脑' }),
        el('p', { class: 'pair-lead', text: String(error?.message || error) }),
        el('div', { class: 'err', role: 'alert', text: '确认电脑上的 DSH 正在运行，且 dsh-PEC 插件已启用。' }),
        el('button', { class: 'btn', onclick: () => location.reload() }, '重试'),
        el(
          'button',
          { class: 'btn ghost', onclick: () => { localStorage.removeItem('ccdsh_token'); location.reload() } },
          '重新配对',
        ),
      ]),
    ]),
  )
}

/* ------------------------------------------------------------------ pairing */

function deviceLabel() {
  try {
    if (window.CCDSH && typeof window.CCDSH.deviceName === 'function') {
      const fromApp = window.CCDSH.deviceName()
      if (fromApp) return fromApp
    }
  } catch {}
  const ua = navigator.userAgent || ''
  const platform = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : '浏览器'
  const browser = /EdgA|Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : ''
  const tag = Math.random().toString(36).slice(2, 6).toUpperCase()
  return [platform, browser].filter(Boolean).join(' · ') + ' ' + tag
}

function renderPairing(message = '') {
  let recoveryMode = false

  const segPair = el('button', {
    class: 'seg-btn on', type: 'button', 'aria-pressed': 'true',
    onclick: () => setMode(false),
  }, '配对码')
  const segRecovery = el('button', {
    class: 'seg-btn', type: 'button', 'aria-pressed': 'false',
    onclick: () => setMode(true),
  }, '恢复码')
  const label = el('label', { for: 'pair-code', text: '配对码' })
  const input = el('input', {
    id: 'pair-code',
    class: 'pair-input',
    placeholder: '电脑上显示的 6 位配对码',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    autocapitalize: 'off',
    spellcheck: 'false',
    maxlength: '6',
    enterkeyhint: 'go',
    onkeydown: (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault()
        submit()
      }
    },
  })
  const hint = el('div', { class: 'pair-hint' })
  const error = el('div', { class: 'err', role: 'alert', text: message })
  const notice = el('div', { class: 'pair-notice', hidden: 'hidden' })
  const lead = el('p', { class: 'pair-lead' })
  const button = el('button', { class: 'btn pair-submit', type: 'button', onclick: () => submit() }, '连接')

  function setMode(next) {
    recoveryMode = next
    segPair.classList.toggle('on', !next)
    segRecovery.classList.toggle('on', next)
    segPair.setAttribute('aria-pressed', String(!next))
    segRecovery.setAttribute('aria-pressed', String(next))
    input.value = ''
    input.classList.toggle('mono', next)
    input.setAttribute('maxlength', next ? '23' : '6')
    input.placeholder = next ? '0000-0000-0000-0000' : '电脑上显示的 6 位配对码'
    input.inputMode = next ? 'text' : 'numeric'
    input.setAttribute('autocomplete', next ? 'off' : 'one-time-code')
    label.textContent = next ? '16 位恢复码' : '6 位配对码'
    lead.textContent = next
      ? '令牌丢了也能回来：输入此前保存的 16 位恢复码，不用再回到电脑前。'
      : '输入电脑上显示的 6 位配对码；也可以直接扫电脑设置面板上的二维码。'
    hint.textContent = next ? '16 位，形如 1234-5678-9012-3456；用一次就会换新。' : '在电脑「设置 → 手机连接」里查看配对码；扫二维码会自动填入。'
    button.textContent = next ? '用恢复码连接' : '连接'
    error.textContent = ''
  }

  function showRecoveryCode(code) {
    // Rotating the recovery code is a one-shot reveal: it cannot be read again
    // after this screen, so offer both a copy button and a way straight in.
    notice.hidden = false
    notice.replaceChildren(
      el('div', { class: 'pair-notice-title', text: '已重新配对' }),
      el('div', { class: 'pair-notice-text', text: '这个新恢复码只显示这一次，请复制或截图保存：' }),
      el('code', { class: 'pair-notice-code', text: code }),
      el('div', { class: 'pair-notice-actions' }, [
        el('button', {
          class: 'chip on', type: 'button',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(code)
              toast('恢复码已复制')
            } catch {
              toast('复制失败，请截图保存')
            }
          },
        }, '复制恢复码'),
        el('button', { class: 'chip', type: 'button', onclick: () => location.reload() }, '进入会话'),
      ]),
    )
  }

  async function submit() {
    if (button.disabled) return
    const code = recoveryMode ? '' : input.value.trim()
    if (!recoveryMode && code && code.length !== 6) {
      error.textContent = '配对码是 6 位数字，请填电脑上显示的配对码。'
      return
    }
    if (recoveryMode && input.value.trim().length < 12) {
      error.textContent = '恢复码格式不对：应为 16 位数字（形如 1234-5678-9012-3456）。'
      return
    }
    button.disabled = true
    error.textContent = ''
    if (!recoveryMode) button.textContent = '连接中…'
    try {
      const result = await api('/api/pair', {
        method: 'POST',
        body: {
          code: recoveryMode ? '' : code,
          recoveryCode: recoveryMode ? input.value.trim() : '',
          name: deviceLabel(),
          platform: (() => {
            try {
              return window.CCDSH?.devicePlatform?.() || navigator.platform || ''
            } catch {
              return navigator.platform || ''
            }
          })(),
          userAgent: navigator.userAgent || '',
        },
      })
      rememberToken(result.token)
      try {
        // Keep the native shell's saved token in sync when pairing happens inside
        // the page (first run, or after the PC revoked this phone).
        window.CCDSH?.saveConnection?.(result.token, result.server?.name || '')
      } catch {}
      if (recoveryMode && result.recoveryCode) {
        showRecoveryCode(result.recoveryCode)
        button.disabled = false
        button.textContent = '用恢复码连接'
        return
      }
      location.reload()
    } catch (e) {
      error.textContent = e.message === 'code-invalid' ? '配对码不对，请在电脑上确认新码' : '配对失败：' + e.message
      button.disabled = false
      button.textContent = recoveryMode ? '用恢复码连接' : '连接'
    }
  }

  app.replaceChildren(
    el('div', { class: 'pair' }, [
      el('div', { class: 'pair-card' }, [
        el('div', { class: 'pair-brand' }, [brandMark(), el('span', { class: 'pair-wordmark', text: 'dsh-PEC' })]),
        el('h1', { text: '配对你的电脑' }),
        lead,
        el('div', { class: 'pair-seg', role: 'group', 'aria-label': '配对方式' }, [segPair, segRecovery]),
        el('div', { class: 'field pair-field' }, [label, input, hint]),
        error,
        notice,
        button,
        el('p', { class: 'pair-foot', text: '配对码在电脑 DSH 的“设置 → 手机连接”里，每 10 分钟自动换一次；也可以扫那里的二维码。' }),
      ]),
    ]),
  )
  setMode(false)
  error.textContent = message
}

/* ------------------------------------------------------------------ shell */

function render() {
  if (state.view === 'chat' && state.current) return renderChat()
  return renderSessions()
}

function topbar(title, subtitle, { back = false, right = [] } = {}) {
  return el('div', { class: 'topbar' }, [
    back
      ? el('button', {
        class: 'icon-btn',
        'aria-label': '返回会话列表',
        onclick: () => { closeStream(); state.view = 'sessions'; state.current = null; render() },
      }, [svg(ICON.back)])
      : el('button', { class: 'icon-btn', 'aria-label': '这台电脑', onclick: () => openSheet(serverSheet) }, [svg(ICON.phone)]),
    el('h1', {}, [title, subtitle ? el('span', { class: 'sub', text: subtitle }) : null]),
    ...right,
  ])
}

/* ------------------------------------------------------------------ sessions */

/**
 * Mirror the desktop's visibility rule (dsh-client-ui-workspace `sessionVisible`):
 * subagent rows and archived rows are hidden, and blank sessions are hidden
 * unless one is the session currently open - the desktop shows at most that one
 * as the "New Session" placeholder. Without this, every never-used session the
 * phone (or the desktop) minted stays visible here as a ghost row the desktop
 * never shows.
 */
function visibleSessions(sessions) {
  const archived = new Set(state.archivedIds || [])
  return sessions.filter((session) => {
    if (session.origin === 'subagent') return false
    if (session.blank && session.id !== state.current?.id) return false
    return !archived.has(String(session.id))
  })
}

function renderSessions() {
  // Leaving the transcript ends its entrance: reopening the same session later
  // should animate again.
  lastChatSessionId = null
  // Removing the focused input does not reliably fire blur, so read the focus
  // before the replace instead of trusting the flag alone.
  const oldSearch = document.querySelector('.search-input')
  const hadSearchFocus = Boolean(state.searchFocus) || document.activeElement === oldSearch
  const searchCaret = hadSearchFocus ? oldSearch?.selectionStart ?? null : null
  const query = state.filter.trim().toLowerCase()
  const sessions = visibleSessions(state.sessions).filter((session) => {
    if (!query) return true
    return (session.title || '') .toLowerCase().includes(query) || (session.cwd || '').toLowerCase().includes(query)
  })
  const hiddenBlanks = state.sessions.filter((session) => session.blank && session.id !== state.current?.id).length

  const searchInput = el('input', {
    class: 'search-input',
    type: 'text',
    placeholder: '搜索会话 / 工作区',
    value: state.filter,
    enterkeyhint: 'search',
    onfocus: () => { state.searchFocus = true },
    onblur: () => { state.searchFocus = false },
    oninput: (event) => {
      state.filter = event.target.value
      // A new query is a new list: start it from the top, but keep the keyboard
      // and the caret alive across the re-render.
      state.listScroll = 0
      renderSessions()
    },
  })

  const list = el('div', {
    class: 'list',
    onscroll: (event) => { state.listScroll = event.target.scrollTop },
  }, [
    ...(state.health && !state.health.ok ? [healthBanner(state.health)] : []),
    el('div', { class: 'search' }, [
      svg(ICON.search, 18),
      searchInput,
      query
        ? el('button', {
          class: 'search-clear',
          type: 'button',
          'aria-label': '清除搜索',
          onclick: () => { state.filter = ''; state.listScroll = 0; renderSessions() },
        }, '×')
        : null,
    ]),
    ...(sessions.length === 0
      ? [el('div', { class: 'empty', text: query ? '没有匹配的会话' : '还没有会话，点右下角新建一个' })]
      : query
        // While searching, a flat list crosses group boundaries.
        ? sessions.map(sessionRow)
        : groupSessionsByWorkspace(sessions, state.workspaces).flatMap((group) => {
            const title = group.workspace?.title || '其他'
            const collapsed = (state.collapsedWorkspaces || []).includes(title)
            return [
              el('button', {
                class: 'ws-group' + (collapsed ? ' collapsed' : ''),
                type: 'button',
                'aria-expanded': String(!collapsed),
                onclick: () => {
                  state.collapsedWorkspaces = toggleWorkspace(state.collapsedWorkspaces, title)
                  renderSessions()
                },
              }, [
                svg(ICON.folder, 16),
                el('span', { class: 'ws-title', text: title }),
                el('span', { class: 'ws-count', text: String(group.sessions.length) }),
                el('span', { class: 'ws-chevron', 'aria-hidden': 'true' }, [svg('<path d="M6 9l6 6 6-6"/>', 16)]),
              ]),
              ...(collapsed ? [] : group.sessions.map(sessionRow)),
            ]
          })),
    ...(hiddenBlanks >= 5
      ? [el('button', {
          class: 'cleanup-link',
          onclick: cleanupBlanks,
        }, `清理 ${hiddenBlanks} 个空会话（从未发过消息，桌面端不显示）`)]
      : []),
  ])

  // Replace, never append: this view re-renders on every keystroke and on the
  // 15s refresh, and appending stacked whole screens on top of each other.
  // A pending approval/question is the one thing that must never be hidden
  // behind a screen: show it on the session list too, not only inside a chat.
  const approval = approvalStrip()
  const questions = questionStrip()
  app.replaceChildren(
    topbar('dsh-PEC', (tunnelActive(state.health) ? '☁ 异地入口开启 · ' : '') + (state.server?.name || '已连接'), {
      right: [
        el('button', { class: 'icon-btn', 'aria-label': '刷新', title: '刷新', onclick: () => boot() }, [svg(ICON.refresh)]),
      ],
    }),
    approval || '',
    questions || '',
    list,
    el('button', { class: 'fab', onclick: newSession }, [svg(ICON.plus, 18), '新会话']),
  )
  app.dataset.shell = 'sessions'
  // Keep the reader's place: the 15s refresh and the collapse toggles used to
  // throw the list back to the top.
  if (state.listScroll) list.scrollTop = state.listScroll
  // A re-render replaces the search field; without this the keyboard closed
  // after every single character.
  if (hadSearchFocus) {
    searchInput.focus({ preventScroll: true })
    const end = searchCaret == null ? searchInput.value.length : Math.min(searchCaret, searchInput.value.length)
    try { searchInput.setSelectionRange(end, end) } catch { /* not selectable */ }
  }
}

/** Text typed into a session but never sent (persisted in localStorage). */
function savedDraft(sessionId) {
  try {
    return (localStorage.getItem(`ccdsh_draft_${draftKey(sessionId)}`) || '').trim()
  } catch {
    return ''
  }
}

/** Shown only when the running DSH is missing something the plugin expects. */
/** Whether a Cloudflare Tunnel entry is currently the active access path. */
function tunnelActive(health) {
  return Boolean(health && health.tunnel && health.tunnel.active)
}

function healthBanner(health) {
  const missing = (health.missing || []).slice(0, 4).join('、')
  return el('div', { class: 'notice warn' }, [
    el('div', { class: 'notice-title', text: '插件与当前 DSH 版本不完全匹配' }),
    el('div', { class: 'notice-body', text: `缺少：${missing || '未知能力'}。相关功能会不可用，其余功能不受影响。更新插件通常即可恢复。` }),
  ])
}

function sessionRow(session) {
  const title = session.title || '未命名会话'
  const draft = savedDraft(session.id)
  return el('div', {
    class: `session${session.running ? ' running' : ''}`,
    role: 'button',
    tabindex: '0',
    onclick: () => openSession(session.id),
    onkeydown: (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      openSession(session.id)
    },
  }, [
    el('div', { class: 'dot' }),
    el('div', { class: 'body' }, [
      el('div', { class: `title${session.title ? '' : ' blank'}`, text: title }),
      el('div', { class: 'meta' }, [
        el('span', { text: ago(session.updatedAt) }),
        session.running ? el('span', { class: 'tag running', text: '运行中' }) : null,
        draft ? el('span', { class: 'tag draft', text: '草稿' }) : null,
      ]),
      draft ? el('div', { class: 'draft-preview', text: draft }) : null,
    ]),
  ])
}

function shortPath(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts.slice(-1)[0] || path
}

/* ------------------------------------------------------------------ chat */

// Only animate the transcript when a different session opens; replaying the
// entrance on every stream frame would make the whole screen flicker.
let lastChatSessionId = null

function renderChat() {
  const session = state.current
  const title = session.title || '未命名会话'
  const meta = [session.running ? '运行中' : '空闲', modelLabel()].filter(Boolean).join(' · ')

  // Until the opening snapshot lands there is nothing truthful to show: paint a
  // quiet loading line instead of an empty transcript, so the session opens
  // directly at the bottom instead of flashing the top of the conversation.
  const body = state.snapshotAt ? chatRows() : [chatLoading()]
  // The old element is about to be replaced; capture the reader's distance from
  // the bottom NOW, because the fresh .chat starts at scrollTop 0 and would
  // otherwise look "at bottom" and let scrollToBottom() yank them down.
  const previousChat = document.getElementById('chat')
  const previousFromBottom = previousChat ? previousChat.scrollHeight - previousChat.scrollTop - previousChat.clientHeight : 0
  const wasReaderScrolledUp = Boolean(previousChat) && previousFromBottom >= 48
  const previousTop = previousChat?.scrollTop ?? null
  const entering = lastChatSessionId !== session.id
  lastChatSessionId = session.id
  const chat = el('div', { class: 'chat' + (entering ? ' enter' : ''), id: 'chat' }, body)
  const approval = approvalStrip()
  const questions = questionStrip()
  const queue = queueDock()
  // Stream frames re-render the whole page. If that rebuild swapped the composer
  // out, the focused <textarea> would leave the document: the phone closes the
  // keyboard and an in-progress IME composition is cancelled — which reads as
  // "输入被新任务/工具调用打断". Keep the live composer node in place and patch
  // only its dynamic parts.
  const liveWrap = app.dataset.shell === 'chat' && app.dataset.session === session.id
    ? app.querySelector(':scope > .composer-wrap')
    : null
  const composer = liveWrap || composerNode()

  const approvalArmed = state.approvals.armedUntil > Date.now()
  const bar = topbar(title, meta, {
    back: true,
    right: [el('button', {
      class: 'icon-btn' + (approvalArmed ? ' notify' : ''),
      'aria-label': approvalArmed ? '会话操作，审批已接管' : '会话操作',
      onclick: () => openSheet(sessionSheet),
    }, [svg(ICON.menu)])],
  })
  if (liveWrap) {
    // Insert the fresh siblings around the surviving composer instead of
    // replacing the whole subtree.
    const fragment = document.createDocumentFragment()
    for (const node of [bar, approval, chat, questions, queue]) {
      if (node) fragment.append(node)
    }
    while (app.firstChild && app.firstChild !== liveWrap) app.removeChild(app.firstChild)
    app.insertBefore(fragment, liveWrap)
    // The composer survives the render, so refresh the values it displays
    // rather than rebuilding the card: goal/todo dock, stats and send button.
    liveWrap.querySelector('#progress-dock')?.replaceWith(progressDock())
    const freshStats = sessionStatsBar()
    const oldStats = liveWrap.querySelector('#stats-bar')
    // Fresh stats may be null (no projection yet) and an old bar may be absent:
    // replaceWith(null) would insert the literal text "null" into the composer.
    if (freshStats && oldStats) oldStats.replaceWith(freshStats)
    else if (freshStats) liveWrap.append(freshStats)
    else if (oldStats) oldStats.remove()
    const field = liveWrap.querySelector('textarea')
    if (field) field.placeholder = session.running ? '继续追加指令…' : '发给电脑上的 DSH…'
    refreshSessionMeta()
  } else {
    app.replaceChildren(
      bar,
      approval || '',
      chat,
      questions || '',
      queue || '',
      composer,
    )
    app.dataset.shell = 'chat'
    app.dataset.session = session.id
  }
  // Decorate before measuring for scroll: the code bars and table hints change
  // the transcript's height.
  decorateRich(chat)
  if (state.preserveScroll != null) {
    // Loading earlier history: hold the reader's place instead of jumping.
    chat.scrollTop = chat.scrollHeight - state.preserveScroll
    state.preserveScroll = null
  } else if (wasReaderScrolledUp) {
    // The reader is somewhere up the transcript (thinking over a long
    // reasoning block). Re-pin their old offset; content appended below never
    // drags the view down, and the jump pill covers returning to the newest.
    chat.scrollTop = Math.min(previousTop ?? 0, Math.max(0, chat.scrollHeight - chat.clientHeight - 1))
  } else {
    scrollToBottom()
  }
  refreshJumpButton()
  // A full re-render replaces the textarea; put the caret back where the user
  // had it. The in-place path above never moves the field, so it is skipped.
  if (!liveWrap && state.composerFocus) {
    const field = app.querySelector('.composer-card textarea')
    if (field) {
      field.focus({ preventScroll: true })
      const end = field.value.length
      try { field.setSelectionRange(end, end) } catch { /* not selectable */ }
    }
  }
  ensureTurnClock()
}

/* A running turn shows a ticking clock; the element is re-created on every
 * render, so the interval only rewrites its text and clears itself once the
 * element is gone. */
let turnClockTimer = null

function ensureTurnClock() {
  const node = document.getElementById('turn-clock')
  if (!node || !state.turnStartedAt) {
    if (turnClockTimer) {
      clearInterval(turnClockTimer)
      turnClockTimer = null
    }
    return
  }
  if (turnClockTimer) return
  turnClockTimer = setInterval(() => {
    const clock = document.getElementById('turn-clock')
    if (!clock || !state.turnStartedAt) {
      clearInterval(turnClockTimer)
      turnClockTimer = null
      return
    }
    clock.textContent = `已用时 ${elapsedLabel(Date.now() - state.turnStartedAt)}`
  }, 1000)
}

function chatRows() {
  const rows = []
  let lastAssistant = null
  let turnStartedAt = null
  let lastAssistantColumn = null
  let turnUsage = null
  // The avatar opens a reply, not every segment of it: a turn that interleaves
  // tool calls should not repeat the blue mark three times on one screen.
  let assistantSeenInTurn = false

  // Pair every tool call with its result up front: a re-render has to show the
  // call's real outcome, not the "running" state it was created with.
  const resultsByCall = new Map()
  let lastTurnEndSeq = null
  for (const event of state.events) {
    if (event?.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId
      if (callId) resultsByCall.set(callId, event)
    }
    if (event?.type === 'turn/end' && event.seq != null) {
      if (lastTurnEndSeq == null || event.seq > lastTurnEndSeq) lastTurnEndSeq = event.seq
    }
  }
  // A call inside a finished turn whose result never arrived (pruned or lost)
  // is not still running; say so instead of a stuck spinner label.
  const silentlyFinished = (callSeq) =>
    callSeq != null && lastTurnEndSeq != null && callSeq < lastTurnEndSeq

  if (state.hasMore && state.events.length) rows.push(loadEarlierRow())

  // A reconnect can hand the same seq twice (live frame plus the following
  // snapshot). Counting a duplicate would inflate that turn's tokens, so the
  // transcript renders every seq at most once.
  const seenSeqs = new Set()

  for (const event of state.events) {
    if (!event || !event.type) continue
    if (event.seq != null) {
      if (seenSeqs.has(event.seq)) continue
      seenSeqs.add(event.seq)
    }
    // Only append-origin surface events belong in the transcript; runtime
    // context and tool-addition rows are model-facing bookkeeping.
    if (event.surfaceOp && event.surfaceOp !== 'append') continue
    if (event.type === 'turn/start') {
      turnStartedAt = event.time || null
      lastAssistantColumn = null
      turnUsage = { tokens: 0, input: 0, cache: 0, cacheWrite: 0 }
      assistantSeenInTurn = false
      continue
    }
    if (event.type === 'user/message') {
      if (event.data?.source?.kind !== 'user') continue
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const text = textOf(event.data?.content)
      const images = content.filter((block) => block?.type === 'image' && block.attachment?.attachmentId)
      const files = content.filter((block) => block?.type === 'file' && block.attachment?.attachmentId)
      if (!text && images.length === 0 && files.length === 0) continue
      rows.push(el('div', { class: 'row user' }, [
        el('div', { class: 'bubble' }, [
          ...images.map((block) => el('img', {
            class: 'msg-image',
            src: `/api/attachments/${encodeURIComponent(block.attachment.attachmentId)}`,
            alt: '图片',
          })),
          ...files.map((block) => el('div', { class: 'bubble-file' }, [
            el('span', { class: 'bubble-file-icon', 'aria-hidden': 'true' }, [svg(ICON.file, 15)]),
            el('span', { class: 'bubble-file-name', text: block.attachment.name || '文件' }),
            el('span', { class: 'bubble-file-size', text: sizeLabel(block.attachment.bytes) }),
          ])),
          text ? el('div', { text }) : null,
        ]),
      ]))
      continue
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message
      const text = textOf(message?.content)
      const reasoning = reasoningOf(message?.content)
      // Token usage rides on each assistant message; the turn's figure is their sum.
      // `tok` follows the desktop's meter exactly: uncached input + cache read +
      // cache write + output (dsh-token-meter's usageTokens). Counting only
      // input+output made a cached conversation look ~100× cheaper than it is.
      if (event.data?.usage) {
        const usage = event.data.usage
        const input = Number(usage.inputTokens) || 0
        const cacheRead = Number(usage.cacheReadTokens) || 0
        const cacheWrite = Number(usage.cacheWriteTokens) || 0
        const output = Number(usage.outputTokens) || 0
        turnUsage = turnUsage || { tokens: 0, input: 0, cache: 0, cacheWrite: 0 }
        turnUsage.tokens += input + cacheRead + cacheWrite + output
        turnUsage.input += input
        turnUsage.cache += cacheRead
        turnUsage.cacheWrite += cacheWrite
      }
      if (!text && !reasoning) continue
      const bubble = el('div', { class: 'bubble' }, [
        reasoning ? reasoningNode(reasoning) : null,
        text ? el('div', { class: 'md' }, [renderMarkdown(text)]) : null,
      ])
      const column = el('div', { class: 'col' }, [bubble, text ? messageActions(text) : null])
      rows.push(el('div', { class: 'row assistant' }, [assistantSeenInTurn ? avatarSpacer() : assistantAvatar(), column]))
      assistantSeenInTurn = true
      lastAssistant = bubble
      lastAssistantColumn = column
      continue
    }
    if (event.type === 'tool/call') {
      rows.push(toolRow(event.data, resultsByCall.get(event.data?.callId), silentlyFinished(event.seq)))
      continue
    }
    if (event.type === 'tool/result') continue
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      rows.push(el('div', { class: 'row note' }, [
        el('div', { class: 'note-pill', text: '本回合出错：' + (event.data.reason.error?.message || '未知错误') }),
      ]))
      continue
    }
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted') {
      rows.push(el('div', { class: 'row note' }, [el('div', { class: 'note-pill', text: '已停止' })]))
    }
    if (event.type === 'turn/end') {
      // Duration, completion time, tokens and cache hit rate sit under the
      // answer they measure. The completion clock is 24-hour so an overnight
      // task's finish time is unambiguous.
      const parts = []
      if (turnStartedAt && event.time && event.time >= turnStartedAt) {
        parts.push(`本轮用时 ${elapsedLabel(event.time - turnStartedAt)}`)
      }
      // The finish clock is 24-hour so an overnight task's end is unambiguous.
      if (event.time) parts.push(`完成于 ${clockLabel(event.time)}`)
      if (turnUsage && turnUsage.tokens > 0) {
        parts.push(`${tokenCount(turnUsage.tokens)} tok`)
        const prompt = turnUsage.input + turnUsage.cache + (turnUsage.cacheWrite || 0)
        const hit = cacheHitLabel(turnUsage.cache, prompt)
        if (hit) parts.push(`缓存命中 ${hit}%`)
      }
      if (parts.length) {
        const meta = el('div', { class: 'turn-meta' }, parts.map((part) =>
          el('span', { class: 'turn-meta-item', text: part })))
        if (lastAssistantColumn) {
          lastAssistantColumn.append(meta)
        } else {
          rows.push(el('div', { class: 'row note' }, [el('div', { class: 'note-pill', text: parts.join(' · ') })]))
        }
      }
      turnStartedAt = null
      lastAssistantColumn = null
      turnUsage = null
      assistantSeenInTurn = false
    }
  }

  // Tool calls already rendered inline; append their result cards in order.
  for (const card of state.toolResults.values()) {
    if (card.parent && !card.parent.isConnected) rows.push(card.parent)
  }

  const liveHasContent = Boolean(state.live && (state.live.text || state.live.reasoning))
  const liveAvatar = assistantSeenInTurn ? avatarSpacer() : assistantAvatar()
  if (liveHasContent) {
    rows.push(
      el('div', { class: 'row assistant' }, [
        liveAvatar,
        el('div', { class: 'bubble', id: 'live-bubble' }, [
          state.live.reasoning ? reasoningNode(state.live.reasoning) : null,
          state.live.text
            ? el('div', {
              id: 'live-text',
              class: 'live-text' + (state.live.streaming ? ' streaming' : ''),
              text: state.live.text,
            })
            : null,
        ]),
      ]),
    )
  } else if (state.current?.running) {
    rows.push(thinkingRow(!assistantSeenInTurn))
  }

  // A turn that is still running gets a live clock under the answer;
  // ensureTurnClock() ticks it.
  if (state.current?.running && state.turnStartedAt) {
    rows.push(
      el('div', { class: 'row' }, [
        el('div', {
          class: 'turn-meta turn-clock',
          id: 'turn-clock',
          text: `已用时 ${elapsedLabel(Date.now() - state.turnStartedAt)}`,
        }),
      ]),
    )
  }

  if (rows.length === 0) rows.push(emptyChat())
  return rows
}

/**
 * Cache hit percentage the way the desktop formats it: start at one decimal and
 * add precision until the number stops rounding up to 100, so a nearly cached
 * prompt never reads as "100.0%" when a few tokens were still uncached.
 */
function cacheHitLabel(cacheRead, prompt) {
  if (!prompt || prompt <= 0) return null
  if (prompt - cacheRead <= 0) return '100'
  for (let places = 1; places <= 4; places += 1) {
    const factor = 10 ** places
    const units = Math.round((cacheRead / prompt) * 100 * factor)
    if (units < 100 * factor) return (units / factor).toFixed(places)
  }
  return '99.9999'
}

/** 812 / 12.4k / 3.9M — compact token counts like the desktop footer. */
function tokenCount(value) {  const n = Number(value) || 0
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(n)
}

/** 24-hour "HH:MM(:SS)" for a wall-clock timestamp; seconds only on odd ones. */
function clockLabel(time) {
  const date = new Date(time)
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    ...(date.getSeconds() ? { second: '2-digit' } : {}),
  })
}

/** "12 秒" / "3 分 05 秒" / "1 小时 02 分" for a turn's wall-clock time. */
function elapsedLabel(milliseconds) {
  const total = Math.max(0, Math.round(milliseconds / 1000))
  const minutes = Math.floor(total / 60)
  const hours = Math.floor(minutes / 60)
  if (hours > 0) return `${hours} 小时 ${String(minutes % 60).padStart(2, '0')} 分`
  if (minutes > 0) return `${minutes} 分 ${String(total % 60).padStart(2, '0')} 秒`
  return `${total} 秒`
}

/** Copy / read-aloud under an answer, like the desktop transcript's actions. */
function messageActions(text) {
  const actions = []
  actions.push(
    el('button', {
      class: 'msg-act',
      title: '复制',
      'aria-label': '复制这条回复',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(text)
          toast('已复制')
        } catch {
          toast('这台设备不允许剪贴板')
        }
      },
    }, [svg(ICON.copy, 17)]),
  )
  if (typeof window.speechSynthesis === 'object') {
    actions.push(
      el('button', {
        class: 'msg-act',
        title: '朗读',
        'aria-label': '朗读这条回复',
        onclick: () => {
          try {
            window.speechSynthesis.cancel()
            const utterance = new SpeechSynthesisUtterance(text)
            utterance.lang = 'zh-CN'
            window.speechSynthesis.speak(utterance)
          } catch {
            toast('这台设备没有朗读能力')
          }
        },
      }, [svg(ICON.speaker, 17)]),
    )
  }
  return el('div', { class: 'msg-actions' }, actions)
}

/** Put text into the composer without sending it (suggestion chips). */
function fillComposer(text) {
  const field = document.querySelector('.composer-card textarea')
  if (!field) return
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.focus({ preventScroll: true })
  const end = field.value.length
  try { field.setSelectionRange(end, end) } catch { /* not selectable */ }
}

/** Empty transcript: brand mark, greeting, and the way to start. */
function emptyChat() {
  const suggestions = [
    ['看看工作区', '看一下这个工作区的文件结构，告诉我它是做什么的'],
    ['排查个问题', '帮我排查一个问题：'],
    ['写个小脚本', '帮我写一个小脚本：'],
  ]
  return el('div', { class: 'chat-empty' }, [
    brandMark('home-mark'),
    el('div', { class: 'empty-title', text: '你好，我是 dsh-PEC' }),
    el('div', { class: 'empty-sub', text: '消息会发到电脑上这个会话，模型和权限都按你选好的来。' }),
    el('div', { class: 'empty-chips' }, suggestions.map(([label, prompt]) =>
      el('button', { class: 'empty-chip', type: 'button', onclick: () => fillComposer(prompt) }, [label]))),
  ])
}

/** Backwards pagination: the pill above the oldest loaded turn. */
function loadEarlierRow() {
  return el('div', { class: 'row load-earlier' }, [
    el('button', { class: 'load-earlier-btn', id: 'load-earlier', onclick: loadEarlier }, '加载更早'),
  ])
}

/** Oldest durable seq currently rendered. */
function earliestSeq() {
  let min = null
  for (const event of state.events) {
    if (event?.seq == null) continue
    if (min == null || event.seq < min) min = event.seq
  }
  return min
}

async function loadEarlier() {
  const button = document.getElementById('load-earlier')
  const id = state.current?.id
  const before = earliestSeq()
  if (!button || button.disabled || !id || !state.cursor || before == null) return
  button.disabled = true
  button.textContent = '加载中…'
  const chat = document.getElementById('chat')
  const fromBottom = chat ? chat.scrollHeight - chat.scrollTop : 0
  try {
    const page = await api(
      `/api/sessions/${encodeURIComponent(id)}/history?through=${encodeURIComponent(state.cursor)}&before=${encodeURIComponent(before)}&limit=30`,
    )
    const known = new Set(state.events.map((event) => event.seq))
    const older = (page.records || [])
      .map((record) => record.event)
      .filter((event) => event && !known.has(event.seq))
    state.hasMore = Boolean(page.hasMore)
    if (older.length) {
      state.events = [...older, ...state.events]
      state.preserveScroll = fromBottom
      render()
    } else {
      render()
      toast(state.hasMore ? '没有更多更早的消息了' : '已经到对话开头')
    }
  } catch (error) {
    button.disabled = false
    button.textContent = '加载更早'
    toast('加载失败：' + error.message)
  }
}

/** Shown between opening a session and its first snapshot frame. */
function chatLoading() {
  return el('div', { class: 'chat-loading' }, [
    el('div', { class: 'spinner' }),
    el('div', { text: '正在读取会话…' }),
  ])
}

/** Inline brand mark, so the empty state never waits on a network asset. */
function brandMark(extraClass = '') {
  const ns = 'http://www.w3.org/2000/svg'
  const node = document.createElementNS(ns, 'svg')
  node.setAttribute('viewBox', '0 0 64 64')
  node.setAttribute('width', '64')
  node.setAttribute('height', '64')
  node.setAttribute('class', 'empty-mark' + (extraClass ? ' ' + extraClass : ''))
  node.innerHTML =
    '<defs><linearGradient id="ccdsh-mark" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#426efe"/><stop offset="1" stop-color="#1d4ed8"/></linearGradient></defs>' +
    '<rect x="2" y="2" width="60" height="60" rx="17" fill="url(#ccdsh-mark)"/>' +
    '<path d="M21 24.5l7.5 7.5-7.5 7.5" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M34.5 40.5h9" stroke="#fff" stroke-width="4" stroke-linecap="round"/>'
  return node
}

/** Small brand avatar that opens each answer, like the app's transcript. */
function assistantAvatar() {
  return el('div', { class: 'assistant-avatar', 'aria-hidden': 'true' }, [brandMark()])
}

/** Same indent, no mark: continuation segments of a reply already introduced. */
function avatarSpacer() {
  return el('div', { class: 'assistant-avatar spacer', 'aria-hidden': 'true' })
}

/** Bouncing dots while a turn is running but nothing has streamed yet. */
function thinkingRow(withAvatar = true) {
  return el('div', { class: 'row assistant', id: 'thinking-row' }, [
    withAvatar ? assistantAvatar() : avatarSpacer(),
    el('div', { class: 'col' }, [
      el('div', { class: 'bubble thinking' }, [
        el('span', { class: 'thinking-dots', 'aria-hidden': 'true' }, [el('i'), el('i'), el('i')]),
        el('span', { class: 'thinking-label', text: '正在思考…' }),
      ]),
    ]),
  ])
}

function reasoningNode(text) {
  return el('details', { class: 'reasoning' }, [
    el('summary', { text: `思考过程 · ${text.length} 字` }),
    el('div', { text }),
  ])
}

function toolRow(data, result, ended) {
  const name = data?.name || 'tool'
  let args = data?.arguments || ''
  try {
    args = JSON.stringify(JSON.parse(args), null, 1)
  } catch {}
  const failed = Boolean(result?.data?.error) || Boolean(result?.data?.message?.isError)
  const finished = Boolean(result) || Boolean(ended)
  const status = el('span', {
    class: `tool-status${result ? (failed ? ' err' : ' ok') : ''}`,
    text: result ? (failed ? '失败' : '完成') : (ended ? '已结束' : '运行中'),
  })
  // Finished calls show their output instead of the arguments.
  const output = finished
    ? (textOf(result?.data?.message?.content) || String(result?.data?.error?.reason || ''))
    : ''
  const body = el('div', { class: 'tool-body', text: (finished && output ? (failed ? '错误：' : '') + output : args).slice(0, 6000) })
  // Collapsed like the desktop transcript; open while the call is running.
  const card = el('details', {
    class: 'tool',
    ...(finished ? {} : { open: 'open' }),
    dataset: { callId: data?.callId || '' },
  }, [
    el('summary', { class: 'tool-head' }, [el('span', { class: 'tool-name', text: name }), status]),
    body,
  ])
  if (data?.callId) state.toolResults.get(data.callId)?.node?.remove()
  return card
}

function attachToolResult(data) {
  const callId = data?.message?.toolCallId
  const card = document.querySelector(`.tool[data-call-id="${CSS.escape(callId || '')}"]`)
  if (!card) return
  const status = card.querySelector('.tool-status')
  const body = card.querySelector('.tool-body')
  const failed = Boolean(data?.error) || Boolean(data?.message?.isError)
  if (status) {
    status.textContent = failed ? '失败' : '完成'
    status.className = 'tool-status ' + (failed ? 'err' : 'ok')
  }
  if (body) {
    const text = textOf(data?.message?.content) || String(data?.error?.reason || '')
    if (text) {
      body.textContent = (failed ? '错误：' : '') + text.slice(0, 6000)
      body.style.maxHeight = failed ? '260px' : '160px'
    }
  }
  // Finished calls fold away; the user can still open one to read the output.
  if (card.tagName === 'DETAILS') card.removeAttribute('open')
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && (block.type === 'text' || typeof block.text === 'string') && block.type !== 'reasoning')
    .map((block) => block.text || '')
    .join('\n')
}

/* ------------------------------------------------------------ markdown-lite */

/**
 * Answers arrive as Markdown. Rendering it keeps the transcript readable the
 * way the desktop shows it; everything is built from text nodes, so model
 * output can never inject markup.
 */
function renderMarkdown(text) {
  const frag = document.createDocumentFragment()
  const lines = String(text || '').split('\n')
  let block = null          // open paragraph / list / code element
  let code = null           // open <pre> while inside a fence
  let list = null

  const closeBlock = () => { block = null }
  const closeList = () => { list = null }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = raw.replace(/\s+$/, '')

    if (code) {
      if (/^```/.test(line.trim())) {
        frag.append(code)
        code = null
      } else {
        code.textContent += (code.textContent ? '\n' : '') + raw
      }
      continue
    }

    const fence = /^```(\w*)/.exec(line.trim())
    if (fence) {
      closeBlock(); closeList()
      code = el('pre', { class: 'md-code' })
      if (fence[1]) code.dataset.lang = fence[1]
      continue
    }

    if (!line.trim()) { closeBlock(); closeList(); continue }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      closeBlock(); closeList()
      frag.append(el(`h${Math.min(4, heading[1].length + 2)}`, { class: 'md-h' }, [inlineMarkdown(heading[2])]))
      continue
    }

/* --- GFM table support (injected) --- */
    // GFM table: header row, delimiter row, then data rows with no blank line
    // between them. Checked before bullets and paragraphs so pipe syntax never
    // leaks into the transcript as loose text.
    if (line.indexOf('|') !== -1) {
      const table = tryParseTable(lines, i)
      if (table) {
        closeBlock(); closeList()
        frag.append(table.node)
        i = table.end
        continue
      }
    }

    const bullet = /^[-*]\s+(.*)$/.exec(line)
    if (bullet) {
      closeBlock()
      if (!list) { list = el('ul', { class: 'md-list' }); frag.append(list) }
      list.append(el('li', {}, [inlineMarkdown(bullet[1])]))
      continue
    }

    const ordered = /^\d+[.)]\s+(.*)$/.exec(line)
    if (ordered) {
      closeBlock()
      if (!list) { list = el('ol', { class: 'md-list' }); frag.append(list) }
      list.append(el('li', {}, [inlineMarkdown(ordered[1])]))
      continue
    }

    closeList()
    if (!block) { block = el('p', { class: 'md-p' }); frag.append(block) }
    if (block.childNodes.length) block.append(el('br'))
    block.append(inlineMarkdown(line))
  }

  if (code) frag.append(code)
  return frag
}

/* --- GFM table support (injected) --- */

/**
 * Split one GFM table row into trimmed cells.
 *
 * A row is `| a | b |` with optional leading and trailing pipes. An escaped
 * \| is a literal pipe inside the cell and never a delimiter (GFM extension).
 * Split by hand instead of String#split so the escape survives.
 * @param {string} line - raw source line.
 * @returns {string[]} trimmed cell texts.
 */
function splitTableRow(line) {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1)
  const cells = []
  let cell = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && text[i + 1] === '|') {
      cell += '|'
      i++
      continue
    }
    if (ch === '|') {
      cells.push(cell)
      cell = ''
      continue
    }
    cell += ch
  }
  cells.push(cell)
  return cells.map((value) => value.trim())
}

/**
 * Parse a GFM delimiter row into per-column alignment.
 *
 * Every cell must match `:?-+:?`; the colons select the alignment. Returns null
 * for anything else, which is what keeps a pipe-containing paragraph a paragraph.
 * @param {string} line - candidate delimiter row.
 * @returns {Array<'left'|'right'|'center'|null>|null} alignment per column.
 */
function parseTableDelimiter(line) {
  if (!/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line)) return null
  const cells = splitTableRow(line)
  if (cells.length === 0) return null
  const align = []
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    align.push(left && right ? 'center' : left ? 'left' : right ? 'right' : null)
  }
  return align
}

/**
 * Read one complete GFM table starting at `lines[index]`.
 *
 * Needs a header row containing a pipe, a delimiter row of the same column count
 * directly below it, and at least one data row. Data rows may carry fewer or more
 * cells than the header: extras are dropped and missing ones become empty, which
 * is marked's tolerant behaviour.
 * @param {string[]} lines - all source lines.
 * @param {number} index - index of the candidate header row.
 * @returns {{node: HTMLElement, end: number}|null} wrapper element and the last
 *   consumed line index, or null when this is not a table.
 */
function tryParseTable(lines, index) {
  const headerLine = lines[index]
  if (!headerLine || headerLine.indexOf('|') === -1) return null
  if (index + 1 >= lines.length) return null

  const align = parseTableDelimiter(lines[index + 1])
  if (!align) return null

  const headerCells = splitTableRow(headerLine)
  if (headerCells.length !== align.length) return null
  if (headerCells.length === 0) return null

  const body = []
  let cursor = index + 2
  while (cursor < lines.length) {
    const candidate = lines[cursor]
    if (!candidate || !candidate.trim()) break
    if (candidate.indexOf('|') === -1) break
    // A second delimiter row closes this table and may open the next one.
    if (parseTableDelimiter(candidate)) break
    body.push(splitTableRow(candidate))
    cursor++
  }
  if (body.length === 0) return null

  const table = el('table', { class: 'md-table' })
  const headRow = el('tr')
  headerCells.forEach((cellText, column) => {
    const attrs = { class: 'md-th' }
    if (align[column]) attrs.style = 'text-align:' + align[column]
    headRow.append(el('th', attrs, [inlineMarkdown(cellText)]))
  })
  const thead = el('thead', {}, [headRow])
  table.append(thead)

  const tbody = el('tbody')
  for (const cells of body) {
    const row = el('tr')
    for (let column = 0; column < headerCells.length; column++) {
      const attrs = { class: 'md-td' }
      if (align[column]) attrs.style = 'text-align:' + align[column]
      const value = cells[column] === undefined ? '' : cells[column]
      row.append(el('td', attrs, [inlineMarkdown(value)]))
    }
    tbody.append(row)
  }
  table.append(tbody)

  // Wrapped so a wide table scrolls horizontally instead of widening the bubble.
  const wrap = el('div', { class: 'md-table-wrap' }, [table])
  // The hint is a sibling of the scroller, so it never covers a cell; the
  // decoration pass below reveals it only when the table really overflows.
  const hint = el('div', { class: 'md-table-hint', text: '左右滑动看完整表格', hidden: 'hidden' })
  const group = document.createDocumentFragment()
  group.append(hint, wrap)
  return { node: group, end: cursor - 1 }
}

/**
 * Post-render pass for content that needs layout to know whether it overflows:
 * wide tables get a swipe hint and edge shading, code blocks get a copy bar.
 * Elements are rebuilt on every transcript render, so this runs per render.
 */
function decorateRich(root) {
  for (const wrap of root.querySelectorAll('.md-table-wrap')) {
    if (wrap.dataset.decorated === '1') continue
    wrap.dataset.decorated = '1'
    const hint = wrap.previousElementSibling?.classList?.contains('md-table-hint') ? wrap.previousElementSibling : null
    const update = () => {
      const scrollable = wrap.scrollWidth - wrap.clientWidth > 2
      if (hint) hint.hidden = !scrollable
      wrap.classList.toggle('is-scrollable', scrollable)
      wrap.classList.toggle('at-start', wrap.scrollLeft <= 2)
      wrap.classList.toggle('at-end', wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 2)
    }
    wrap.addEventListener('scroll', update, { passive: true })
    if (window.ResizeObserver) new ResizeObserver(update).observe(wrap)
    update()
  }
  for (const pre of root.querySelectorAll('pre.md-code')) {
    if (pre.dataset.decorated === '1') continue
    pre.dataset.decorated = '1'
    const wrap = el('div', { class: 'md-code-wrap' })
    wrap.append(
      el('div', { class: 'md-code-bar' }, [
        el('span', { class: 'md-code-lang', text: pre.dataset.lang || '代码' }),
        el('button', {
          class: 'md-code-copy',
          type: 'button',
          'aria-label': '复制代码',
          onclick: async (event) => {
            const button = event.currentTarget
            try {
              await navigator.clipboard.writeText(pre.textContent)
              button.textContent = '已复制'
              button.classList.add('done')
              setTimeout(() => {
                if (!button.isConnected) return
                button.textContent = '复制'
                button.classList.remove('done')
              }, 1400)
            } catch {
              toast('这台设备不允许剪贴板')
            }
          },
        }, '复制'),
      ]),
    )
    pre.replaceWith(wrap)
    wrap.append(pre)
    // Long lines scroll inside the block; the header says so.
    const measure = () => wrap.classList.toggle('is-scrollable', pre.scrollWidth - pre.clientWidth > 2)
    pre.addEventListener('scroll', measure, { passive: true })
    if (window.ResizeObserver) new ResizeObserver(measure).observe(pre)
    measure()
  }
}

/** `code`, **bold** and bare links, built from text nodes only. */
function inlineMarkdown(text) {
  const frag = document.createDocumentFragment()
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(https?:\/\/[^\s)]+)/g
  let last = 0
  let match
  while ((match = pattern.exec(text))) {
    if (match.index > last) frag.append(document.createTextNode(text.slice(last, match.index)))
    const token = match[0]
    if (token.startsWith('`')) frag.append(el('code', { text: token.slice(1, -1) }))
    else if (token.startsWith('**')) frag.append(el('strong', { text: token.slice(2, -2) }))
    else frag.append(el('a', { href: token, target: '_blank', rel: 'noreferrer', text: token }))
    last = match.index + token.length
  }
  if (last < text.length) frag.append(document.createTextNode(text.slice(last)))
  return frag
}

function reasoningOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'reasoning')
    .map((block) => block.text || '')
    .join('\n')
}

/* ------------------------------------------------------------- composer draft */

/**
 * Unsent text and picked images belong to the session, not to the DOM node:
 * the transcript re-renders on every event, and leaving the chat must not throw
 * away what was typed. Text also survives a reload through localStorage.
 */
const DRAFTS = new Map()

function draftKey(sessionId) {
  return sessionId || 'new'
}

function draftFor(sessionId) {
  const key = draftKey(sessionId)
  let draft = DRAFTS.get(key)
  if (!draft) {
    draft = { text: '', images: [], files: [] }
    try {
      draft.text = localStorage.getItem(`ccdsh_draft_${key}`) || ''
    } catch { /* private mode */ }
    DRAFTS.set(key, draft)
  }
  return draft
}

function saveDraftText(sessionId, text) {
  const draft = draftFor(sessionId)
  draft.text = text
  try {
    if (text) localStorage.setItem(`ccdsh_draft_${draftKey(sessionId)}`, text)
    else localStorage.removeItem(`ccdsh_draft_${draftKey(sessionId)}`)
  } catch { /* private mode */ }
}

function clearDraft(sessionId) {
  const draft = draftFor(sessionId)
  draft.text = ''
  releaseImages(draft.images)
  draft.images = []
  draft.files = []
  try {
    localStorage.removeItem(`ccdsh_draft_${draftKey(sessionId)}`)
  } catch { /* private mode */ }
}

/* ------------------------------------------------------------ image intake */

/**
 * Pictures picked on the phone are big (3–5 MB per camera shot) while the
 * gateway refuses any request body over 2,000,000 characters, and the prompt
 * carries images as base64 inside JSON. So every picture is decoded, scaled to
 * a phone-sized long edge and re-encoded before it ever reaches the draft:
 * the old "must be under 4 MB" check never protected the wire, it only looked
 * like it did.
 */
const IMAGE = {
  maxCount: 4,
  maxSide: 1600,
  minSide: 1080,
  quality: 0.82,
  minQuality: 0.52,
  maxBytes: 700 * 1024,
  /** Base64 characters for all pictures of one message (gateway cap is 2M). */
  maxPayloadChars: 1_800_000,
}

/** Blob URLs held by the composer; released when a picture leaves the draft. */
function releaseImages(images) {
  for (const item of images || []) {
    if (item && item.preview && item.preview.startsWith('blob:')) {
      try { URL.revokeObjectURL(item.preview) } catch { /* already gone */ }
    }
  }
}

/* A file input fires no event when the picker is cancelled, and a camera app
 * the user denied permission to comes back the same way. Watch the page leave
 * and return without a change event, then say what happened instead of leaving
 * the tap silently dead. */
let pickPending = null
let pickLeftAt = 0
function notePick(source) {
  pickPending = { source, at: Date.now() }
  pickLeftAt = 0
}
function pickSettled() {
  pickPending = null
  pickLeftAt = 0
}
window.addEventListener('blur', () => {
  if (pickPending) pickLeftAt = Date.now()
})
window.addEventListener('focus', () => {
  if (!pickPending) return
  const left = pickLeftAt
  // Only a real round-trip through the system picker counts: a focus that never
  // left the page means the input simply opened.
  if (!left || Date.now() - left < 200) return
  const source = pickPending.source
  setTimeout(() => {
    if (!pickPending || pickPending.source !== source) return
    pickSettled()
    toast(source === 'camera' ? '没有拍到照片：可能取消了，或相机没有权限'
      : source === 'file' ? '没有选择文件'
        : '没有选择图片')
  }, 1200)
})

/** Decode a File into something drawable; createImageBitmap applies EXIF first. */
async function decodePicture(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close?.() }
    } catch {
      /* HEIC or a codec the WebView lacks: try the <img> path before giving up */
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = () => reject(new Error('decode failed'))
      image.src = url
    })
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('empty image')
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => {},
    }
  } finally {
    URL.revokeObjectURL(url)
  }
}

const canvasToBlob = (canvas, quality) => new Promise((resolve, reject) => {
  canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode failed'))), 'image/jpeg', quality)
})

/**
 * One picture → one JPEG no larger than IMAGE.maxBytes. Quality drops first,
 * then the long edge shrinks: re-encoding is much cheaper than sending a file
 * the gateway will cut off mid-request.
 */
async function compressPicture(file, budget = IMAGE.maxBytes) {
  const picture = await decodePicture(file)
  try {
    let side = Math.min(IMAGE.maxSide, Math.max(picture.width, picture.height))
    let scale = Math.min(1, IMAGE.maxSide / Math.max(picture.width, picture.height))
    let quality = IMAGE.quality
    let canvas = document.createElement('canvas')
    let ctx = canvas.getContext('2d', { alpha: false })
    const draw = () => {
      const width = Math.max(1, Math.round(picture.width * scale))
      const height = Math.max(1, Math.round(picture.height * scale))
      canvas.width = width
      canvas.height = height
      // White, not transparent: a PNG with alpha becomes a JPEG with black
      // corners otherwise.
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, width, height)
      ctx.drawImage(picture.source, 0, 0, width, height)
      return { width, height }
    }
    let size = draw()
    let blob = await canvasToBlob(canvas, quality)
    while (blob.size > budget) {
      if (quality > IMAGE.minQuality) {
        quality = Math.max(IMAGE.minQuality, quality - 0.08)
        blob = await canvasToBlob(canvas, quality)
        continue
      }
      if (side <= IMAGE.minSide) break
      // Long edge backs off by 15% until the file fits or we hit the floor.
      side = Math.max(IMAGE.minSide, Math.round(side * 0.85))
      scale = side / Math.max(picture.width, picture.height)
      size = draw()
      quality = IMAGE.quality
      blob = await canvasToBlob(canvas, quality)
    }
    let base64 = await blobToBase64(blob)
    // The byte budget leaves room for base64 (+4/3) and JSON escaping; the
    // character count is what the gateway actually measures, so re-check it
    // here and shrink a little more if the estimate was off.
    let attempts = 0
    while (base64.length > budget * 1.4 && side > IMAGE.minSide && attempts < 4) {
      attempts += 1
      side = Math.max(IMAGE.minSide, Math.round(side * 0.85))
      scale = side / Math.max(picture.width, picture.height)
      size = draw()
      blob = await canvasToBlob(canvas, IMAGE.quality)
      base64 = await blobToBase64(blob)
    }
    const preview = URL.createObjectURL(blob)
    // The preview owns the blob; let the canvas memory go before the next file.
    canvas.width = canvas.height = 0
    canvas = null
    return { mediaType: 'image/jpeg', data: base64, preview, width: size.width, height: size.height, bytes: blob.size }
  } finally {
    picture.close?.()
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.readAsDataURL(blob)
  })
}

/** Pictures already staged in the draft, plus what the message adds. */
function payloadChars(images) {
  let total = 0
  for (const item of images || []) total += (item.data || '').length
  return total
}

/* ------------------------------------------------------------- file intake */

const FILE = {
  maxCount: 4,
  maxBytes: 25 * 1024 * 1024,
}

/** Whether the running gateway exposes the staged-file upload route. */
function fileUploadReady() {
  const optional = state.health && state.health.optional
  return Boolean(optional && optional['files.upload'] === true)
}

/**
 * Stage one document in the Host's attachment store.
 *
 * The bytes go up as a raw body (not base64-in-JSON: that route is capped at
 * 2,000,000 characters). The Host returns a receipt that a prompt file part
 * references; the bytes never travel inside the prompt itself.
 */
async function uploadAttachment(sessionId, file) {
  const headers = { 'content-type': 'application/octet-stream' }
  if (state.token) headers.authorization = `Bearer ${state.token}`
  const response = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/file?name=${encodeURIComponent(file.name || 'file')}`,
    { method: 'POST', headers, body: file, credentials: 'same-origin' },
  )
  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!response.ok || !data || !data.receiptId) {
    const reason = data && (data.message || data.error)
    const error = new Error(reason || `HTTP ${response.status}`)
    error.code = response.status
    throw error
  }
  return data
}

/* Status updates replace only this dock, preserving the input, focus and chat scroll. */
function refreshProgressDock() {
  const dock = document.getElementById('progress-dock')
  if (!dock || state.view !== 'chat') return
  const focused = dock.contains(document.activeElement)
    ? document.activeElement.closest('button')?.classList.contains('progress-toggle') ? '.progress-toggle' : '.goal-status'
    : null
  const scrollTop = dock.querySelector('.progress-tasks')?.scrollTop || 0
  const next = progressDock()
  dock.replaceWith(next)
  const list = next.querySelector('.progress-tasks')
  if (list) list.scrollTop = scrollTop
  if (focused) next.querySelector(focused)?.focus({ preventScroll: true })
}

function progressDock() {
  const todos = state.progress.todos || []
  const goal = state.progress.goal
  const showGoal = goal && !['complete', 'completed', 'cleared'].includes(goal.phase)
  const children = []
  if (todos.length) {
    const counts = todoCounts(todos)
    const summary = `${counts.completed} 已完成 · ${counts.in_progress} 进行中 · ${counts.pending} 待处理`
    const expanded = state.tasksExpanded
    children.push(el('section', { class: 'task-status', 'aria-label': '任务清单' }, [
      el('button', {
        class: 'progress-toggle', type: 'button',
        'aria-label': '任务，' + summary + (expanded ? '，收起清单' : '，展开清单'),
        'aria-expanded': String(expanded), 'aria-controls': 'progress-tasks',
        onclick: () => { state.tasksExpanded = !state.tasksExpanded; refreshProgressDock() },
      }, [
        el('span', { class: 'progress-glyph', 'aria-hidden': 'true', text: '☷' }),
        el('span', { class: 'progress-title', text: '任务' }),
        el('span', { class: 'progress-counts', text: summary }),
        el('span', { class: 'progress-chevron', 'aria-hidden': 'true', text: expanded ? '⌃' : '⌄' }),
      ]),
      expanded ? el('ul', { id: 'progress-tasks', class: 'progress-tasks' }, todos.map((todo) =>
        el('li', { class: 'progress-task ' + todo.status }, [
          el('span', { class: 'task-mark', 'aria-hidden': 'true', text: todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? '◉' : '○' }),
          el('span', { class: 'task-content', text: todo.content }),
          el('span', { class: 'task-state', text: { completed: '已完成', in_progress: '进行中', pending: '待处理' }[todo.status] }),
        ]))) : null,
    ]))
  }
  if (showGoal) {
    const label = goalPhaseLabel(goal)
    children.push(el('button', {
      class: 'goal-status ' + goal.phase, type: 'button',
      'aria-label': label + '：' + goal.objective + '，查看详情',
      onclick: openGoalPanel,
    }, [
      el('span', { class: 'progress-glyph', 'aria-hidden': 'true', text: '◎' }),
      el('span', { class: 'goal-summary' }, [
        el('span', { class: 'goal-label', text: label }),
        el('span', { class: 'goal-objective', text: goal.objective }),
        goal.phase === 'blocked' && goal.blockedReason?.message
          ? el('span', { class: 'goal-blocker', text: goal.blockedReason.message }) : null,
      ]),
      el('span', { class: 'goal-rounds', text: goal.roundsStarted + ' / ' + (goal.maxGoalRounds || '∞') + ' 轮' }),
      el('span', { class: 'progress-chevron', 'aria-hidden': 'true', text: '›' }),
    ]))
  }
  return el('div', { id: 'progress-dock', class: 'progress-dock', hidden: !children.length }, children)
}

// Activation is runtime state rather than a durable log event. Match both the
// session and goal revision so a late read cannot undo an edit, clear or switch.
let goalActivationRead = 0
async function refreshGoalActivation() {
  const sessionId = state.current?.id
  const goal = state.progress.goal
  if (state.view !== 'chat' || !sessionId || !goal || goal.phase !== 'active') return
  const read = ++goalActivationRead
  try {
    const data = await api('/api/goal?session=' + encodeURIComponent(sessionId))
    if (read !== goalActivationRead || state.current?.id !== sessionId) return
    if (applyGoalActivation(state.progress, { goal: data.goal })) refreshProgressDock()
  } catch { /* the durable projection still shows the goal while offline */ }
}

/**
 * Desktop-style session stats line under the composer: steps, tok/s, total
 * tokens, cache hit rate and context pressure. Reads the Host projections that
 * ride on every snapshot; hidden entirely when a projection is absent.
 */
/**
 * Desktop-style session stats under the composer, collapsed to the two numbers
 * that answer "is this session healthy": cache hit rate and context pressure.
 * Turns, tok/s and total tokens hide behind a tap, so the strip never wraps to
 * a second line on a phone.
 */
function sessionStatsBar() {
  const stats = state.stats || {}
  const usage = stats.tokenUsage
  const session = stats.sessionStats
  const pressure = stats.contextPressure
  const keyParts = []
  const extraParts = []
  if (session) {
    extraParts.push({ icon: '<circle cx="12" cy="12" r="9"/><path d="M9 12h6"/>', text: `${session.turns ?? 0} 轮 ${session.steps ?? 0} 步` })
    // Desktop's tok/s is decodeTokens over decodeMs (decoding time only).
    const decodeSeconds = session.decodeMs > 0 ? session.decodeMs / 1000 : 0
    if (decodeSeconds > 0 && (session.decodeTokens || 0) > 0) {
      extraParts.push({ icon: '<path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z"/>', text: `${tokenCount(Math.round(session.decodeTokens / decodeSeconds))}/s` })
    }
  }
  if (usage) {
    const total = (usage.uncachedInputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0) + (usage.outputTokens || 0)
    if (total > 0) {
      extraParts.push({ icon: '<ellipse cx="12" cy="5" rx="8" ry="2.5"/><path d="M4 5v6c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5V5"/><path d="M4 11v6c0 1.4 3.6 2.5 8 2.5s8-1.1 8-2.5v-6"/>', text: `${tokenCount(total)} tok` })
      const prompt = (usage.uncachedInputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
      const hit = cacheHitLabel(usage.cacheReadTokens || 0, prompt)
      if (hit) keyParts.push({ icon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>', text: `缓存命中 ${hit}%` })
    }
  }
  if (pressure?.pressureTokens && pressure?.contextWindow) {
    const pct = Math.round((pressure.pressureTokens / pressure.contextWindow) * 100)
    keyParts.push({ icon: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>', text: `上下文 ${pct}%` })
  }
  if (!keyParts.length && !extraParts.length) return null
  // Before the first turn there is no cache/context projection: fall back to the
  // first two extras rather than hiding the only numbers the Host does provide.
  const visible = keyParts.length ? keyParts : extraParts.slice(0, 2)
  const hidden = keyParts.length ? extraParts : extraParts.slice(2)
  const expanded = Boolean(state.statsExpanded) && hidden.length > 0
  const item = (part) => el('span', { class: 'stats-item' }, [svg(part.icon, 12), el('span', { text: part.text })])
  const line = el('div', { class: 'stats-line' }, [
    ...visible.map(item),
    hidden.length
      ? el('span', { class: 'stats-chevron', 'aria-hidden': 'true' }, [svg('<path d="M6 9l6 6 6-6"/>', 14)])
      : null,
  ])
  if (hidden.length) {
    line.classList.add('stats-toggle')
    line.setAttribute('role', 'button')
    line.setAttribute('tabindex', '0')
    line.setAttribute('aria-expanded', String(expanded))
    line.setAttribute('aria-controls', 'stats-extra')
    line.setAttribute('aria-label', expanded ? '收起更多统计' : '展开更多统计')
    line.addEventListener('click', toggleStats)
    line.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      toggleStats()
    })
  }
  return el('div', { class: 'stats-bar', id: 'stats-bar' }, [
    line,
    expanded ? el('div', { class: 'stats-extra', id: 'stats-extra' }, hidden.map(item)) : null,
  ])
}

/** Toggle the extra stats in place: a full re-render would drop composer focus. */
function toggleStats() {
  state.statsExpanded = !state.statsExpanded
  const bar = document.getElementById('stats-bar')
  if (!bar) return
  const next = sessionStatsBar()
  if (next) bar.replaceWith(next)
  else bar.remove()
  document.querySelector('#stats-bar .stats-toggle')?.focus({ preventScroll: true })
}

/** Flatten the Host inbox into queue rows with their delivery target. */
function queueRows() {
  const inbox = state.inbox || { 'next-turn': [], 'next-step': [] }
  return [
    ...(inbox['next-turn'] || []).map((message) => ({ ...message, target: 'next-turn' })),
    ...(inbox['next-step'] || []).map((message) => ({ ...message, target: 'next-step' })),
  ].filter((message) => message && typeof message.id === "string")
}

/**
 * The Host reports queue mutations as `agent/inbox/spliced` events. The phone's
 * inbox projection is only refreshed by snapshots, and a snapshot does not
 * arrive mid-turn — without this the dock stayed empty until the next reconnect,
 * so a queued message could be neither seen nor removed.
 */
function applyInboxSplice(data) {
  if (!data) return
  const target = data.target === 'next-step' ? 'next-step' : 'next-turn'
  const previous = Array.isArray(state.inbox?.[target]) ? state.inbox[target] : []
  const start = Math.max(0, Math.min(Number(data.start) || 0, previous.length))
  const removed = Math.max(0, Number(data.removedCount) || 0)
  const inserted = Array.isArray(data.inserted) ? data.inserted.filter(Boolean) : []
  const next = previous.slice()
  next.splice(start, removed, ...inserted)
  state.inbox = { 'next-turn': [], 'next-step': [], ...(state.inbox || {}), [target]: next }
  // A newly queued message is something the user just did: open the list so
  // the second and later ones are not hidden behind a collapsed header.
  if (inserted.length) state.queueExpanded = true
  if (state.view === 'chat' && state.current) render()
}

/** Queue dock: pending messages with edit / remove / steer-send, like the desktop. */
function queueDock() {
  const rows = queueRows()
  if (!rows.length) return null
  const editing = state.queueEditing
  const running = Boolean(state.current?.running)
  const expanded = Boolean(state.queueExpanded) || Boolean(editing)
  const chevron = expanded ? '<path d="M6 15l6-6 6 6"/>' : '<path d="M6 9l6 6 6-6"/>'
  const children = []
  if (rows.length > 1) {
    // The header is the only way into a collapsed list. It used to be a plain
    // label with no click handler, so two or more queued messages were stuck
    // behind a row that could not be opened.
    children.push(el('button', {
      class: 'queue-head',
      type: 'button',
      'aria-expanded': String(expanded),
      'aria-label': `排队消息 ${rows.length} 条，${expanded ? '收起' : '展开'}`,
      onclick: () => { state.queueExpanded = !expanded; render() },
    }, [
      el('span', { class: 'queue-title', text: rows.length + ' 条排队消息' }),
      el('span', { class: 'queue-chevron', 'aria-hidden': 'true' }, [svg(chevron, 16)]),
    ]))
  }
  const listVisible = rows.length === 1 || expanded
  const list = el('ul', { class: 'queue-list', hidden: !listVisible }, rows.map((row) => {
    const blocks = Array.isArray(row.content) ? row.content : []
    const text = textOf(row.content)
    // The Host's edit replaces the whole content array, so editing a message
    // that carries an image or a file would silently drop the attachment. The
    // desktop disables edit in that case; do the same instead of losing data.
    const textOnly = blocks.length > 0 && blocks.every((block) => block && block.type === 'text')
    const images = blocks.filter((block) => block && block.type === 'image').length
    const files = blocks
      .filter((block) => block && block.type === 'file')
      .map((block) => block.attachment?.name)
      .filter(Boolean)
    const summary = text || [
      images ? `图片 ${images} 张` : null,
      files.length ? files.join('、') : null,
    ].filter(Boolean).join(' · ') || '（空消息）'
    const isEditing = editing?.id === row.id
    return el('li', { class: 'queue-item' }, [
      isEditing
        ? el('div', { class: 'queue-edit' }, [
            el('textarea', {
              class: 'queue-edit-input',
              value: editing.text,
              'aria-label': '编辑排队消息',
              rows: 2,
              oninput: (event) => { editing.text = event.target.value },
              onkeydown: (event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                  event.preventDefault()
                  event.target.closest('.queue-edit').querySelector('[data-save]').click()
                }
                if (event.key === 'Escape') {
                  state.queueEditing = null
                  render()
                }
              },
            }),
            el('div', { class: 'queue-edit-actions' }, [
              el('button', { class: 'chip on', 'data-save': '', onclick: () => queueApply(row.id, { kind: 'edit', content: [{ type: 'text', text: editing.text }] }, '编辑失败：这条消息可能已经开始发送。') }, '保存'),
              el('button', { class: 'chip', onclick: () => { state.queueEditing = null; render() } }, '取消'),
            ]),
          ])
        : el('div', { class: 'queue-row' }, [
            el('div', { class: 'queue-text' }, [
              el('span', { class: 'queue-badge', text: row.target === 'next-step' ? '本步' : '下轮' }),
              el('span', { class: 'queue-preview', text: summary }),
            ]),
            el('div', { class: 'queue-actions' }, [
              textOnly
                ? el('button', { class: 'chip', title: '编辑排队消息', 'aria-label': '编辑排队消息', onclick: () => { state.queueEditing = { id: row.id, text }; render() } }, '编辑')
                : el('button', { class: 'chip', title: '带图片/文件的消息不支持编辑', 'aria-label': '带图片/文件的消息不支持编辑', disabled: 'disabled' }, '编辑'),
              el('button', { class: 'chip', title: '删除排队消息', 'aria-label': '删除排队消息', onclick: () => queueApply(row.id, { kind: 'remove' }, '删除失败：这条消息可能已经开始发送。') }, '删除'),
              running
                ? el('button', { class: 'chip on', title: '插话发送（打断当前步骤）', 'aria-label': '插话发送', onclick: () => queueApply(row.id, { kind: 'steer' }, '插话发送失败：当前轮已结束，请直接发送。') }, '插话发送')
                : el('button', { class: 'chip', title: '仅运行中可插话发送', 'aria-label': '仅运行中可插话发送', disabled: 'disabled' }, '插话发送'),
            ]),
          ]),
    ])
  }))
  children.push(list)
  return el('div', { class: 'queue-dock' }, children)
}

/** Apply one queue mutation, then refresh the transcript and dock. */
async function queueApply(itemId, action, failureMessage) {
  try {
    await api('/api/sessions/' + encodeURIComponent(state.current.id) + '/queue/' + encodeURIComponent(itemId), { method: 'POST', body: action })
    state.queueEditing = null
    // The next snapshot rebuilds state.inbox; pull it now so the dock and the
    // transcript agree without waiting for the next reconnect.
    const page = await api('/api/sessions/' + encodeURIComponent(state.current.id))
    handleFrame({ type: 'snapshot', ...page })
    render()
  } catch (error) {
    toast(failureMessage || error.message)
  }
}

function composerNode() {
  const sessionId = state.current?.id
  const draft = draftFor(sessionId)
  const input = el('textarea', {
    rows: '1',
    placeholder: state.current?.running ? '继续追加指令…' : '发给电脑上的 DSH…',
    enterkeyhint: 'send',
    autocapitalize: 'sentences',
    autocomplete: 'off',
    oninput: (event) => {
      event.target.style.height = 'auto'
      event.target.style.height = Math.min(event.target.scrollHeight, 140) + 'px'
      saveDraftText(sessionId, event.target.value)
      syncSendButton()
    },
    onfocus: () => { state.composerFocus = true },
    onblur: () => { state.composerFocus = false },
    onkeydown: (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault()
        send()
      }
    },
  })
  input.value = draft.text
  queueMicrotask(() => {
    input.style.height = 'auto'
    input.style.height = Math.min(input.scrollHeight, 140) + 'px'
  })

  // Two inputs, two intents: `capture` asks the shell for the camera (the
  // WebView maps it to ACTION_IMAGE_CAPTURE), the plain one opens the gallery
  // and may return several pictures at once.
  const cameraPicker = el('input', {
    type: 'file',
    accept: 'image/*',
    capture: 'environment',
    style: 'display:none',
    onchange: (event) => {
      const files = [...event.target.files]
      // Clearing lets the same file be shot twice in a row; without it the
      // second capture fires no change event at all.
      event.target.value = ''
      pickSettled()
      addFiles(files, 'camera')
    },
  })

  const galleryPicker = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: 'multiple',
    style: 'display:none',
    onchange: (event) => {
      const files = [...event.target.files]
      event.target.value = ''
      pickSettled()
      addFiles(files, 'gallery')
    },
  })

  const filePicker = el('input', {
    type: 'file',
    // Explicit */*: an input without accept can reach the shell as an empty
    // accept type, which used to be misread as "images only".
    accept: '*/*',
    multiple: 'multiple',
    style: 'display:none',
    onchange: (event) => {
      const files = [...event.target.files]
      event.target.value = ''
      pickSettled()
      addDocuments(files)
    },
  })

  const attachButton = el('button', {
    class: 'icon-btn attach-btn',
    'aria-label': '添加图片或文件',
    title: '添加图片或文件',
    onclick: () => openAttachSheet(),
  }, [svg(ICON.clip, 19)])

  function openAttachSheet() {
    openSheet((close) => [
      el('h2', { text: '添加图片或文件' }),
      el('div', { class: 'photo-actions' }, [
        el('button', {
          class: 'photo-action', type: 'button',
          onclick: () => { close(); notePick('camera'); cameraPicker.click() },
        }, [
          el('span', { class: 'photo-action-icon', 'aria-hidden': 'true' }, [svg(ICON.camera, 26)]),
          el('span', { class: 'photo-action-label', text: '拍照' }),
          el('span', { class: 'photo-action-desc', text: '拍完可点「再拍」继续' }),
        ]),
        el('button', {
          class: 'photo-action', type: 'button',
          onclick: () => { close(); notePick('gallery'); galleryPicker.click() },
        }, [
          el('span', { class: 'photo-action-icon', 'aria-hidden': 'true' }, [svg(ICON.photo, 26)]),
          el('span', { class: 'photo-action-label', text: '从相册选择' }),
          el('span', { class: 'photo-action-desc', text: `最多 ${IMAGE.maxCount} 张` }),
        ]),
        el('button', {
          class: 'photo-action file-action', type: 'button',
          onclick: () => {
            close()
            // The web bundle can reach a phone before the desktop restarts with
            // the new gateway; say that instead of letting the upload 404.
            if (!fileUploadReady()) {
              pickSettled()
              toast('电脑端还没加载文件上传：重启桌面版 dsh 后再试', 3600)
              return
            }
            notePick('file')
            filePicker.click()
          },
        }, [
          el('span', { class: 'photo-action-icon', 'aria-hidden': 'true' }, [svg(ICON.file, 24)]),
          el('span', { class: 'photo-action-text' }, [
            el('span', { class: 'photo-action-label', text: '文件' }),
            el('span', { class: 'photo-action-desc', text: 'PDF / Word / 文本等，最大 25MB' }),
          ]),
        ]),
      ]),
    ])
  }

  const attachRow = el('div', { class: 'attach-row', id: 'attach-row' })

  function renderAttachments() {
    const images = draft.images
    const files = draft.files || []
    const full = images.length >= IMAGE.maxCount
    const tiles = [
      ...images.map((item, index) =>
        el('div', { class: 'attach' }, [
          el('img', {
            src: item.preview,
            alt: `图片 ${index + 1}`,
            onclick: () => openPhotoViewer(index),
          }),
          el('button', {
            class: 'x', type: 'button',
            'aria-label': `移除第 ${index + 1} 张图片`,
            onclick: () => {
              const [removed] = images.splice(index, 1)
              releaseImages([removed])
              refresh()
            },
          }, '×'),
        ]),
      ),
      ...files.map((entry, index) =>
        el('div', { class: 'file-chip' + (entry.status === 'uploading' ? ' uploading' : '') }, [
          el('span', { class: 'file-chip-icon', 'aria-hidden': 'true' }, [svg(ICON.file, 16)]),
          el('span', { class: 'file-chip-text' }, [
            el('span', { class: 'file-chip-name', text: entry.name }),
            el('span', {
              class: 'file-chip-size',
              text: entry.status === 'uploading' ? '上传中…' : sizeLabel(entry.bytes),
            }),
          ]),
          el('button', {
            class: 'file-chip-x', type: 'button',
            'aria-label': `移除文件 ${entry.name}`,
            onclick: () => { draft.files.splice(index, 1); refresh() },
          }, '×'),
        ]),
      ),
      processing || intake.length
        ? el('div', { class: 'attach-pending', 'aria-label': '正在处理图片' }, [
          el('span', { class: 'attach-pending-dot', 'aria-hidden': 'true' }),
          el('span', { class: 'attach-pending-label', text: '处理中' }),
        ])
        : null,
      // One tap back into the camera: "再拍一张" is the burst affordance. The
      // app's own camera also returns one shot per trip, so this is the loop.
      !full
        ? el('button', {
          class: 'attach-add', type: 'button',
          'aria-label': '再拍一张',
          onclick: () => { notePick('camera'); cameraPicker.click() },
        }, [
          svg(ICON.camera, 22),
          el('span', { class: 'attach-add-label', text: '再拍' }),
        ])
        : null,
    ]
    // replaceChildren(stringifies null into the text "null"), so drop gaps.
    attachRow.replaceChildren(...tiles.filter(Boolean))
    attachRow.style.display = images.length || files.length || processing || intake.length ? 'flex' : 'none'
    syncSendButton()
  }

  /** Upload documents one by one; each returns a receipt the prompt can cite. */
  async function addDocuments(files) {
    const sessionId = state.current?.id
    if (!sessionId) {
      toast('先打开一个会话再添加文件')
      return
    }
    if (!fileUploadReady()) {
      toast('电脑端还没加载文件上传：重启桌面版 dsh 后再试', 3600)
      return
    }
    const list = [...(files || [])]
    if (!list.length) return
    const room = FILE.maxCount - (draft.files || []).length
    if (room <= 0) {
      toast(`最多 ${FILE.maxCount} 个文件，先删一个再加`, 3200)
      return
    }
    if (list.length > room) toast(`最多还能加 ${room} 个文件，多出的已跳过`, 3200)
    for (const file of list.slice(0, room)) {
      if (file.size > FILE.maxBytes) {
        toast(`「${file.name || '文件'}」超过 25MB，先压缩或换一个`, 3200)
        continue
      }
      const entry = { name: file.name || 'file', bytes: file.size, status: 'uploading' }
      draft.files.push(entry)
      refresh()
      try {
        const result = await uploadAttachment(sessionId, file)
        entry.receiptId = result.receiptId
        entry.name = result.name || entry.name
        entry.bytes = Number(result.bytes) || entry.bytes
        entry.status = 'ready'
        refresh()
      } catch (error) {
        draft.files = draft.files.filter((item) => item !== entry)
        refresh()
        const hint = error.code === 413 ? '文件超过 25MB'
          : error.message === 'empty-file' ? '这个文件是空的'
            : error.message
        toast(`「${file.name || '文件'}」上传失败：${hint}`, 3600)
      }
    }
  }

  /** Full-screen preview: the thumbnail is 64px, the shot needs the screen. */
  function openPhotoViewer(start) {
    const images = draft.images
    if (!images.length) return
    let index = Math.min(Math.max(0, start), images.length - 1)
    const image = el('img', { class: 'photo-viewer-image', alt: '图片预览' })
    const counter = el('div', { class: 'photo-viewer-count' })
    const mask = el('div', {
      class: 'photo-viewer-mask',
      onclick: (event) => { if (event.target === mask) closeViewer() },
    }, [
      el('div', { class: 'photo-viewer' }, [
        image,
        el('button', { class: 'photo-viewer-close', type: 'button', 'aria-label': '关闭预览', onclick: closeViewer }, '×'),
        images.length > 1 ? el('button', {
          class: 'photo-viewer-nav prev', type: 'button', 'aria-label': '上一张',
          onclick: () => show(index - 1),
        }, '‹') : null,
        images.length > 1 ? el('button', {
          class: 'photo-viewer-nav next', type: 'button', 'aria-label': '下一张',
          onclick: () => show(index + 1),
        }, '›') : null,
        counter,
      ]),
    ])
    function show(next) {
      index = (next + images.length) % images.length
      image.src = images[index].preview
      counter.textContent = `${index + 1} / ${images.length}`
    }
    show(index)
    document.body.append(mask)
    activeViewer = closeViewer
    function closeViewer() {
      mask.remove()
      if (activeViewer === closeViewer) activeViewer = null
    }
  }

  /**
   * Pictures arrive one at a time (the camera returns a single shot per trip),
   * and a second shot can land while the first is still encoding. Queue them
   * instead of dropping the new one: dropping is exactly what made "再拍一张"
   * look like it did nothing.
   */
  const intake = []
  let processing = false

  const looksLikeImage = (file) => {
    if (file && file.type && file.type.startsWith('image/')) return true
    return Boolean(file && /\.(jpe?g|png|webp|gif|heic|heif|bmp)$/i.test(file.name || ''))
  }

  function addFiles(files, source) {
    const list = [...(files || [])]
    if (!list.length) return
    for (const file of list) {
      if (!looksLikeImage(file)) {
        toast(`「${file?.name || '文件'}」不是图片，已跳过`, 3200)
        continue
      }
      intake.push({ file, source })
    }
    if (!processing) void drainIntake()
  }

  async function drainIntake() {
    processing = true
    let added = 0
    let failed = 0
    let skipped = 0
    refresh()
    try {
      while (intake.length) {
        const { file } = intake.shift()
        // A picture that fails to decode must not eat one of the four slots:
        // keep walking the queue until the draft is actually full.
        if (draft.images.length >= IMAGE.maxCount) {
          skipped += 1
          continue
        }
        const used = payloadChars(draft.images)
        const slotsLeft = Math.max(1, IMAGE.maxCount - draft.images.length)
        // Split what is left of the character budget across the pictures still
        // allowed, leaving ~30% for base64 growth and JSON escaping.
        const budget = Math.min(
          IMAGE.maxBytes,
          Math.floor(((IMAGE.maxPayloadChars - used) / slotsLeft) / 1.4),
        )
        if (budget < 60 * 1024) {
          skipped += 1 + intake.length
          intake.length = 0
          toast(`消息太大，最多还能带 ${draft.images.length} 张，其余放不下了`, 3600)
          break
        }
        try {
          const picture = await compressPicture(file, budget)
          if (payloadChars(draft.images) + picture.data.length > IMAGE.maxPayloadChars) {
            releaseImages([picture])
            skipped += 1 + intake.length
            intake.length = 0
            toast(`消息已达大小上限，最多还能带 ${draft.images.length} 张`, 3600)
            break
          }
          draft.images.push({ ...picture, name: file.name || 'photo.jpg' })
          added += 1
          refresh()
        } catch (error) {
          failed += 1
          // HEIC on a WebView without the codec, a truncated download, a canvas
          // the device refuses: name the picture and keep the rest.
          toast(`「${file.name || '这张图'}」打不开（${(error && error.message) || '格式不支持'}），已跳过`, 3600)
        }
      }
    } finally {
      processing = false
      refresh()
    }
    if (skipped) {
      if (!added && draft.images.length >= IMAGE.maxCount) {
        // Everything was refused because the row is already full: say what to
        // do, not just "0 added".
        toast(`最多 ${IMAGE.maxCount} 张，先删一张再加`, 3200)
      } else {
        const room = Math.max(0, IMAGE.maxCount - draft.images.length)
        toast(`图片太多，这次加了 ${added} 张，最多还能带 ${room} 张`, 3600)
      }
    } else if (added > 1 && !failed) {
      toast(`已添加 ${added} 张`, 2400)
    } else if (!added && !failed) {
      toast('没有可添加的图片')
    }
  }

  const draftHasContent = () => Boolean(input.value.trim() || draft.images.length || (draft.files || []).length)
  // A running turn only turns the button into "stop" while there is nothing to
  // send: typing a line and tapping must append to the running turn, not cancel
  // it. Clearing the box returns the button to stop.
  const wantsStop = () => composerAction({ running: Boolean(state.current?.running), hasDraft: draftHasContent() }) === 'stop'
  const idle = () => !state.current?.running && !draftHasContent()
  // Long-press keeps "stop" reachable without clearing a draft the user is
  // still writing; a plain tap with a draft queues instead.
  let stopHold = null
  let holdFired = false
  const cancelHold = () => {
    if (stopHold) clearTimeout(stopHold)
    stopHold = null
  }
  const button = el('button', {
    class: 'send',
    type: 'button',
    'aria-label': '发送',
    onclick: () => {
      if (holdFired) { holdFired = false; return }
      if (wantsStop()) stop()
      else send()
    },
    onpointerdown: () => {
      if (!state.current?.running) return
      cancelHold()
      stopHold = setTimeout(() => {
        stopHold = null
        holdFired = true
        if (state.current?.running) stop()
      }, 600)
    },
    onpointerup: cancelHold,
    onpointercancel: cancelHold,
    onpointerleave: cancelHold,
  })

  function syncSendButton() {
    const stopping = wantsStop()
    const wasReady = button.dataset.ready === '1'
    const ready = draftHasContent()
    // `sending` lives on the draft so a re-render mid-POST keeps the key disabled.
    button.disabled = Boolean(draft.sending)
    button.classList.toggle('stop', stopping)
    button.classList.toggle('idle', idle())
    button.title = stopping
      ? '停止这一轮'
      : state.current?.running
        ? '插入当前一轮（排在当前步骤之后，不打断；长按停止）'
        : '发送'
    button.setAttribute('aria-label', stopping ? '停止这一轮' : '发送')
    if (ready && !wasReady) {
      // A tiny pop the first time the button becomes sendable, so the state
      // change is felt rather than just seen.
      button.classList.remove('bump')
      void button.offsetWidth
      button.classList.add('bump')
    }
    button.dataset.ready = ready ? '1' : '0'
    button.replaceChildren(svg(stopping ? ICON.stop : ICON.send, 20))
  }
  // A composer rebuilt with a restored draft must not pop on first paint.
  button.dataset.ready = draftHasContent() ? '1' : '0'
  syncSendButton()
  // Stream frames rebuild the whole page: an in-flight add or send must repaint
  // whichever composer is really on screen, not this now-detached copy.
  const refresh = () => (liveComposer?.renderAttachments || renderAttachments)()
  liveComposer = { renderAttachments, syncSendButton }

  // Sending is disabled while the POST is in flight; a failure puts the text
  // and the pictures back exactly as they were so a retry is one tap.
  async function send() {
    if (draft.sending) return
    if (processing || intake.length) {
      // Sending mid-compression would strand the pictures still being encoded.
      toast('图片还在压缩，稍等一下再发', 2400)
      return
    }
    const text = input.value.trim()
    const stagedFiles = (draft.files || []).filter((entry) => entry.receiptId)
    if ((draft.files || []).some((entry) => entry.status === 'uploading')) {
      toast('文件还在上传，等它完成再发', 2400)
      return
    }
    const staged = draft.images.slice()
    const images = staged.map(({ mediaType, data }) => ({ type: 'image', mediaType, data }))
    const files = stagedFiles.map(({ receiptId, name }) => ({ receiptId, name }))
    if (!text && images.length === 0 && files.length === 0) return
    const body = {
      text: text || (files.length ? '（附件）' : '（图片）'),
      images,
      files,
      mode: 'queue',
    }
    // Last line of defence: the gateway kills any body over 2,000,000 characters
    // (readJson → req.destroy), which would look like a silent network failure.
    if (JSON.stringify(body).length > 1_950_000) {
      toast('这一条太大了（图片加文字接近 2MB），先删一张再发', 3600)
      return
    }
    draft.sending = true
    liveComposer?.syncSendButton()
    input.value = ''
    input.style.height = 'auto'
    draft.text = ''
    draft.images = []
    draft.files = []
    refresh()
    button.classList.toggle('idle', idle())
    const queued = Boolean(state.current?.running)
    try {
      await api(`/api/sessions/${encodeURIComponent(state.current.id)}/prompt`, {
        method: 'POST',
        // While a turn runs this queues after the current step; only an explicit
        // 'steer' would interrupt it, which the composer never sends by default.
        body,
      })
      clearDraft(sessionId)
      releaseImages(staged)
      state.current.running = true
      refreshSessionMeta()
      if (queued) toast('已插入：会排在当前这步之后')
    } catch (error) {
      // Keep the pictures (their blob URLs are still alive), the files (their
      // receipts are still staged on the Host) and the text.
      draft.images = staged
      draft.files = stagedFiles
      draft.text = text
      input.value = text
      input.style.height = 'auto'
      input.style.height = Math.min(input.scrollHeight, 140) + 'px'
      saveDraftText(sessionId, text)
      refresh()
      toast('发送失败：' + error.message + '，图片已保留，可直接重试')
    } finally {
      draft.sending = false
      liveComposer?.syncSendButton()
    }
  }

  async function stop() {
    try {
      await api(`/api/sessions/${encodeURIComponent(state.current.id)}/cancel`, { method: 'POST', body: {} })
      toast('已请求停止')
      // Don't trust the toast: poll the Host briefly until it reports the turn
      // over (or give up and let the next snapshot correct us). A cancelled
      // long answer used to leave the phone showing "running" forever when the
      // turn/end frame got lost across an SSE reconnect.
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1200))
        try {
          const page = await api(`/api/sessions/${encodeURIComponent(state.current.id)}?limit=1`)
          const events = (page.records || []).map((record) => record.event).filter(Boolean)
          const last = [...events].reverse().find((event) => event.type === 'turn/end' || event.type === 'turn/start')
          if (last && last.type === 'turn/end') {
            state.current.running = false
            syncRunningUi()
            return
          }
        } catch {
          return // offline: the reconnect snapshot will correct the state
        }
      }
    } catch (error) {
      toast('停止失败：' + error.message)
    }
  }

  renderAttachments()

  const stats = sessionStatsBar()
  return el('div', { class: 'composer-wrap' }, [
    progressDock(),
    attachRow,
    cameraPicker,
    galleryPicker,
    filePicker,
    el('div', { class: 'composer-card' }, [
      input,
      el('div', { class: 'composer-tools' }, [
        el('div', { class: 'hint-row', id: 'hints' }, hintChips()),
        el('div', { class: 'composer-actions' }, [attachButton, button]),
      ]),
    ]),
    stats || '',
  ])
}

function hintChips() {
  const chips = []
  const model = currentModel()
  chips.push(
    el('button', { class: 'chip on model-chip', onclick: () => openSheet(modelSheet) }, [
      el('span', { class: 'chip-text', text: model ? model.name : '选择模型' }),
    ]),
  )
  const permission = state.current?.permission
  if (permission) {
    const short = { 'danger-full-access': '完全访问', 'workspace-write': '仅工作区', 'read-only': '只读' }[permission] || permission
    chips.push(el('button', { class: 'chip', onclick: () => openSheet(permissionSheet) }, [short]))
  }
  // The agent preset and remote-approval arming live in the session menu: four
  // pills never fit a phone composer row, and squeezing them truncated labels.
  return chips
}

function currentModel() {
  return matchModel(state.models.groups, state.current?.model || state.models.default)
}

function modelLabel() {
  const model = currentModel()
  if (!model) return ''
  const selection = state.current?.model || state.models.default
  const effort = model.reasoning?.efforts?.length
    ? selection?.reasoningEffort || model.reasoning?.defaultEffort
    : ''
  return effort ? `${model.name} · ${effort}` : model.name
}

function refreshSessionMeta() {
  syncRunningUi()
  const hints = document.getElementById('hints')
  if (hints) hints.replaceChildren(...hintChips())
}

/** Push the current running flag into the composer chrome (stop/send button, header). */
function syncRunningUi() {
  const sub = document.querySelector('.topbar .sub')
  if (sub) sub.textContent = [state.current?.running ? '运行中' : '空闲', modelLabel()].filter(Boolean).join(' · ')
  const button = document.querySelector('.send')
  if (button) {
    // The composer decides stop vs send from the draft; keep its choice and only
    // refresh what a running-state change actually affects.
    const field = document.querySelector('.composer-card textarea')
    const draft = draftFor(state.current?.id)
    const stopping = composerAction({ running: Boolean(state.current?.running), hasDraft: Boolean(field?.value.trim() || draft.images.length) }) === 'stop'
    button.classList.toggle('stop', stopping)
    button.replaceChildren(svg(stopping ? ICON.stop : ICON.send, 20))
    button.setAttribute('aria-label', stopping ? '停止这一轮' : '发送')
    button.title = stopping
      ? '停止这一轮'
      : state.current?.running
        ? '插入当前一轮（排在当前步骤之后，不打断；长按停止）'
        : '发送'
  }
}

function approvalStrip() {
  const pending = state.approvals.pending || []
  if (!pending.length) return null
  return el('div', { class: 'approval-strip' }, [
    el('div', { class: 'notice warn' }, [
      el('div', { class: 'notice-head' }, [
        el('span', { class: 'notice-title', text: '等待你批准' }),
        el('span', { class: 'notice-count', text: `${pending.length} 项` }),
      ]),
      ...pending.map((item) =>
        el('div', { class: 'approval-item' }, [
          el('div', { class: 'approval-name', text: item.title || item.tool || '工具调用' }),
          item.detail ? el('div', { class: 'tool-body', text: String(item.detail).slice(0, 800) }) : null,
          el('div', { class: 'notice-actions' }, [
            el('button', {
              class: 'chip on',
              onclick: () => answerApproval(item.id, 'allow'),
            }, '允许'),
            el('button', {
              class: 'chip danger',
              onclick: () => answerApproval(item.id, 'deny'),
            }, '拒绝'),
          ]),
        ]),
      ),
    ]),
  ])
}

/* ------------------------------------------------------------ alerts (approvals/questions) */

/**
 * The phone is often backgrounded while a turn runs: Android pauses the WebView
 * and the SSE socket dies, so the `approvals`/`questions` push that fired in the
 * meantime is never delivered. Every resume and a cheap periodic poll therefore
 * re-read the alert snapshots over HTTP and repaint what is still pending.
 */
function pendingApprovals(snapshot) {
  return Array.isArray(snapshot?.pending) ? snapshot.pending : []
}

function approvalSnapshotKey(snapshot) {
  const ids = pendingApprovals(snapshot).map((item) => item.id).join(',')
  return `${ids}|${snapshot?.armedUntil || 0}|${snapshot?.forced ? '1' : '0'}`
}

function questionSnapshotKey(snapshot) {
  const list = Array.isArray(snapshot?.pending) ? snapshot.pending : []
  return list.map((item) => item.id).join(',')
}

/**
 * Apply fresh alert snapshots to state. Returns which of the two actually
 * changed, so callers only repaint when needed (keeps typing undisturbed).
 */
function applyAlerts(approvals, questions, { announce = false } = {}) {
  const changed = { approvals: false, questions: false }
  if (approvals && typeof approvals === 'object') {
    const beforeKey = approvalSnapshotKey(state.approvals)
    const beforeCount = pendingApprovals(state.approvals).length
    state.approvals = approvals
    changed.approvals = approvalSnapshotKey(approvals) !== beforeKey
    const pending = pendingApprovals(approvals)
    if (announce && changed.approvals && pending.length > beforeCount) {
      toast(`电脑上在等你批准：${pending[pending.length - 1].title || pending[pending.length - 1].tool || '工具调用'}`)
    }
  }
  if (questions && typeof questions === 'object') {
    const beforeKey = questionSnapshotKey(state.questions)
    const beforeCount = (state.questions?.pending || []).length
    state.questions = questions
    changed.questions = questionSnapshotKey(questions) !== beforeKey
    const pending = questions.pending || []
    if (announce && changed.questions && pending.length > beforeCount) {
      toast('电脑上在等你回答一个问题')
    }
  }
  return changed
}

/** Repaint the alert UI for whichever screen is showing, without touching the composer. */
function syncAlertUi(changed) {
  if (state.view === 'sessions') {
    if (changed.approvals || changed.questions) renderSessions()
    return
  }
  if (state.view !== 'chat' || !state.current) return
  if (changed.questions) {
    // Question cards carry inputs/drafts; the same rule as the SSE listener:
    // only a change of which question is open needs a repaint.
    render()
    return
  }
  if (!changed.approvals) return
  const fresh = approvalStrip()
  const old = document.querySelector('.approval-strip')
  if (fresh && old) old.replaceWith(fresh)
  else if (fresh) render()
  else if (old) old.remove()
}

let alertsBusy = false
async function refreshAlerts({ announce = false } = {}) {
  if (alertsBusy) return
  alertsBusy = true
  try {
    const [approvals, questions] = await Promise.all([
      api('/api/approvals').catch(() => null),
      api('/api/questions').catch(() => null),
    ])
    const changed = applyAlerts(approvals, questions, { announce })
    syncAlertUi(changed)
  } finally {
    alertsBusy = false
  }
}

/* ---------------------------------------------------------------- questions */

/**
 * `ask_user_question` blocks the turn until someone answers. The desktop shows a
 * card for it; this is the same card on the phone, pinned above the composer so
 * it cannot be scrolled past. Options support single and multi select, plus the
 * free-text "other" answer the protocol allows on every question.
 */
function questionStrip() {
  const pending = state.questions?.pending || []
  if (!pending.length) return null
  const entry = pending[0]
  const drafts = state.questionDrafts[entry.id] || {}

  const answerFor = (question) => {
    const draft = drafts[question.id] || {}
    return {
      selected: Array.isArray(draft.selected) ? draft.selected : [],
      custom: draft.custom || '',
    }
  }
  const setAnswer = (questionId, patch) => {
    const entryDrafts = state.questionDrafts[entry.id] || (state.questionDrafts[entry.id] = {})
    entryDrafts[questionId] = { ...(entryDrafts[questionId] || {}), ...patch }
  }
  const chosen = (question, label) => answerFor(question).selected.includes(label)
  const toggle = (question, label) => {
    const current = answerFor(question).selected
    if (question.multiSelect) {
      setAnswer(question.id, {
        selected: current.includes(label) ? current.filter((item) => item !== label) : [...current, label],
      })
    } else {
      // A single-select answer is one label, and picking one clears the others.
      setAnswer(question.id, { selected: current.includes(label) ? [] : [label] })
    }
    render()
  }

  const remaining = pending.length > 1 ? ` · 还有 ${pending.length - 1} 组` : ''
  return el('div', { class: 'question-strip' }, [
    el('div', { class: 'question-card' }, [
      el('div', { class: 'question-head' }, [
        el('span', { class: 'question-kicker', text: `提问 · 等待回答${remaining}` }),
      ]),
      el('div', { class: 'question-body' }, entry.questions.map((question) =>
        el('div', { class: 'question-item' }, [
          question.header ? el('div', { class: 'question-header', text: question.header }) : null,
          el('div', { class: 'question-text', text: question.question }),
          question.detail ? el('div', { class: 'question-detail', text: question.detail }) : null,
          question.options.length
            ? el('div', { class: 'question-options' }, question.options.map((option, index) =>
                el('button', {
                  class: `question-option${chosen(question, option.label) ? ' on' : ''}`,
                  onclick: () => toggle(question, option.label),
                }, [
                  el('span', { class: 'question-index', text: String(index + 1) }),
                  el('span', { class: 'question-label', text: option.label }),
                  option.description ? el('span', { class: 'question-desc', text: option.description }) : null,
                ]),
              ))
            : null,
          el('input', {
            class: 'question-custom',
            placeholder: question.options.length ? '或者自己写一个答案…' : '输入你的答案…',
            value: answerFor(question).custom,
            oninput: (event) => setAnswer(question.id, { custom: event.target.value }),
          }),
        ]),
      )),
      el('div', { class: 'question-actions' }, [
        el('button', {
          class: 'question-submit',
          onclick: () => submitQuestion(entry),
        }, '提交'),
        el('button', {
          class: 'question-skip',
          onclick: () => submitQuestion(entry, true),
        }, '跳过'),
      ]),
    ]),
  ])
}

async function submitQuestion(entry, skip = false) {
  const drafts = state.questionDrafts[entry.id] || {}
  const answers = entry.questions.map((question) => {
    const draft = drafts[question.id] || {}
    if (skip) return { id: question.id, selected: [] }
    const custom = (draft.custom || '').trim()
    return {
      id: question.id,
      selected: Array.isArray(draft.selected) ? draft.selected : [],
      ...(custom ? { custom } : {}),
    }
  })
  try {
    await api(`/api/questions/${encodeURIComponent(entry.id)}`, { method: 'POST', body: { answers } })
    delete state.questionDrafts[entry.id]
    state.questions.pending = (state.questions.pending || []).filter((item) => item.id !== entry.id)
    toast(skip ? '已跳过' : '已提交')
    render()
  } catch (error) {
    toast('提交失败：' + error.message)
  }
}

async function answerApproval(id, decision) {  try {
    await api(`/api/approvals/${encodeURIComponent(id)}`, { method: 'POST', body: { decision } })
    state.approvals.pending = (state.approvals.pending || []).filter((item) => item.id !== id)
    render()
  } catch (error) {
    toast('提交失败：' + error.message)
  }
}

function scrollToBottom() {
  // Land at the bottom before the first paint, then once more after layout
  // settles (fonts, images). `.chat` is scroll-behavior:auto, so neither call
  // animates - opening a session no longer slides down the transcript. When the
  // reader has scrolled up (thinking over a long reasoning block), this stays
  // hands-off: only an explicit tap on the jump button returns to the bottom.
  const chat = document.getElementById('chat')
  if (!chat || chatAtBottom(chat)) return
  chat.scrollTop = chat.scrollHeight
  requestAnimationFrame(() => {
    const again = document.getElementById('chat')
    if (again && chatAtBottom(again)) return
    if (again) again.scrollTop = again.scrollHeight
  })
}

/** Whether the transcript is visually pinned to its newest line. */
function chatAtBottom(chat) {
  if (!chat) return true
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 48
}

/**
 * Hard jump, ignoring the reader's position. Only the jump-to-bottom button and
 * explicit session changes use this.
 */
function forceScrollToBottom() {
  const chat = document.getElementById('chat')
  if (!chat) return
  chat.scrollTop = chat.scrollHeight
  requestAnimationFrame(() => {
    const again = document.getElementById('chat')
    if (again) again.scrollTop = again.scrollHeight
  })
}

/**
 * Whether the reader is scrolled up: while they are, transcript re-renders and
 * live streaming chunks stop dragging the view back to the bottom.
 */
function readerScrolledUp() {
  const chat = document.getElementById('chat')
  return Boolean(chat) && !chatAtBottom(chat)
}

/** Floating "back to newest" pill, shown only while the reader is scrolled up. */
function refreshJumpButton() {
  const chat = document.getElementById('chat')
  if (!chat || state.view !== 'chat') return
  let button = document.getElementById('jump-bottom')
  if (!readerScrolledUp()) {
    button?.remove()
    return
  }
  if (button) return
  button = el('button', {
    class: 'jump-bottom', id: 'jump-bottom', type: 'button',
    'aria-label': '跳到最新消息',
    title: '跳到最新消息',
    onclick: () => { forceScrollToBottom(); refreshJumpButton() },
  }, [svg('<path d="M6 9l6 6 6-6"/>', 18)])
  document.querySelector('.composer-wrap')?.prepend(button)
}

// The pill lives above the composer, which re-renders; keep visibility in sync
// on scroll and after every repaint.
document.addEventListener('scroll', (event) => {
  if (event.target?.id === 'chat') refreshJumpButton()
}, true)
window.addEventListener('resize', () => refreshJumpButton())

/* ------------------------------------------------------------------ stream */

function closeStream() {
  if (state.stream) {
    state.stream.close()
    state.stream = null
  }
}

function openStream(sessionId) {
  closeStream()
  const stream = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/stream`)
  state.stream = stream

  stream.addEventListener('frame', (event) => {
    if (state.stream !== stream || state.current?.id !== sessionId) return
    let frame
    try {
      frame = JSON.parse(event.data)
    } catch {
      return
    }
    handleFrame(frame)
  })
  stream.addEventListener('goal-activation', (event) => {
    if (state.stream !== stream || state.current?.id !== sessionId) return
    try {
      const update = JSON.parse(event.data)
      if (update.sessionId === sessionId) {
        goalActivationRead += 1
        if (applyGoalActivation(state.progress, update)) refreshProgressDock()
      }
    } catch { /* a reconnect re-reads activation */ }
  })
  stream.addEventListener('questions', (event) => {
    try {
      const next = JSON.parse(event.data)
      const before = (state.questions?.pending || []).map((item) => item.id).join(',')
      state.questions = next
      const after = (next.pending || []).map((item) => item.id).join(',')
      if (before !== after) {
        // Only a change of *which* question is open needs a repaint; an answer
        // that is mid-typing must not be interrupted by a re-render.
        if ((next.pending || []).length) toast('电脑上在等你回答一个问题')
        render()
      }
    } catch {}
  })
  stream.addEventListener('approvals', (event) => {
    try {
      const changed = applyAlerts(JSON.parse(event.data), null, { announce: true })
      syncAlertUi(changed)
    } catch {}
  })
  stream.addEventListener('error', () => {
    // EventSource retries on its own; the snapshot resets state on reconnect.
  })
  stream.addEventListener('end', () => {
    // The Host closed the follow (idle timeout, upstream hiccup). EventSource
    // does not always reconnect after a clean server close: force one.
    if (state.view === 'chat' && state.current?.id === sessionId) openStream(sessionId)
  })
}

function handleFrame(frame) {
  if (!frame || !frame.type) return
  if (frame.type === 'snapshot') {
    const incoming = (frame.records || []).map((record) => record.event).filter(Boolean)
    // A reconnect re-sends the newest window. Keep any older pages the user has
    // already loaded instead of collapsing the transcript back to the tail.
    const oldestIncoming = incoming[0]?.seq
    const keptOlder = state.events.length > 0 && oldestIncoming != null && state.events[0]?.seq < oldestIncoming
    state.events = keptOlder
      ? [...state.events.filter((event) => event.seq != null && event.seq < oldestIncoming), ...incoming]
      : incoming
    if (Number.isFinite(frame.cursor)) state.cursor = frame.cursor
    if (!keptOlder) state.hasMore = Boolean(frame.hasMore)
    state.snapshotAt = state.current?.id || true
    const values = frame.projections?.values || {}
    state.progress = progressFromSnapshot(frame)
    state.stats = {
      sessionStats: values.sessionStats || null,
      tokenUsage: values.tokenUsage || null,
      contextPressure: values.contextPressure || null,
    }
    state.inbox = values.inbox || { 'next-turn': [], 'next-step': [] }
    refreshGoalActivation()
    if (values.title) state.current.title = values.title
    if (frame.header?.agentPreset) state.current.agentPreset = frame.header.agentPreset
    if (values.agentPreset) state.current.agentPreset = values.agentPreset
    if (values.modelSelection?.model) state.current.model = values.modelSelection
    if (values.permissions?.currentValue) state.current.permission = values.permissions.currentValue
    if (values.workingDirectory) state.current.cwd = values.workingDirectory
    const headerEvent = [...state.events].reverse().find((event) => event.type === 'request/header')
    const config = headerEvent?.data?.header?.config
    if (config?.provider && config?.model) state.current.model = { provider: config.provider, model: config.model }
    // Host-authoritative model selection: the modelSelection projection outranks
    // history scraping. The projection is absent from the list summary (cold
    // sessions ship an empty values map), so without this the header falls back
    // to the global default and shows the wrong model until a turn happens.
    const selection = values.modelSelection?.next || values.modelSelection?.lastUsed
    if (selection?.provider && selection?.model) {
      state.current.model = { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) }
    } else if (config?.provider && config?.model) {
      state.current.model = { provider: config.provider, model: config.model, ...(config.reasoningEffort ? { reasoningEffort: String(config.reasoningEffort) } : {}) }
    }
    state.live = null
    // Host-authoritative truth: a snapshot arrives on open and on every SSE
    // reconnect, so it is the one place a stale local "running" heals itself.
    // The last turn/end in the window outranks a stale summary row.
    const lastTurnEnd = [...state.events].reverse().find((event) => event.type === 'turn/end' || event.type === 'turn/start')
    state.current.running = lastTurnEnd ? lastTurnEnd.type === 'turn/start' : Boolean(state.current.running)
    state.turnStartedAt = lastTurnEnd && lastTurnEnd.type === 'turn/start' ? lastTurnEnd.time || null : null
    syncRunningUi()
    if (state.view === 'chat') render()
    return
  }
  if (frame.type === 'event') {
    const event = frame.event
    if (!event) return
    state.events.push(event)
    // Queue mutations are durable events; snapshots (the only other inbox
    // source) never arrive mid-turn, so apply them here or the dock stays empty.
    if (event.type === 'agent/inbox/spliced' && event.data) applyInboxSplice(event.data)
    if (applyProgressEvent(state.progress, event)) refreshProgressDock()
    if (event.type === 'goal/change' || event.type === 'turn/end') refreshGoalActivation()
    if (event.type === 'assistant/message') {
      state.live = null
    }
    if (event.type === 'request/header') {
      const config = event.data?.header?.config
      if (config?.provider && config?.model) {
        state.current.model = { provider: config.provider, model: config.model }
      }
    }
    if (event.type === 'session/title' && event.data?.title) {
      state.current.title = event.data.title
      const summary = state.sessions.find((session) => session.id === state.current.id)
      if (summary) summary.title = event.data.title
      if (state.view === 'chat') {
        const heading = document.querySelector('.topbar h1')
        if (heading && heading.firstChild) heading.firstChild.textContent = event.data.title
      }
    }
    if (event.type === 'agent-preset/selected' && event.data?.agentPreset) {
      state.current.agentPreset = event.data.agentPreset
    }
    if (event.type === 'permission/preset' && event.data?.preset) {
      state.current.permission = event.data.preset
    }
    if (event.type === 'turn/start') {
      state.current.running = true
      state.turnStartedAt = event.time || Date.now()
    }
    if (event.type === 'turn/end') {
      state.current.running = false
      state.turnStartedAt = null
    }
    if (state.view === 'chat') {
      if (event.type === 'assistant/message' || event.type === 'user/message' || event.type === 'turn/end') {
        render()
      } else if (event.type === 'tool/call') {
        const chat = document.getElementById('chat')
        if (chat) {
          chat.append(toolRow(event.data))
          scrollToBottom()
        }
      } else if (event.type === 'tool/result') {
        attachToolResult(event.data)
      }
    }
    return
  }
  if (frame.type === 'assistant-stream') {
    const inner = frame.frame
    if (!inner) return
    if (inner.type === 'start') {
      state.live = { text: '', reasoning: '', streaming: true }
      return
    }
    if (inner.type === 'chunk') {
      const chunk = inner.chunk || {}
      if (!state.live) state.live = { text: '', reasoning: '', streaming: true }
      if (chunk.type === 'text-delta') state.live.text += chunk.text || ''
      else if (chunk.type === 'reasoning-delta') state.live.reasoning += chunk.text || ''
      state.live.streaming = true
      updateLive()
      return
    }
    if (inner.type === 'end') {
      if (state.live) state.live.streaming = false
      updateLive()
    }
  }
}

function updateLive() {
  if (state.view !== 'chat' || !state.live) return
  const chat = document.getElementById('chat')
  if (!chat) return
  const hasContent = Boolean(state.live.text || state.live.reasoning)
  if (hasContent) document.getElementById('thinking-row')?.remove()
  let bubble = document.getElementById('live-bubble')
  if (!bubble && hasContent) {
    const row = el('div', { class: 'row assistant' }, [
      assistantAvatar(),
      el('div', { class: 'bubble', id: 'live-bubble' }, [
        el('div', { id: 'live-text', class: 'live-text' }),
        el('div', { id: 'live-reasoning', class: 'reasoning', hidden: 'hidden' }),
      ]),
    ])
    chat.append(row)
    bubble = row.querySelector('#live-bubble')
  }
  const textNode = document.getElementById('live-text')
  if (textNode) {
    textNode.textContent = state.live.text
    textNode.classList.toggle('streaming', Boolean(state.live.streaming && state.live.text))
  }
  const reasoningNodeEl = document.getElementById('live-reasoning')
  if (reasoningNodeEl) {
    reasoningNodeEl.hidden = !state.live.reasoning
    reasoningNodeEl.textContent = state.live.reasoning
  }
  if (chatAtBottom(chat)) scrollToBottom()
  refreshJumpButton()
}

async function openSession(id) {
  const summary = state.sessions.find((session) => session.id === id)
  state.current = summary ? { ...summary } : { id, title: '' }
  state.progress = emptyProgress()
  state.inbox = { 'next-turn': [], 'next-step': [] }
  state.queueEditing = null
  goalActivationRead += 1
  state.tasksExpanded = false
  state.statsExpanded = false
  state.events = []
  state.snapshotAt = null
  state.cursor = null
  state.hasMore = false
  state.preserveScroll = null
  state.turnStartedAt = null
  state.live = null
  state.view = 'chat'
  localStorage.setItem('ccdsh_last_session', id)
  render()
  forceScrollToBottom()
  openStream(id)
  // If the stream never delivers its snapshot (offline, host hiccup), fall back
  // to the ordinary empty transcript instead of loading forever.
  setTimeout(() => {
    if (!state.snapshotAt && state.view === 'chat' && state.current?.id === id) {
      state.snapshotAt = 'timeout'
      render()
    }
  }, 4000)
  // Cold summaries carry no modelSelection projection: fetch the Host's
  // authoritative selection so the header shows the real model immediately,
  // even before (or without) the first snapshot frame.
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(id)}/model`)
    const selection = result?.selection
    if (selection?.provider && selection?.model && state.current?.id === id) {
      state.current.model = {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      }
      refreshSessionMeta()
      if (state.view === 'chat') render()
    }
  } catch {
    /* lib layer may predate this endpoint; the snapshot frame still corrects */
  }
}

/**
 * Archive every blank session the list hides. Archiving (not deleting) matches
 * the desktop: the rows disappear from both surfaces, stay recoverable through
 * the desktop's archived filter, and never touch sessions with real content.
 * Two taps instead of confirm(): the APK's WebChromeClient does not implement
 * onJsConfirm, so window.confirm would silently cancel there.
 */
let cleanupArmed = 0
async function cleanupBlanks(event) {
  const button = event?.currentTarget
  const targets = state.sessions.filter(
    (session) => session.blank && session.id !== state.current?.id && session.origin !== 'subagent',
  )
  if (!targets.length) return
  if (!button || Date.now() > cleanupArmed) {
    cleanupArmed = Date.now() + 4000
    if (button) {
      button.textContent = `再点一次确认清理 ${targets.length} 个空会话`
      setTimeout(() => {
        if (button.isConnected) button.textContent = `清理 ${targets.length} 个空会话（从未发过消息，桌面端不显示）`
      }, 4000)
    }
    return
  }
  cleanupArmed = 0
  let ok = 0
  for (const session of targets) {
    try {
      await api(`/api/sessions/${encodeURIComponent(session.id)}/archive`, { method: 'POST', body: {} })
      ok += 1
    } catch {
      /* keep going; the failed row simply stays */
    }
  }
  toast(`已清理 ${ok}/${targets.length} 个空会话`)
  await refreshAll()
}

async function archiveCurrent() {
  const session = state.current
  if (!session) return
  try {
    await api(`/api/sessions/${encodeURIComponent(session.id)}/archive`, { method: 'POST', body: {} })
    toast('已归档')
    closeStream()
    state.sessions = state.sessions.filter((item) => item.id !== session.id)
    state.view = 'sessions'
    state.current = null
    render()
  } catch (error) {
    toast('归档失败：' + error.message)
  }
}

function newSession() {
  const workspaces = state.workspaces || []
  const choose = (body) => async () => {
    try {
      const created = await api('/api/sessions', { method: 'POST', body })
      const session = { id: created.sessionId, title: '', running: false, updatedAt: Date.now() }
      state.sessions.unshift(session)
      openSession(session.id)
    } catch (error) {
      toast('新建失败：' + error.message)
    }
  }
  openSheet((close) => [
    el('h2', { text: '在哪个工作区新建会话' }),
    ...workspaces.map((workspace) =>
      el('button', {
        class: 'option',
        onclick: () => {
          close()
          choose({ workspaceId: workspace.id })()
        },
      }, [
        el('div', { class: 'name' }, [
          el('div', { text: workspace.title || workspace.path }),
          el('div', { class: 'desc', text: workspace.path || '' }),
        ]),
      ]),
    ),
    el('button', {
      class: 'option',
      onclick: () => {
        close()
        choose(state.current?.cwd ? { cwd: state.current.cwd } : {})()
      },
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: '最近使用的工作区' }),
        el('div', { class: 'desc', text: state.current?.cwd || '自动选一个最近活跃的工作区' }),
      ]),
    ]),
  ])
}

/* ------------------------------------------------------------------ sheets */

/** The sheet currently on screen, so the Android back gesture can close it. */
let activeSheet = null
/** The open full-screen image preview, if any. */
let activeViewer = null
/** The composer currently in the DOM (stream frames rebuild it). */
let liveComposer = null

function openSheet(builder) {
  const mask = el('div', { class: 'sheet-mask', onclick: (event) => { if (event.target === mask) close() } })
  const sheet = el('div', { class: 'sheet' }, [
    el('div', { class: 'sheet-grab' }),
    ...builder(close),
    el('button', { class: 'sheet-cancel', type: 'button', onclick: close }, '取消'),
  ])
  mask.append(sheet)
  document.body.append(mask)
  activeSheet = mask
  function close() {
    mask.remove()
    if (activeSheet === mask) activeSheet = null
  }
  return close
}

function serverSheet(close) {
  const info = state.server || {}
  const urls = info.urls || []
  return [
    el('h2', { text: '这台电脑' }),
    el('div', { class: 'option' }, [el('div', { class: 'name' }, [
      el('div', { text: info.name || 'dsh-PEC 网关' }),
      el('div', { class: 'desc', text: urls.map((u) => u.url).join('  ·  ') }),
    ])]),
    el('div', { class: 'divider' }),
    // 额度与用量 needs at least one of the desktop's local quota modules. A
    // release build has neither, so the entry is hidden rather than opening a
    // panel that can only say "本机专有功能".
    (featureAvailable('quota.wb') || featureAvailable('quota.qwen'))
      ? el('button', {
        class: 'option',
        onclick: () => {
          close()
          openUsagePanel()
        },
      }, [
        el('div', { class: 'name' }, [
          el('div', { text: '额度与用量' }),
          el('div', { class: 'desc', text: 'WorkBuddy 积分 · 千问 Token Plan' }),
        ]),
      ])
      : null,
    el('button', {
      class: 'option',
      onclick: () => {
        close()
        openSheet(pluginsSheet)
      },
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: '插件管理' }),
        el('div', { class: 'desc', text: `${(state.plugins || []).filter((p) => p.enabled).length} / ${(state.plugins || []).length} 已启用` }),
      ]),
    ]),
    el('button', {
      class: 'option',
      onclick: () => {
        close()
        openSchedulesPanel()
      },
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: '计划任务' }),
        el('div', { class: 'desc', text: '这台电脑上的定时提醒' }),
      ]),
    ]),
    el('button', {
      class: 'option',
      onclick: () => {
        close()
        openSettingsPanel()
      },
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: 'DSH 设置' }),
        el('div', { class: 'desc', text: '主题、语言、权限默认值、模型默认值等' }),
      ]),
    ]),
    el('button', {
      class: 'option',
      onclick: () => {
        close()
        refreshAll().then(() => toast('已刷新'))
      },
    }, [el('div', { class: 'name', text: '刷新会话与插件' })]),
    el('button', {
      class: 'option',
      onclick: () => {
        try {
          window.CCDSH?.forget?.()
        } catch {}
        localStorage.removeItem('ccdsh_token')
        close()
        renderPairing('已从手机端断开，请重新输入电脑上的配对码')
      },
    }, [el('div', { class: 'name', text: '断开并重新配对' })]),
  ]
}

async function refreshAll() {
  try {
    const bootstrap = await api('/api/bootstrap')
    state.sessions = bootstrap.sessions?.items || state.sessions
    state.archivedIds = bootstrap.sessions?.archivedSessionIds || state.archivedIds
    state.models = bootstrap.models?.groups ? bootstrap.models : state.models
    state.presets = Array.isArray(bootstrap.presets) ? bootstrap.presets : state.presets
    state.workspaces = Array.isArray(bootstrap.workspaces) ? bootstrap.workspaces : state.workspaces
    state.permissions = bootstrap.permissions || state.permissions
    state.plugins = Array.isArray(bootstrap.plugins) ? bootstrap.plugins : state.plugins
    state.approvals = bootstrap.approvals || state.approvals
    render()
  } catch (error) {
    toast('刷新失败：' + error.message)
  }
}

function permissionSheet(close) {
  const options = state.permissions?.options || []
  const current = state.current?.permission || state.permissions?.defaultPreset
  return [
    el('h2', { text: '权限模式（沙箱 + 审批）' }),
    ...options.map((option) =>
      el('button', {
        class: `option${option.id === current ? ' sel' : ''}`,
        onclick: async () => {
          try {
            await api(`/api/sessions/${encodeURIComponent(state.current.id)}/permission`, {
              method: 'POST',
              body: { preset: option.id },
            })
            state.current.permission = option.id
            close()
            refreshSessionMeta()
            toast('已切换到 ' + (option.name || option.id))
          } catch (error) {
            toast('切换失败：' + error.message)
          }
        },
      }, [
        el('div', { class: 'name' }, [
          el('div', { text: option.name || option.id }),
          el('div', { class: 'desc', text: option.description || [option.sandbox, option.approval].filter(Boolean).join(' · ') }),
        ]),
        option.id === current ? el('div', { class: 'check', text: '✓' }) : null,
      ]),
    ),
    options.length === 0 ? el('div', { class: 'small', text: '电脑上没有可用的权限预设' }) : null,
  ]
}

function pluginsSheet(close) {
  const items = (state.plugins || [])
    .filter((plugin) => !plugin.readOnly)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || String(a.moduleName).localeCompare(String(b.moduleName)))
  return [
    el('h2', { text: '插件' }),
    el('div', { class: 'small', text: '开关立即作用到电脑上的 DSH；个别插件需要重启 DSH 才生效。系统插件不在列表里。' }),
    ...items.map((plugin) =>
      el('button', {
        class: 'option',
        onclick: async () => {
          try {
            const result = await api(`/api/plugins/${encodeURIComponent(plugin.entryId)}/toggle`, {
              method: 'POST',
              body: { enabled: !plugin.enabled },
            })
            plugin.enabled = !plugin.enabled
            close()
            openSheet(pluginsSheet)
            toast(result.application === 'restart-required' ? '已保存，重启 DSH 后生效' : plugin.enabled ? '已启用' : '已停用')
          } catch (error) {
            toast('操作失败：' + error.message)
          }
        },
      }, [
        el('div', { class: 'name' }, [
          el('div', { text: plugin.moduleName || plugin.entryId }),
          el('div', { class: 'desc', text: plugin.readOnly ? '由系统管理，不能在这里开关' : plugin.phase || '' }),
        ]),
        el('div', { class: `chip${plugin.enabled ? ' on' : ''}`, text: plugin.enabled ? '启用' : '停用' }),
      ]),
    ),
    items.length === 0 ? el('div', { class: 'small', text: '没有读取到插件列表' }) : null,
  ]
}

function sessionSheet(close) {
  const rename = () => {
    const input = el('input', { value: state.current.title || '', placeholder: '会话标题' })
    const sheet = openSheet((done) => [
      el('h2', { text: '重命名会话' }),
      el('div', { class: 'field' }, [input]),
      el('button', {
        class: 'btn',
        onclick: async () => {
          try {
            await api(`/api/sessions/${encodeURIComponent(state.current.id)}/rename`, {
              method: 'POST',
              body: { title: input.value.trim() },
            })
            state.current.title = input.value.trim()
            const summary = state.sessions.find((session) => session.id === state.current.id)
            if (summary) summary.title = state.current.title
            done()
            close()
            render()
          } catch (error) {
            toast('重命名失败：' + error.message)
          }
        },
      }, '保存'),
    ])
  }
  const decisions = [
    ['新建会话', () => { close(); newSession() }, false],
    ['工作区文件', () => { close(); openFilesPanel() }, false],
    ['终端', () => { close(); openTerminalPanel() }, false],
    ['目标（Goal）', () => { close(); openGoalPanel() }, false],
    ['切换模型', () => { close(); openSheet(modelSheet) }, false],
    ['切换模式（预设）', () => { close(); openSheet(presetSheet) }, false],
    ['权限模式', () => { close(); openSheet(permissionSheet) }, false],
    ['远程审批', () => { close(); openSheet(approvalSheet) }, false],
    ['重命名', () => { close(); rename() }, false],
    ['归档（从列表移除）', () => { close(); archiveCurrent() }, true],
  ]
  return [
    el('h2', { text: '会话操作' }),
    ...decisions.map(([label, action, danger]) => el('button', {
      class: 'option' + (danger ? ' danger' : ''),
      onclick: action,
    }, [el('div', { class: 'name', text: label })])),
  ]
}

function modelSheet(close) {
  const selection = state.current?.model || state.models.default
  const rows = []
  if (state.models.failures?.length) {
    rows.push(el('div', { class: 'small', text: '部分模型不可用：' + state.models.failures.map((f) => f.name || f.id).join('、') }))
  }

  const apply = async (provider, model, reasoningEffort) => {
    try {
      const body = { provider, model }
      if (reasoningEffort) body.reasoningEffort = reasoningEffort
      await api(`/api/sessions/${encodeURIComponent(state.current.id)}/model`, { method: 'POST', body })
      state.current.model = body
      close()
      refreshSessionMeta()
      toast(`已切换到 ${model}${reasoningEffort ? ' · ' + reasoningEffort : ''}`)
    } catch (error) {
      toast('切换失败：' + error.message)
    }
  }

  for (const group of state.models.groups) {
    rows.push(el('h2', { text: group.name }))
    for (const model of group.models) {
      const selected = isSelectedModel(group.id, model.id, selection)
      const efforts = model.reasoning?.efforts || []
      // Tapping the model itself picks the highest effort tier when the model
      // has one: an unselected effort would otherwise fall through to the
      // protocol default (often no reasoning), which surprises people.
      const highestEffort = efforts.length
        ? (efforts[efforts.length - 1].id || efforts[efforts.length - 1].value || efforts[efforts.length - 1])
        : undefined
      rows.push(
        el('button', {
          class: `option${selected ? ' sel' : ''}`,
          onclick: () => apply(group.id, model.id, selected ? selection.reasoningEffort : highestEffort),
        }, [
          el('div', { class: 'name' }, [
            el('div', { text: model.name }),
            model.description ? el('div', { class: 'desc', text: model.description }) : null,
          ]),
          selected ? el('div', { class: 'check', text: '✓' }) : null,
        ]),
      )
      if (efforts.length) {
        const currentEffort = selected
          ? selection.reasoningEffort || model.reasoning?.defaultEffort || ''
          : ''
        rows.push(
          el('div', { class: 'effort-row' }, [
            el('span', { class: 'effort-label', text: '推理' }),
            ...efforts.map((effort) => {
              const id = effort.id || effort.value || effort
              const name = effort.name || effort.label || id
              return el('button', {
                class: `chip${currentEffort === id ? ' on' : ''}`,
                onclick: () => apply(group.id, model.id, id),
              }, [name])
            }),
          ]),
        )
      }
    }
  }
  if (!rows.length) rows.push(el('div', { class: 'small', text: '没有可用模型' }))
  return [el('h2', { text: '选择模型' }), ...rows]
}

function presetSheet(close) {
  const current = state.current?.agentPreset || state.current?.projections?.agentPreset
  const rows = state.presets.map((preset) =>
    el('button', {
      class: `option${preset.id === current ? ' sel' : ''}`,
      onclick: async () => {
        try {
          await api(`/api/sessions/${encodeURIComponent(state.current.id)}/preset`, {
            method: 'POST',
            body: { preset: preset.id },
          })
          state.current.agentPreset = preset.id
          close()
          refreshSessionMeta()
          toast('已切换到 ' + preset.name)
        } catch (error) {
          toast('切换失败：' + error.message)
        }
      },
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: preset.name || preset.id }),
        preset.description ? el('div', { class: 'desc', text: preset.description }) : null,
      ]),
      preset.id === current ? el('div', { class: 'check', text: '✓' }) : null,
    ]),
  )
  if (!rows.length) rows.push(el('div', { class: 'small', text: '没有可切换的预设' }))
  return [el('h2', { text: '模式 / 预设' }), ...rows]
}

function approvalSheet(close) {
  const armed = state.approvals.armedUntil > Date.now()
  const forced = Boolean(state.approvals.forced)
  const desktop = Boolean(state.approvals.desktopAttached)

  const arm = async (minutes, force) => {
    try {
      const result = await api('/api/approvals/arm', { method: 'POST', body: { minutes, force } })
      state.approvals.armedUntil = result.armedUntil || 0
      state.approvals.forced = Boolean(result.forced)
      state.approvals.desktopAttached = Boolean(result.desktopAttached)
      close()
      refreshSessionMeta()
      toast(force ? '已强制接管，电脑端可能留弹窗' : '已接管审批 30 分钟')
    } catch (error) {
      toast('设置失败：' + error.message)
    }
  }

  return [
    el('h2', { text: '远程审批' }),
    el('div', { class: 'small', text: '接管后，需要你批准的工具调用会推到手机，直接允许或拒绝；到期自动交还电脑。' }),
    el('div', { class: 'small', style: 'margin-top:6px', text: desktop ? '电脑端页面在线：普通接管会把审批留给电脑，避免电脑上留下点不掉的弹窗。' : '电脑端页面不在线：接管后审批会直接出现在手机上。' }),
    el('button', {
      class: 'option',
      onclick: () => arm(30, false),
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: armed && !forced ? '延长接管 30 分钟' : '接管审批 30 分钟' }),
        el('div', { class: 'desc', text: '电脑端在线时由电脑处理；不在线时推到手机' }),
      ]),
    ]),
    el('button', {
      class: 'option',
      onclick: () => arm(30, true),
    }, [
      el('div', { class: 'name' }, [
        el('div', { text: armed && forced ? '延长强制接管 30 分钟' : '强制接管（人在外面时用）' }),
        el('div', { class: 'desc', text: '即使电脑端在线也由手机决定；电脑上可能留下一个待处理的弹窗' }),
      ]),
    ]),
    armed
      ? el('button', {
        class: 'option',
        onclick: async () => {
          try {
            await api('/api/approvals/arm', { method: 'POST', body: { minutes: 0 } })
            state.approvals.armedUntil = 0
            state.approvals.forced = false
            close()
            refreshSessionMeta()
            toast('已交还电脑审批')
          } catch (error) {
            toast('失败：' + error.message)
          }
        },
      }, [el('div', { class: 'name', text: '交还电脑审批' })])
      : null,
  ]
}

/* ------------------------------------------------------------------ panels */

let lastOpen = { key: '', at: 0 }

/** Ignore a second opening of the same panel within half a second (double tap). */
function guardOpen(key) {
  const now = Date.now()
  if (lastOpen.key === key && now - lastOpen.at < 500) return false
  lastOpen = { key, at: now }
  return true
}

/** Open panels, newest last, so the Android back gesture closes the top one. */
const panelStack = []

function panelShell({ title, subtitle, right = [] }) {
  const titleEl = el('b', { text: title })
  const subtitleEl = el('span', { text: subtitle || '' })
  const body = el('div', { class: 'panel-body' })
  const panel = el('div', { class: 'panel' }, [
    el('div', { class: 'panel-head' }, [
      el('button', { class: 'icon-btn', onclick: () => view.close() }, [svg(ICON.back)]),
      el('div', { class: 'panel-title' }, [titleEl, subtitleEl]),
      ...right,
    ]),
    body,
  ])
  document.body.append(panel)
  const view = {
    panel,
    body,
    close() {
      panel.remove()
      const index = panelStack.indexOf(view)
      if (index >= 0) panelStack.splice(index, 1)
    },
    setTitle(value, sub) {
      titleEl.textContent = value
      if (sub !== undefined) subtitleEl.textContent = sub
    },
    setRight(nodes) {
      const head = panel.querySelector('.panel-head')
      while (head.children.length > 2) head.lastChild.remove()
      for (const node of nodes) head.append(node)
    },
  }
  panelStack.push(view)
  return view
}

/* ---------------------------------------------------------------- usage */

/**
 * WorkBuddy 积分 and 千问 Token Plan quota, read through the desktop gateway.
 * The desktop shows both as composer pills; the phone gets one panel so neither
 * number is hidden behind a menu of its own.
 */
function openUsagePanel() {
  const wbEnabled = featureAvailable('quota.wb')
  const qwenEnabled = featureAvailable('quota.qwen')
  const anyEnabled = wbEnabled || qwenEnabled
  const panel = panelShell({ title: '额度与用量', subtitle: 'WorkBuddy · 千问 Token Plan' })
  const refresh = el('button', {
    class: 'icon-btn',
    'aria-label': '刷新额度',
    title: '刷新额度',
    onclick: () => load(true),
  }, [svg(ICON.refresh)])
  if (anyEnabled) panel.setRight([refresh])

  const muted = (text) => el('div', { class: 'usage-muted', text })
  const wbCard = wbEnabled ? el('div', { class: 'usage-card' }) : null
  const qwenCard = qwenEnabled ? el('div', { class: 'usage-card' }) : null
  // Each card is only mounted when its module exists on the desktop; with both
  // missing (release build) the entry is hidden, but a direct URL/deep state
  // still gets a plain explanation instead of an empty panel.
  panel.body.append(...[wbCard, qwenCard].filter(Boolean))
  if (!anyEnabled) panel.body.append(muted('这台电脑上没有安装额度查询（本机专有功能）。'))

  const staleHint = (error) => {
    const message = String(error?.message || error)
    if (error?.code === 503 || /feature-not-installed/.test(message)) {
      return '本机专有功能：电脑端没有安装这个模块'
    }
    if (error?.code === 404 || /not-found|HTTP 404/.test(message)) {
      return '电脑端网关还是旧版本：重启桌面版 dsh 后可用'
    }
    return message
  }
  const row = (label, value, extra) =>
    el('div', { class: 'usage-row' }, [
      el('span', { class: 'usage-label', text: label }),
      el('span', { class: 'usage-value', text: value }),
      extra ? el('span', { class: 'usage-extra', text: extra }) : null,
    ])
  const bar = (usedPercent) => {
    const width = Math.max(2, Math.min(100, Number(usedPercent) || 0))
    return el('div', { class: 'usage-bar' }, [el('i', { style: `width:${width}%` })])
  }
  const remainingText = (used) => `${Math.round((100 - (Number(used) || 0)) * 10) / 10}%`
  const expiryText = (ms) => {
    if (!ms) return ''
    try {
      return new Date(ms).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) + ' 到期'
    } catch {
      return ''
    }
  }

  function renderWb(data) {
    const regions = Array.isArray(data?.regions) ? data.regions : []
    const head = el('div', { class: 'usage-head' }, [
      el('b', { text: 'WorkBuddy' }),
      el('span', { class: 'usage-extra', text: regions.some((entry) => entry.ok) ? '积分余额' : '未登录' }),
    ])
    const cards = regions.map((entry) => {
      const name = entry.region === 'global' ? '国际版' : '国内版'
      if (!entry.ok || !entry.credits) {
        return el('div', { class: 'usage-region' }, [
          el('div', { class: 'usage-region-head' }, [
            el('b', { text: name }),
            el('span', { class: 'usage-extra', text: entry.error || '未登录' }),
          ]),
        ])
      }
      const credits = entry.credits
      const checkin = entry.checkin
      return el('div', { class: 'usage-region' }, [
        el('div', { class: 'usage-region-head' }, [
          el('b', { text: name }),
          el('span', { class: 'usage-extra', text: entry.accountName || '' }),
        ]),
        el('div', { class: 'usage-big' }, [el('b', { text: String(credits.total) }), el('span', { text: ' 积分' })]),
        ...(credits.packages || []).slice(0, 4).map((pkg) =>
          row(pkg.name, `${pkg.remain} / ${pkg.size || '?'}`, expiryText(pkg.expiresAtMs))),
        checkin && checkin.active
          ? el('div', { class: 'usage-checkin' }, [
            el('span', {
              text: checkin.todayCheckedIn
                ? `今日已签到 · 连续 ${checkin.streakDays} 天`
                : `今日未签到 · 连续 ${checkin.streakDays} 天`,
            }),
            checkin.todayCheckedIn ? null : el('span', { class: 'usage-extra', text: `可领 ${checkin.dailyCredit} 积分` }),
          ])
          : null,
      ])
    })
    return [head, ...(cards.length ? cards : [muted('这台电脑没有 WorkBuddy 账号')])]
  }

  function renderQwen(data) {
    const windows = Array.isArray(data?.windows) ? data.windows : []
    const primary = data?.primary || windows[0] || null
    const head = el('div', { class: 'usage-head' }, [el('b', { text: '千问 Token Plan' })])
    if (!data?.ok && data?.error) return [head, muted(String(data.error))]
    return [
      head,
      primary
        ? el('div', { class: 'usage-big' }, [el('b', { text: remainingText(primary.usedPercent) }), el('span', { text: ' 剩余' })])
        : null,
      ...windows.map((win) =>
        el('div', { class: 'usage-window' }, [
          el('div', { class: 'usage-row' }, [
            el('span', { class: 'usage-label', text: win.label || 'quota' }),
            el('span', { class: 'usage-value', text: `${Number(win.usedPercent) || 0}% 已用` }),
          ]),
          bar(win.usedPercent),
          win.resetsIn || win.resetsAt
            ? el('div', { class: 'usage-extra', text: win.resetsIn ? `${win.resetsIn} 后重置` : `重置 ${win.resetsAt}` })
            : null,
        ])),
      data.cached ? muted('缓存数据；点右上角刷新强制更新') : null,
    ].filter(Boolean)
  }

  async function loadWb(force) {
    wbCard.replaceChildren(muted('正在读取 WorkBuddy 积分…'))
    try {
      const data = await api('/api/quota/wb' + (force ? '?refresh=1' : ''))
      wbCard.replaceChildren(...renderWb(data))
    } catch (error) {
      wbCard.replaceChildren(
        el('div', { class: 'usage-head' }, [el('b', { text: 'WorkBuddy' })]),
        muted(staleHint(error)),
      )
    }
  }

  async function loadQwen(force) {
    qwenCard.replaceChildren(muted('正在读取千问额度…'))
    try {
      const data = await api('/api/quota/qwen' + (force ? '?refresh=1' : ''))
      qwenCard.replaceChildren(...renderQwen(data))
    } catch (error) {
      qwenCard.replaceChildren(
        el('div', { class: 'usage-head' }, [el('b', { text: '千问 Token Plan' })]),
        muted(staleHint(error)),
      )
    }
  }

  function load(force = false) {
    if (wbEnabled) loadWb(force)
    if (qwenEnabled) loadQwen(force)
  }

  load()
}

/**
 * Android back: close the top panel, then a sheet, then leave the chat. Only a
 * back gesture at the session list returns false, which lets the shell ask
 * whether to quit.
 */
/** Remove every cached blob URL after a reload leaves them unreachable. */
window.addEventListener('pagehide', () => {
  for (const draft of DRAFTS.values()) {
    releaseImages(draft.images)
    draft.images = []
  }
})

window.__ccdshBack = () => {
  // The image preview covers everything; back closes it before any sheet.
  if (activeViewer) {
    activeViewer()
    return true
  }
  // A sheet is painted above the panel that opened it, so it is consumed first.
  if (activeSheet) {
    activeSheet.remove()
    activeSheet = null
    return true
  }
  const top = panelStack[panelStack.length - 1]
  if (top) {
    top.close()
    return true
  }
  if (state.view === 'chat') {
    closeStream()
    state.view = 'sessions'
    state.current = null
    render()
    return true
  }
  return false
}

/* ------------------------------------------------------------------ files */

function openFilesPanel(startPath = '') {
  if (!guardOpen('files')) return null
  const view = panelShell({ title: '工作区文件', subtitle: '读取中…' })
  const sessionId = state.current?.id || ''

  async function load(pathValue) {
    view.setTitle('工作区文件', pathValue || '（会话工作目录）')
    view.body.replaceChildren(el('div', { class: 'empty', text: '读取中…' }))
    try {
      const data = await api(`/api/files?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(pathValue || '')}`)
      const rows = []
      if (data.parent !== null && data.parent !== undefined) {
        rows.push(
          el('button', { class: 'file-row', onclick: () => load(data.parent) }, [
            el('div', { class: 'ftype', text: '↑' }),
            el('div', { class: 'fname', text: '..' }),
          ]),
        )
      }
      for (const entry of data.entries || []) {
        const isDir = entry.kind === 'dir' || entry.kind === 'directory'
        rows.push(
          el('button', {
            class: 'file-row',
            onclick: () => (isDir ? load(entry.path) : previewFile(entry.path, entry.name)),
          }, [
            el('div', { class: 'ftype' }, [svg(isDir ? ICON.folder : ICON.file, 15)]),
            el('div', { class: 'fname', text: entry.name }),
            el('div', { class: 'fmeta', text: isDir ? '' : sizeLabel(entry.size) }),
          ]),
        )
      }
      if (!rows.length) rows.push(el('div', { class: 'empty', text: '这个目录是空的' }))
      view.body.replaceChildren(...rows)
      view.setTitle('工作区文件', data.path || pathValue || '')
    } catch (error) {
      view.body.replaceChildren(el('div', { class: 'empty', text: '读取失败：' + error.message }))
    }
  }

  function previewFile(pathValue, name) {
    const viewer = panelShell({ title: name || pathValue, subtitle: '读取中…' })
    api(`/api/files/read?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(pathValue)}`)
      .then((data) => {
        viewer.setTitle(name || pathValue, data.truncated ? '已截断显示' : `${(data.text || '').length} 字符`)
        viewer.body.replaceChildren(el('div', { class: 'code-view', text: data.text || '' }))
      })
      .catch((error) => {
        viewer.body.replaceChildren(el('div', { class: 'empty', text: '读取失败：' + error.message }))
      })
  }

  load(startPath)
  return view
}

function sizeLabel(size) {
  if (!size && size !== 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

/* ------------------------------------------------------------------ terminal */

function openTerminalPanel() {
  if (!guardOpen('terminal')) return null
  if (!window.Terminal) {
    toast('终端组件没加载出来，刷新页面试试')
    return null
  }
  const sessionId = state.current?.id || ''
  const cwd = state.current?.cwd || ''
  const view = panelShell({ title: '终端', subtitle: '正在打开…' })
  const host = el('div', { class: 'xterm-host' })
  view.body.style.padding = '6px'
  view.body.style.overflow = 'hidden'
  view.body.style.display = 'flex'
  view.body.style.flexDirection = 'column'
  view.body.replaceChildren(host)

  const term = new window.Terminal({
    fontSize: 12,
    fontFamily: 'ui-monospace, "Cascadia Code", Consolas, monospace',
    cursorBlink: true,
    scrollback: 3000,
    convertEol: false,
    theme: {
      background: '#080b10',
      foreground: '#c8d6f0',
      cursor: '#4f8cff',
      selectionBackground: '#26406b',
      black: '#1b2230',
      brightBlack: '#5b6b85',
    },
  })
  const FitAddonCtor = window.FitAddon?.FitAddon || window.FitAddon
  const fit = typeof FitAddonCtor === 'function' ? new FitAddonCtor() : null
  if (fit) term.loadAddon(fit)
  term.open(host)

  let source = null
  let closed = false
  let shellName = ''
  let lastOffset = 0

  const encoder = new TextEncoder()
  const toBase64 = (bytes) => {
    let binary = ''
    for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index])
    return btoa(binary)
  }
  const fromBase64 = (text) => {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  const fitNow = () => {
    if (!fit) return
    try {
      fit.fit()
    } catch {
      /* ignore */
    }
    api(`/api/term/${encodeURIComponent(sessionId)}/resize`, {
      method: 'POST',
      body: { cols: term.cols, rows: term.rows },
    }).catch(() => {})
  }

  const cleanup = (closeRemote) => {
    if (closed) return
    closed = true
    if (source) {
      source.close()
      source = null
    }
    if (closeRemote) {
      api(`/api/term/${encodeURIComponent(sessionId)}/close`, { method: 'POST', body: {} }).catch(() => {})
    }
  }

  view.setRight([
    el('button', { class: 'icon-btn', title: '关闭终端', onclick: () => { cleanup(true); view.close() } }, [svg(ICON.stop, 16)]),
  ])

  term.onData((data) => {
    if (closed) return
    api(`/api/term/${encodeURIComponent(sessionId)}/input`, {
      method: 'POST',
      body: { data: toBase64(encoder.encode(data)) },
    }).catch(() => {})
  })

  const watcher = setInterval(() => {
    if (!view.panel.isConnected) {
      clearInterval(watcher)
      cleanup(true)
    }
  }, 800)

  async function start() {
    try {
      view.setTitle('终端', '打开中…')
      const opened = await api('/api/term/open', {
        method: 'POST',
        body: { session: sessionId, cols: term.cols || 100, rows: term.rows || 30 },
      })
      shellName = opened.shell ? opened.shell.split(/[\\/]/).pop() : 'shell'
      const modeLabel = opened.mode === 'pty' ? '交互终端' : '持久 shell（兼容模式）'
      view.setTitle(modeLabel, `${shellName} · 连接中…`)
      fitNow()

      const token = state.token ? `&token=${encodeURIComponent(state.token)}` : ''
      source = new EventSource(`/api/term/${encodeURIComponent(sessionId)}/stream?from=0${token}`)
      source.addEventListener('ready', (event) => {
        try {
          const info = JSON.parse(event.data)
          view.setTitle(modeLabel, `${String(info.shell || shellName).split(/[\\/]/).pop()} · 运行中`)
        } catch {
          view.setTitle(modeLabel, '运行中')
        }
      })
      source.addEventListener('data', (event) => {
        try {
          const chunk = JSON.parse(event.data)
          const bytes = fromBase64(chunk.data)
          lastOffset = Math.max(lastOffset, chunk.offset + bytes.length)
          term.write(bytes)
        } catch {
          /* ignore a malformed frame */
        }
      })
      source.addEventListener('exit', () => {
        term.write('\r\n\x1b[2m[进程已退出]\x1b[0m\r\n')
        cleanup(false)
        view.setTitle('终端', '已退出')
      })
      source.addEventListener('error', () => {
        if (closed) return
        view.setTitle('终端', '连接中断，重试中…')
      })
      inputFocus()
    } catch (error) {
      term.write(`\r\n\x1b[31m[打开失败] ${error.message}\x1b[0m\r\n`)
      view.setTitle('终端', '打开失败')
      cleanup(false)
    }
  }

  function inputFocus() {
    try {
      term.focus()
    } catch {
      /* ignore */
    }
  }

  window.addEventListener('resize', fitNow)
  start()
  return view
}
/** Fallback: one command per request (used when no PTY backend exists). */
function openCommandPanel() {
  if (!guardOpen('command')) return null
  const sessionId = state.current?.id || ''
  const cwd = state.current?.cwd || ''
  const view = panelShell({ title: '终端（命令模式）', subtitle: cwd || '逐条执行命令' })
  let running = null // { id, cursor, timer }
  let busy = false

  const output = el('div', { class: 'term' })
  const input = el('input', {
    placeholder: '输入命令，回车执行',
    autocomplete: 'off',
    spellcheck: 'false',
    onkeydown: (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault()
        const command = input.value
        input.value = ''
        execute(command)
      }
    },
  })

  const quick = [
    ['ls', 'ls'],
    ['git status', 'git status'],
    ['pwd', 'pwd'],
    ['清屏', null],
  ]

  const wrap = el('div', { class: 'term-wrap' }, [
    output,
    el('div', { class: 'term-kbd' }, quick.map(([label, command]) =>
      el('button', {
        class: 'chip',
        onclick: () => {
          if (command === null) output.textContent = ''
          else execute(command)
        },
      }, [label]),
    )),
    el('div', { class: 'term-input' }, [
      input,
      el('button', { class: 'send', onclick: () => { const command = input.value; input.value = ''; execute(command) } }, [svg(ICON.send, 17)]),
    ]),
  ])
  view.body.style.display = 'flex'
  view.body.style.flexDirection = 'column'
  view.body.replaceChildren(wrap)
  view.setRight([
    el('button', { class: 'icon-btn', title: '结束当前命令', onclick: stopRun }, [svg(ICON.stop, 16)]),
  ])

  function write(text) {
    if (!text) return
    output.textContent += text
    output.scrollTop = output.scrollHeight
  }

  function stopRun() {
    if (!running) return toast('当前没有在运行的命令')
    api(`/api/runs/${encodeURIComponent(running.id)}/kill`, { method: 'POST', body: {} })
      .then(() => toast('已请求结束'))
      .catch((error) => toast('结束失败：' + error.message))
  }

  async function execute(command) {
    const text = String(command || '').trim()
    if (!text) return
    if (busy) return toast('上一条命令还在运行')
    busy = true
    try {
      const created = await api('/api/runs', { method: 'POST', body: { session: sessionId, command: text } })
      running = { id: created.id, cursor: 0, timer: null }
      view.setTitle('终端', '运行中…')
      running.timer = setInterval(poll, 600)
      await poll()
    } catch (error) {
      busy = false
      toast('执行失败：' + error.message)
    }
  }

  async function poll() {
    if (!running) return
    if (!view.panel.isConnected) {
      clearInterval(running.timer)
      running = null
      busy = false
      return
    }
    try {
      const data = await api(`/api/runs/${encodeURIComponent(running.id)}?cursor=${running.cursor}`)
      write(data.text || '')
      running.cursor = data.cursor ?? running.cursor
      if (!data.running) {
        clearInterval(running.timer)
        running = null
        busy = false
        view.setTitle('终端', `已完成${data.exitCode != null ? ' · 退出码 ' + data.exitCode : ''}${data.signal ? ' · ' + data.signal : ''}`)
      }
    } catch (error) {
      clearInterval(running.timer)
      running = null
      busy = false
      view.setTitle('终端', '读取失败')
      toast(error.message)
    }
  }

  write(
    `命令模式（真终端不可用时的退路）：逐条执行，工作目录 ${cwd || '会话目录'}\n` +
      `输出是纯文本，没有交互；需要交互请让电脑上启用 subprocess 的终端能力。\n\n`,
  )
  return view
}

/* ------------------------------------------------------------------ goal */

function openGoalPanel() {
  if (!guardOpen('goal')) return null
  const sessionId = state.current?.id || ''
  const view = panelShell({ title: '目标', subtitle: '读取中…' })

  const phaseLabel = {
    active: '进行中',
    paused: '已暂停',
    complete: '已完成',
    completed: '已完成',
    blocked: '受阻',
    cleared: '已清除',
  }

  async function load() {
    view.body.replaceChildren(el('div', { class: 'empty', text: '读取中…' }))
    try {
      const data = await api(`/api/goal?session=${encodeURIComponent(sessionId)}`)
      const goal = data.goal || (!data.live && state.current?.id === sessionId ? state.progress.goal : null)
      if (!goal) {
        view.setTitle('目标', '无')
        view.body.replaceChildren(
          el('div', { class: 'empty', text: data.live ? '这个会话还没有目标。\n目标由电脑端的 create_goal 建立。' : '会话没在电脑上运行，读不到目标。' }),
        )
        return
      }
      view.setTitle('目标', goal.phase === 'active' && goal.activation === 'disarmed' ? '待继续' : phaseLabel[goal.phase] || goal.phase)
      const action = (label, name, ghost = false) =>
        el('button', {
          class: 'chip' + (ghost ? '' : ' on'),
          onclick: async () => {
            try {
              await api(`/api/goal/${name}`, { method: 'POST', body: { session: sessionId } })
              toast('已' + label)
              load()
            } catch (error) {
              toast('操作失败：' + error.message)
            }
          },
        }, [label])

      const actions = []
      if (data.live && goal.phase === 'active') {
        actions.push(goal.activation === 'disarmed' ? action('继续', 'resume') : action('暂停', 'pause'))
        actions.push(action('标记完成', 'complete'))
      }
      if (data.live && (goal.phase === 'paused' || goal.phase === 'blocked')) actions.push(action('继续', 'resume'))
      if (data.live) actions.push(action('清除', 'clear', true))

      view.body.replaceChildren(
        el('div', { class: 'tool', style: 'margin:0 0 12px' }, [
          el('div', { class: 'tool-head' }, [
            el('span', { class: 'tool-name', text: phaseLabel[goal.phase] || goal.phase }),
            el('span', { class: 'tool-status', text: `${goal.roundsStarted ?? 0} / ${goal.maxGoalRounds || '∞'} 轮` }),
          ]),
          el('div', { class: 'tool-body', style: 'max-height:none' }, [goal.objective]),
          goal.blockedReason?.message
            ? el('div', { class: 'tool-body danger-text' }, ['受阻：' + goal.blockedReason.message])
            : null,
        ]),
        el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, actions),
        el('div', { class: 'small', style: 'margin-top:12px', text: data.live ? '目标会在电脑上自动续跑；暂停或清除后不再自动继续。' : '会话尚未在电脑上运行，当前显示已保存的目标。' }),
      )
    } catch (error) {
      view.body.replaceChildren(el('div', { class: 'empty', text: '读取失败：' + error.message }))
    }
  }

  load()
  return view
}

/* ------------------------------------------------------------------ schedules */

function openSchedulesPanel() {
  if (!guardOpen('schedules')) return null
  const view = panelShell({ title: '计划任务', subtitle: '读取中…' })
  view.setRight([
    el('button', { class: 'icon-btn', title: '新建提醒', onclick: () => openScheduleForm(load) }, [svg(ICON.plus, 16)]),
  ])

  async function load() {
    view.body.replaceChildren(el('div', { class: 'empty', text: '读取中…' }))
    try {
      const data = await api('/api/schedules')
      const items = data.items || []
      view.setTitle('计划任务', `${items.length} 条`)
      if (!items.length) {
        view.body.replaceChildren(el('div', { class: 'empty', text: '电脑上还没有计划任务。\n可以在电脑端用 schedule_create 建一个。' }))
        return
      }
      view.body.replaceChildren(
        ...items.map((item) =>
          el('div', { class: 'tool', style: 'margin:0 0 8px' }, [
            el('div', { class: 'tool-head' }, [
              el('span', { class: 'tool-name', text: item.title }),
              el('span', { class: 'tool-status' + (item.status === 'active' ? ' ok' : ''), text: item.status === 'active' ? '生效中' : '已停用' }),
            ]),
            el('div', { class: 'small', style: 'margin-top:6px' }, [
              item.cadence || '一次性',
              item.scheduledAt ? ` · 下次 ${formatWhen(item.scheduledAt)}` : '',
            ]),
            item.prompt ? el('div', { class: 'tool-body', text: item.prompt }) : null,
            el('div', { style: 'display:flex;gap:8px;margin-top:8px' }, [
              el('button', {
                class: 'chip danger',
                onclick: async () => {
                  try {
                    await api('/api/schedules/delete', { method: 'POST', body: { session: item.sessionId, id: item.id } })
                    toast('已删除')
                    load()
                  } catch (error) {
                    toast('删除失败：' + error.message)
                  }
                },
              }, '删除'),
            ]),
          ]),
        ),
      )
    } catch (error) {
      view.body.replaceChildren(el('div', { class: 'empty', text: '读取失败：' + error.message }))
    }
  }

  load()
  return view
}

function formatWhen(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleString()
}

/** Minimal reminder form: title, content, minutes from now. */
function openScheduleForm(reload) {
  const target = state.current || state.sessions[0]
  const title = el('input', { placeholder: '标题，例如：起来喝水' })
  const prompt = el('input', { placeholder: '提醒内容（留空就用标题）' })
  const minutes = el('input', { type: 'number', min: '1', value: '30' })
  const error = el('div', { class: 'err' })

  openSheet((close) => [
    el('h2', { text: '新建提醒' }),
    el('div', { class: 'small', text: target ? `会在「${target.title || '未命名会话'}」里提醒你` : '还没有会话，先建一个' }),
    el('div', { class: 'field' }, [el('label', { text: '标题' }), title]),
    el('div', { class: 'field' }, [el('label', { text: '内容' }), prompt]),
    el('div', { class: 'field' }, [el('label', { text: '多少分钟后' }), minutes]),
    error,
    el('button', {
      class: 'btn',
      onclick: async () => {
        if (!target) return (error.textContent = '没有可用的会话')
        try {
          await api('/api/schedules', {
            method: 'POST',
            body: {
              session: target.id,
              title: title.value.trim(),
              prompt: prompt.value.trim() || title.value.trim(),
              afterMinutes: Number(minutes.value) || 30,
            },
          })
          close()
          toast('提醒已创建')
          reload()
        } catch (cause) {
          error.textContent = '创建失败：' + cause.message
        }
      },
    }, '创建'),
  ])
}

/* ------------------------------------------------------------------ settings */

/** One provider: editable profile (name / URL / protocol / models), key, delete. */
function openProviderDetail(provider, reload) {
  const key = el('input', { placeholder: '输入新的 API Key（留空则不动）', type: 'password' })
  const display = el('input', { value: provider.displayName || '' })
  const baseURL = el('input', { value: provider.baseURL || '' })
  const models = el('textarea', { rows: '4', class: 'form-code' })
  models.value = provider.models.map((model) => (model.name && model.name !== model.id ? `${model.id} ${model.name}` : model.id)).join('\n')
  const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages']
  const protocol = el('select', {}, protocols.map((value) =>
    el('option', { value, selected: value === (provider.api || protocols[0]) ? 'selected' : null }, [value]),
  ))
  const error = el('div', { class: 'err' })

  openSheet((close) => [
    el('h2', { text: provider.route }),
    el('div', { class: 'kv' }, [
      el('span', { text: 'API Key' }),
      el('span', { text: provider.keyConfigured ? `已配置（${provider.keyRef}）` : '未配置' }),
    ]),
    el('div', { class: 'field' }, [el('label', { text: '显示名称' }), display]),
    el('div', { class: 'field' }, [el('label', { text: '接口地址 baseURL' }), baseURL]),
    el('div', { class: 'field' }, [el('label', { text: '协议' }), protocol]),
    el('div', { class: 'field' }, [el('label', { text: '模型（每行一个：id 或 id 显示名）' }), models]),
    error,
    el('button', {
      class: 'btn',
      onclick: async () => {
        error.textContent = ''
        try {
          await api('/api/providers/update', {
            method: 'POST',
            body: {
              route: provider.route,
              displayName: display.value,
              baseURL: baseURL.value,
              api: protocol.value,
              models: models.value,
            },
          })
          close()
          toast('已保存 ' + provider.route)
          reload()
        } catch (cause) {
          error.textContent = '保存失败：' + cause.message
        }
      },
    }, '保存配置'),
    el('button', {
      class: 'btn secondary',
      onclick: async () => {
        error.textContent = ''
        try {
          await api('/api/providers/key', {
            method: 'POST',
            body: { route: provider.route, apiKey: key.value },
          })
          close()
          toast(key.value.trim() ? '密钥已更新' : '密钥已清除')
          reload()
        } catch (cause) {
          error.textContent = '保存失败：' + cause.message
        }
      },
    }, '保存密钥'),
    el('button', {
      class: 'btn danger',
      onclick: async () => {
        try {
          await api('/api/providers/delete', { method: 'POST', body: { route: provider.route } })
          close()
          toast('已删除 ' + provider.route)
          reload()
        } catch (cause) {
          error.textContent = '删除失败：' + cause.message
        }
      },
    }, '删除供应商'),
  ])
}

/** Create one llm-pi-ai route: fetch the endpoint's models, pick, then save. */
function openProviderForm(meta, reload) {
  const route = el('input', { placeholder: 'my-provider', autocapitalize: 'off', autocorrect: 'off' })
  const display = el('input', { placeholder: '显示名称（可留空）' })
  const baseURL = el('input', { placeholder: 'https://api.example.com/v1' })
  const key = el('input', { placeholder: 'sk-...', type: 'password' })
  const protocols = meta.protocols?.length ? meta.protocols : ['openai-completions']
  const protocol = el('select', {}, protocols.map((value) =>
    el('option', { value, selected: value === protocols[0] ? 'selected' : null }, [value]),
  ))
  const error = el('div', { class: 'err' })
  const picked = new Set()
  const sheetBody = { save: null }

  const fetchButton = el('button', {
    class: 'btn secondary',
    onclick: () => fetchModels(),
  }, '获取模型')

  async function fetchModels() {
    error.textContent = ''
    const base = baseURL.value.trim()
    if (!/^https?:\/\//i.test(base)) {
      error.textContent = '请先填接口地址（http(s):// 开头）'
      return
    }
    fetchButton.disabled = true
    fetchButton.textContent = '获取中…'
    try {
      const answer = await api('/api/providers/discover', {
        method: 'POST',
        body: { baseURL: base, api: protocol.value, apiKey: key.value },
      })
      const found = answer.models || []
      if (!found.length) {
        error.textContent = '该端点没有返回任何模型'
        return
      }
      renderPickList(found)
    } catch (cause) {
      error.textContent = '获取失败：' + cause.message
    } finally {
      fetchButton.disabled = false
      fetchButton.textContent = '获取模型'
    }
  }

  /** Checkbox list of advertised models; picked ids feed the create call. */
  function renderPickList(found) {
    document.getElementById('provider-pick')?.remove()
    picked.clear()
    const rows = found.map((model) => {
      picked.add(model.id)
      return el('button', {
        class: 'option sel',
        onclick: (event) => {
          const on = picked.has(model.id)
          if (on) picked.delete(model.id)
          else picked.add(model.id)
          event.currentTarget.classList.toggle('sel', !on)
        },
      }, [
        el('div', { class: 'name' }, [
          el('div', { text: model.id }),
          model.name && model.name !== model.id ? el('div', { class: 'desc', text: model.name }) : null,
        ]),
        el('div', { class: 'check', text: '✓' }),
      ])
    })
    const block = el('div', { id: 'provider-pick' }, [
      el('div', { class: 'small', style: 'margin:10px 6px 2px', text: `获取到 ${found.length} 个模型，点一下取消不要的：` }),
      ...rows,
    ])
    if (sheetBody.save) sheetBody.save.parentNode.insertBefore(block, sheetBody.save)
  }

  openSheet((close) => [
    el('h2', { text: '添加供应商' }),
    el('div', { class: 'small', text: '填好地址和密钥后点「获取模型」，勾选要用的模型再创建；不用发现也可以手动输模型（每行一个 id）。' }),
    el('div', { class: 'field' }, [el('label', { text: '路由名（小写，仅字母数字与连字符）' }), route]),
    el('div', { class: 'field' }, [el('label', { text: '显示名称' }), display]),
    el('div', { class: 'field' }, [el('label', { text: '接口地址 baseURL' }), baseURL]),
    el('div', { class: 'field' }, [el('label', { text: '协议' }), protocol]),
    el('div', { class: 'field' }, [el('label', { text: 'API Key（获取模型和创建时都用它）' }), key]),
    error,
    fetchButton,
    el('button', {
      class: 'btn',
      onmount: (node) => { sheetBody.save = node },
      onclick: async () => {
        error.textContent = ''
        try {
          const result = await api('/api/providers', {
            method: 'POST',
            body: {
              route: route.value.trim(),
              displayName: display.value.trim(),
              baseURL: baseURL.value.trim(),
              api: protocol.value,
              apiKey: key.value,
              // Picked models win; the create endpoint rejects an empty list.
              models: picked.size ? [...picked] : '',
            },
          })
          close()
          toast(`已添加 ${result.route}（${result.models} 个模型）`)
          reload()
        } catch (cause) {
          error.textContent = '创建失败：' + cause.message
        }
      },
    }, '创建'),
  ])
}

function openSettingsPanel() {
  if (!guardOpen('settings')) return null
  const view = panelShell({ title: 'DSH 设置', subtitle: '读取中…' })
  let namespaces = []
  let providers = { providers: [], protocols: [], revision: 0 }

  async function load() {
    view.body.replaceChildren(el('div', { class: 'empty', text: '读取中…' }))
    try {
      const [data, providerData] = await Promise.all([
        api('/api/settings'),
        api('/api/providers').catch(() => ({ providers: [], protocols: [], revision: 0 })),
      ])
      namespaces = data.namespaces || []
      providers = providerData || providers
      view.setTitle('DSH 设置', `${namespaces.length} 组 · ${providers.providers.length} 个供应商`)
      view.body.replaceChildren(...providerSection(), ...namespaceSection())
    } catch (error) {
      view.body.replaceChildren(el('div', { class: 'empty', text: '读取失败：' + error.message }))
    }
  }

  /** Model providers: the same llm-pi-ai routes the desktop settings page writes. */
  function providerSection() {
    const rows = [
      el('div', { class: 'small', style: 'margin:2px 4px 8px', text: '模型供应商（与电脑端「设置 → 模型」共用一份配置）' }),
    ]
    for (const provider of providers.providers) {
      rows.push(
        el('button', {
          class: 'file-row',
          onclick: () => openProviderDetail(provider, load),
        }, [
          el('div', { class: 'ftype' }, [svg(ICON.spark, 15)]),
          el('div', { class: 'fname' }, [
            el('div', { text: provider.displayName || provider.route }),
            el('div', { class: 'small', text: `${provider.route} · ${provider.baseURL}` }),
            el('div', {
              class: 'small',
              text: `${provider.models.length} 个模型 · 密钥${provider.keyConfigured ? '已配置' : '未配置'}`,
            }),
          ]),
          el('div', { class: 'fmeta', text: '›' }),
        ]),
      )
    }
    rows.push(
      el('button', {
        class: 'file-row',
        onclick: () => openProviderForm(providers, load),
      }, [
        el('div', { class: 'ftype' }, [svg(ICON.plus, 15)]),
        el('div', { class: 'fname', text: '添加供应商' }),
      ]),
    )
    rows.push(el('div', { class: 'divider' }))
    return rows
  }

  function namespaceSection() {
    if (!namespaces.length) return [el('div', { class: 'empty', text: '这个 DSH 没有可写的设置项' })]
    return namespaces.map((ns) =>
      el('button', { class: 'file-row', onclick: () => openNamespace(ns) }, [
        el('div', { class: 'ftype' }, [svg(ICON.sliders, 15)]),
        el('div', { class: 'fname', text: ns.title || ns.ns }),
        el('div', { class: 'fmeta', text: `${(ns.fields || []).length} 项` }),
      ]),
    )
  }

  function openNamespace(ns) {
    const detail = panelShell({ title: ns.title || ns.ns, subtitle: ns.ns })
    const draft = {}
    const rows = (ns.fields || []).map((field) => {
      const current = Object.prototype.hasOwnProperty.call(draft, field.key) ? draft[field.key] : field.value
      if (field.type === 'boolean') {
        const control = el('div', { class: `switch${current ? ' on' : ''}` })
        const row = el('div', {
          class: 'setting-row switch-row',
          role: 'switch',
          tabindex: '0',
          'aria-checked': String(Boolean(current)),
        }, [
          el('div', { class: 'sname' }, [el('b', { text: field.label || field.key }), field.description ? el('span', { text: field.description }) : null]),
          control,
        ])
        // The whole row toggles: a 48×28 switch alone is too small a target.
        const toggle = () => {
          const next = !control.classList.contains('on')
          control.classList.toggle('on', next)
          row.setAttribute('aria-checked', String(next))
          draft[field.key] = next
        }
        row.addEventListener('click', toggle)
        row.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          toggle()
        })
        return row
      }
      if (field.type === 'select') {
        const select = el('select', {
          onchange: (event) => {
            draft[field.key] = event.target.value
          },
        }, (field.options || []).map((option) =>
          el('option', { value: option.value, selected: option.value === current ? 'selected' : null }, option.label || option.value),
        ))
        return el('div', { class: 'setting-row' }, [
          el('div', { class: 'sname' }, [el('b', { text: field.label || field.key }), field.description ? el('span', { text: field.description }) : null]),
          select,
        ])
      }
      if (field.type === 'number') {
        const fieldInput = el('input', { type: 'number', value: current ?? '', oninput: (event) => { draft[field.key] = Number(event.target.value) } })
        return el('div', { class: 'setting-row' }, [
          el('div', { class: 'sname' }, [el('b', { text: field.label || field.key }), field.description ? el('span', { text: field.description }) : null]),
          fieldInput,
        ])
      }
      if (field.type === 'string') {
        const fieldInput = el('input', { type: 'text', value: current ?? '', oninput: (event) => { draft[field.key] = event.target.value } })
        return el('div', { class: 'setting-row' }, [
          el('div', { class: 'sname' }, [el('b', { text: field.label || field.key }), field.description ? el('span', { text: field.description }) : null]),
          fieldInput,
        ])
      }
      return el('div', { class: 'setting-row' }, [
        el('div', { class: 'sname' }, [el('b', { text: field.label || field.key }), el('span', { text: '只读：' + JSON.stringify(current).slice(0, 60) })]),
      ])
    })

    const save = el('button', {
      class: 'btn',
      onclick: async () => {
        if (!Object.keys(draft).length) return toast('没有改动')
        try {
          await api(`/api/settings/${encodeURIComponent(ns.ns)}`, {
            method: 'POST',
            body: { patch: draft, revision: ns.revision },
          })
          toast('已保存')
          detail.close()
          load()
        } catch (error) {
          toast('保存失败：' + error.message)
        }
      },
    }, '保存')

    detail.body.replaceChildren(...rows, rows.length ? el('div', { style: 'height:12px' }) : el('div', { class: 'empty', text: '这个设置组没有可编辑字段' }), save)
  }

  load()
  return view
}

/* ------------------------------------------------------------------ go */

/* Android WebView does not always resize the layout viewport when the keyboard
 * opens. When visualViewport reports a clearly shorter height, shrink the app
 * to it so the composer stays above the keyboard; otherwise leave the normal
 * 100% layout alone (a URL bar showing/hiding must not move the UI). */
function installViewportGuard() {
  const viewport = window.visualViewport
  if (!viewport) return
  let frame = 0
  const apply = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      // adjustPan already moves the viewport up; only shrink when the page is
      // still anchored at the top (adjustResize / adjustNothing).
      const compact = window.innerHeight - viewport.height - (viewport.offsetTop || 0) > 120
      document.documentElement.classList.toggle('kb-open', compact)
      if (compact) document.documentElement.style.setProperty('--app-height', `${Math.round(viewport.height)}px`)
      else document.documentElement.style.removeProperty('--app-height')
      if (compact) {
        const chat = document.getElementById('chat')
        if (chat && chatAtBottom(chat)) chat.scrollTop = chat.scrollHeight
      }
    })
  }
  viewport.addEventListener('resize', apply)
  viewport.addEventListener('scroll', apply)
  apply()
}
installViewportGuard()

boot()
// Automated UI tests drive the render path directly (the same one a stream frame
// takes). The hook exists only with ?test=1, so a paired phone never sees it.
if (new URLSearchParams(location.search).get('test') === '1') {
  window.__ccdshTest = { render, state, openSession, closeStream, refreshAlerts, resumeFromBackground }
}

let resumePromise = null
/**
 * Coming back from the background. Android freezes the WebView (and with it
 * the SSE socket): an approval raised in the meantime was never pushed, and the
 * page had no way to know about it. Re-read the alert snapshots over HTTP and
 * reopen the stream so the gateway replays its current approvals/questions.
 * Coalesced only while a resume is in flight: visibilitychange/focus/pageshow
 * can fire for one return, but a later real return must never be skipped.
 */
function resumeFromBackground() {
  if (document.hidden) return Promise.resolve()
  if (resumePromise) return resumePromise
  resumePromise = runResume().catch(() => {}).finally(() => { resumePromise = null })
  return resumePromise
}

async function runResume() {
  refreshGoalActivation()
  await refreshAlerts({ announce: true })
  if (state.view === 'chat' && state.current?.id) {
    // A fresh connection also replays approvals/questions from the gateway.
    openStream(state.current.id)
  } else if (state.view === 'sessions') {
    try {
      const bootstrap = await api('/api/bootstrap')
      state.sessions = bootstrap.sessions?.items || state.sessions
      state.archivedIds = bootstrap.sessions?.archivedSessionIds || state.archivedIds
      applyAlerts(bootstrap.approvals, bootstrap.questions)
      if (state.view === 'sessions') renderSessions()
    } catch {
      /* offline: the next poll retries */
    }
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) resumeFromBackground()
})
window.addEventListener('focus', () => resumeFromBackground())
window.addEventListener('pageshow', () => resumeFromBackground())
setInterval(() => {
  if (!document.hidden) refreshGoalActivation()
  // Safety net for a silently dead SSE connection: approvals are short-lived
  // (150s), so a 15s HTTP check guarantees a pending one cannot be missed.
  if (!document.hidden) refreshAlerts({ announce: true })
  if (state.view === 'sessions' && !document.hidden) {
    // keep the list fresh without a full reload
    api('/api/bootstrap')
      .then((bootstrap) => {
        state.sessions = bootstrap.sessions?.items || state.sessions
        applyAlerts(bootstrap.approvals, bootstrap.questions)
        if (state.view === 'sessions') renderSessions()
      })
      .catch(() => {})
  }
  if (state.view === 'chat' && state.current && !document.hidden && !state.live) {
    // Self-heal a "running" flag wedged by a lost turn/end frame (SSE reconnect
    // during a long answer): the Host's last turn boundary is the truth.
    api(`/api/sessions/${encodeURIComponent(state.current.id)}?limit=3`)
      .then((page) => {
        const events = (page.records || []).map((record) => record.event).filter(Boolean)
        const last = [...events].reverse().find((event) => event.type === 'turn/end' || event.type === 'turn/start')
        if (!last && state.current.running && events.some((event) => event.type === 'assistant/message')) {
          state.current.running = false // window ends after the settlement: turn is over
        } else if (last) {
          state.current.running = last.type === 'turn/start'
        }
        syncRunningUi()
      })
      .catch(() => {})
  }
}, 15000)

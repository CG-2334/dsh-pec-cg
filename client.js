/**
 * dsh-PEC client half: one Settings section that shows how the phone connects.
 *
 * The gateway port is injected into index.html by the host half
 * (`window.__CCDSH__`), so this panel always talks to the right port, and the
 * request is loopback-owned, which the gateway treats as the PC owner.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pec-cn',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // `react-dom` is part of the shell's frozen platform module table — every
    // official client bundle requires it — so `createPortal` is the normal path.
    // The guard is not about today's shell: it keeps a build without that entry
    // from taking the WHOLE plugin down instead of just losing the card shape.
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }
    const canPortal = Boolean(ReactDOM && typeof ReactDOM.createPortal === 'function')

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 0' },
      card: {
        border: '1px solid var(--dsh-border, #2a3550)',
        borderRadius: 12,
        padding: 14,
        background: 'var(--dsh-surface, transparent)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      label: { fontSize: 12, opacity: 0.6, letterSpacing: '0.02em' },
      code: {
        fontSize: 30,
        letterSpacing: '0.18em',
        fontWeight: 600,
        fontFamily: 'ui-monospace, Consolas, monospace',
      },
      row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
      mono: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12, opacity: 0.85, wordBreak: 'break-all' },
      button: {
        border: '1px solid var(--dsh-border, #2a3550)',
        background: 'transparent',
        color: 'inherit',
        borderRadius: 8,
        padding: '6px 12px',
        cursor: 'pointer',
        fontSize: 12,
      },
      dim: { fontSize: 12, opacity: 0.6 },
    }

    function useStatus() {
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState('')
      const load = React.useCallback(async () => {
        try {
          const base = window.__CCDSH__ && window.__CCDSH__.origin ? window.__CCDSH__.origin : 'http://127.0.0.1:7317'
          const response = await fetch(`${base}/api/server`, { credentials: 'omit' })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json()
          // The compatibility probe rides along; a failure here must not hide the
          // pairing panel, so it is optional.
          try {
            const probe = await fetch(`${base}/api/health`, { credentials: 'omit' })
            data.health = probe.ok ? await probe.json() : null
          } catch {
            data.health = null
          }
          setStatus(data)
          setError('')
        } catch (cause) {
          setError(String(cause && cause.message ? cause.message : cause))
        }
      }, [])
      React.useEffect(() => {
        load()
        const timer = setInterval(load, 15000)
        return () => clearInterval(timer)
      }, [load])
      return { status, error, reload: load }
    }

    function copy(text) {
      try {
        navigator.clipboard?.writeText(text)
      } catch {}
    }

    function Panel() {
      try {
        return renderPanel()
      } catch (cause) {
        // Never let this panel take the settings page down with it.
        return h('div', { style: styles.wrap }, [
          h('div', { style: styles.card }, [
            h('div', { style: styles.label }, '手机连接'),
            h('div', { style: styles.dim }, `面板渲染失败：${String(cause && cause.message ? cause.message : cause)}`),
          ]),
        ])
      }
    }

    /**
     * Local patch: the pairing QR. The gateway renders the SVG (it can resolve a
     * QR encoder), this only injects it. Any failure falls back to text so the
     * panel never depends on it.
     */
    function PairQr({ base, refreshKey }) {
      const [state, setState] = React.useState({ svg: '', link: '', error: '' })
      React.useEffect(() => {
        let alive = true
        fetch(`${base}/api/pairing/qr`, { credentials: 'omit' })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return
            setState({
              svg: data && data.svg ? data.svg : '',
              link: data && data.link ? data.link : '',
              error: data && data.ok ? '' : (data && data.error) || '二维码不可用',
            })
          })
          .catch((cause) => {
            if (alive) setState({ svg: '', link: '', error: String((cause && cause.message) || cause) })
          })
        return () => {
          alive = false
        }
      }, [base, refreshKey])

      return h('div', { style: styles.card }, [
        h('div', { style: styles.label }, '扫码配对'),
        state.svg
          ? h('div', {
              style: { display: 'flex', justifyContent: 'center', padding: '6px 0' },
              // The SVG comes from our own gateway, not from user content.
              dangerouslySetInnerHTML: { __html: state.svg },
            })
          : null,
        state.svg
          ? h('div', { style: styles.dim }, '用手机相机（或任何扫码工具）扫这张图：会直接打开 dsh-PEC，并自动填好地址和配对码。')
          : h('div', { style: styles.dim }, `暂时无法生成二维码（${state.error || '未知原因'}）。照上面的地址和配对码手动输入即可。`),
        state.link
          ? h('div', { style: styles.row, marginTop: 4 }, [
              h('button', { style: styles.button, onClick: () => copy(state.link) }, '复制配对链接'),
            ])
          : null,
      ])
    }

    function TunnelCard() {
      const origin = (window.__CCDSH__ && window.__CCDSH__.origin) || 'http://127.0.0.1:7317'
      const [tunnel, setTunnel] = React.useState(null)
      const [loadError, setLoadError] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [token, setToken] = React.useState('')
      const [binary, setBinary] = React.useState('')
      const [message, setMessage] = React.useState('')
      const inputStyle = { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 8, border: '1px solid var(--dsh-border, #2a3550)', background: 'transparent', color: 'inherit', fontSize: 12 }
      const load = React.useCallback(async () => {
        try {
          const response = await fetch(origin + '/api/tunnel', { credentials: 'omit' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          setTunnel(await response.json())
          setLoadError('')
        } catch (cause) {
          setLoadError(String(cause && cause.message ? cause.message : cause))
        }
      }, [origin])
      React.useEffect(() => { load() }, [load])
      const act = async (action, extra) => {
        setBusy(action)
        setMessage('')
        try {
          const response = await fetch(origin + '/api/tunnel', {
            method: 'POST',
            // text/plain = CORS-simple request, skips the preflight delay.
            headers: { 'content-type': 'text/plain' },
            credentials: 'omit',
            body: JSON.stringify(Object.assign({ action }, extra || {})),
          })
          const data = await response.json()
          if (!response.ok || (data.ok === false && data.error)) throw new Error(data.error || ('HTTP ' + response.status))
          await load()
          setMessage(action === 'install' ? '服务已安装并启动。' : data.status && data.status.running ? '隧道已开启，异地可通过域名访问。' : '隧道已关闭，仅局域网/内网可达。')
        } catch (cause) {
          setMessage('操作失败：' + String(cause && cause.message ? cause.message : cause))
          load()
        } finally {
          setBusy('')
        }
      }
      if (loadError && !tunnel) {
        return h('div', { style: styles.card }, [
          h('div', { style: styles.label }, 'Cloudflare 隧道（异地访问）'),
          h('div', { style: styles.dim }, '状态读取失败（' + loadError + '）。未安装 cloudflared 服务时属正常，安装方法见 docs/tunnel.md。'),
        ])
      }
      if (!tunnel) return null
      return h('div', { style: styles.card }, [
        h('div', { style: styles.label }, 'Cloudflare 隧道（异地访问）'),
        !tunnel.available
          ? h('div', null, [
              h('div', { style: styles.dim }, '未检测到 cloudflared 服务。粘贴 Cloudflare 面板的安装 Token 与程序路径，一键安装为 Windows 服务：'),
              h('input', { style: inputStyle, placeholder: '粘贴安装 Token（eyJ…）', value: token, onInput: (event) => setToken(event.target.value) }),
              h('input', { style: Object.assign({}, inputStyle, { marginTop: 6 }), placeholder: 'cloudflared.exe 完整路径（如 C:\\Tools\\cloudflared\\cloudflared.exe）', value: binary, onInput: (event) => setBinary(event.target.value) }),
              h('button', { style: Object.assign({}, styles.button, { marginTop: 8 }), disabled: busy === 'install' || !token || !binary, onClick: () => act('install', { token, binary }) }, busy === 'install' ? '安装中…' : '安装为 Windows 服务并启动'),
            ])
          : h('div', null, [
              h('div', { style: styles.row, marginTop: 6 }, [
                h('div', { style: styles.dim }, '状态：' + (tunnel.running ? '运行中（异地可通过域名访问）' : '已停止（仅局域网/内网可达）')),
                h('button', { style: styles.button, disabled: Boolean(busy) || tunnel.busy, onClick: () => act(tunnel.running ? 'stop' : 'start') }, busy === 'start' || busy === 'stop' ? '处理中…' : tunnel.running ? '关闭隧道' : '开启隧道'),
              ]),
            ]),
        message ? h('div', { style: styles.dim, marginTop: 6 }, message) : null,
      ])
    }
    function RecoveryCard() {
      const origin = (window.__CCDSH__ && window.__CCDSH__.origin) || 'http://127.0.0.1:7317'
      const [code, setCode] = React.useState('')
      const [hasSet, setHasSet] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const load = React.useCallback(async () => {
        try {
          const response = await fetch(origin + '/api/recovery', { credentials: 'omit' })
          const data = await response.json()
          setHasSet(Boolean(data.set))
        } catch { /* keep last state */ }
      }, [origin])
      React.useEffect(() => { load() }, [load])
      const recoveryApi = async (action) => {
        const response = await fetch(origin + '/api/recovery', {
          method: 'POST',
          // text/plain keeps this a CORS-simple request: no preflight round-trip
          // (the preflight was costing seconds from the DSH window's origin).
          headers: { 'content-type': 'text/plain' },
          credentials: 'omit',
          body: JSON.stringify({ action }),
        })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
        return data
      }
      const generate = async () => {
        setBusy(true)
        setMessage('')
        try {
          const data = await recoveryApi('generate')
          setCode(data.code || '')
          setHasSet(true)
        } catch (cause) {
          setMessage('操作失败：' + String(cause && cause.message ? cause.message : cause))
        } finally { setBusy(false) }
      }
      const clear = async () => {
        setBusy(true)
        setMessage('')
        try {
          await recoveryApi('clear')
          setCode('')
          setHasSet(false)
        } catch (cause) {
          setMessage('操作失败：' + String(cause && cause.message ? cause.message : cause))
        } finally { setBusy(false) }
      }
      return h('div', { style: styles.card }, [
        h('div', { style: styles.label }, '恢复码（异地重新配对用）'),
        code
          ? h('div', null, [
              h('div', { style: styles.code }, code),
              h('div', { style: styles.dim }, '截图保存或抄下来。手机令牌丢失时，在配对页输入它即可免看电脑重新配对。此码使用一次后自动更换，请保存新码。'),
              h('div', { style: styles.row, marginTop: 6 }, [
                h('button', { style: styles.button, onClick: () => copy(code) }, '复制'),
                h('button', { style: styles.button, disabled: busy, onClick: clear }, '删除恢复码'),
              ]),
            ])
          : hasSet
          ? h('div', null, [
              h('div', { style: styles.dim }, '已设置恢复码（出于安全不显示明文）。异地使用前请确认你保存过它；不确定就重新生成并覆盖。'),
              h('div', { style: styles.row, marginTop: 6 }, [
                h('button', { style: styles.button, disabled: busy, onClick: generate }, busy ? '生成中…' : '重新生成并显示新码'),
                h('button', { style: styles.button, disabled: busy, onClick: clear }, '删除恢复码'),
              ]),
            ])
          : h('div', null, [
              h('div', { style: styles.dim }, '尚未设置。生成后截图保存——在异地手机令牌丢失时，凭它可重新配对，无需回到电脑前。'),
              h('button', { style: Object.assign({}, styles.button, { marginTop: 8 }), disabled: busy, onClick: generate }, busy ? '生成中…' : '生成恢复码'),
            ]),
        message ? h('div', { style: styles.dim, marginTop: 6 }, message) : null,
      ])
    }
    function renderPanel() {
      const { status, error, reload } = useStatus()
      if (error) {
        return h('div', { style: styles.wrap }, [
          h('div', { style: styles.card }, [
            h('div', { style: styles.label }, '手机网关'),
            h('div', { style: styles.dim }, `没有连上网关（${error}）。`),
            h('button', { style: styles.button, onClick: reload }, '重试'),
          ]),
        ])
      }
      if (!status) return h('div', { style: styles.dim }, '正在读取网关状态…')

      const urls = status.urls || []
      const lan = urls.find((entry) => entry.kind === 'lan' && !entry.url.includes('127.0.0.1'))
      const tail = urls.find((entry) => entry.kind === 'tailscale')
      const code = status.pairing ? status.pairing.value : ''

      return h('div', { style: styles.wrap }, [
        h(TunnelCard),
        h(RecoveryCard),
        status.health && !status.health.ok
          ? h('div', { style: styles.card }, [
              h('div', { style: styles.label }, '兼容性'),
              h('div', { style: styles.dim }, `当前 DSH 缺少：${(status.health.missing || []).join('、') || '未知'}。相关功能不可用，其余正常；更新插件通常即可恢复。`),
            ])
          : null,
        h('div', { style: styles.card }, [
          h('div', { style: styles.label }, '手机配对码'),
          h('div', { style: styles.code }, code || '—'),
          h('div', { style: styles.dim }, '在手机 App 里输入这 6 位数字。码每 10 分钟自动更换，用过一次即失效。'),
        ]),
        h(PairQr, { base: origin(), refreshKey: code }),
        h('div', { style: styles.card }, [
          h('div', { style: styles.label }, '连接地址'),
          lan ? h('div', { style: styles.mono }, `局域网：${lan.url}`) : null,
          tail ? h('div', { style: styles.mono }, `异地（Tailscale）：${tail.url}`) : null,
          h('div', { style: styles.row, marginTop: 6 }, [
            h('button', {
              style: styles.button,
              onClick: () => copy(lan ? lan.url : urls[0] ? urls[0].url : ''),
            }, '复制地址'),
            h('button', {
              style: styles.button,
              onClick: async () => {
                await fetch(`${(window.__CCDSH__ && window.__CCDSH__.origin) || 'http://127.0.0.1:7317'}/api/pairing/rotate`, { method: 'POST' })
                reload()
              },
            }, '换一个配对码'),
          ]),
          h('div', { style: styles.dim }, '手机和电脑在同一个 Wi-Fi 时用局域网地址；在外面先连上电脑的 Tailscale，再用异地地址。'),
        ]),
        h('div', { style: styles.card }, [
          h('div', { style: styles.label }, `已配对的手机（${(status.devices || []).length}）`),
          (status.devices || []).length === 0
            ? h('div', { style: styles.dim }, '还没有手机配对。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                (status.devices || []).map((device) => h(DeviceRow, { key: device.id, device, reload }))),
        ]),
      ])
    }

    /** One paired phone: rename inline, remove, and show when it was added. */
    function DeviceRow({ device, reload }) {
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState(device.name || '')

      const save = async () => {
        const name = draft.trim()
        setEditing(false)
        if (!name || name === device.name) return
        await fetch(`${origin()}/api/devices/rename`, {
          method: 'POST',
          // Local patch: text/plain makes this a CORS-simple request, so the DSH
          // window's origin skips the preflight round-trip (it cost seconds).
          // The gateway's readJson() parses the body regardless of content-type.
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ id: device.id, name }),
        })
        reload()
      }

      const remove = async () => {
        await fetch(`${origin()}/api/devices/revoke`, {
          method: 'POST',
          // Local patch: CORS-simple request, no preflight (see rename above).
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ id: device.id }),
        })
        reload()
      }

      const meta = [device.platform, device.createdAt ? `配对于 ${new Date(device.createdAt).toLocaleString()}` : '']
        .filter(Boolean)
        .join(' · ')

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } }, [
        h('div', { style: styles.row }, [
          editing
            ? h('input', {
                autoFocus: true,
                value: draft,
                onChange: (event) => setDraft(event.target.value),
                onBlur: save,
                onKeyDown: (event) => {
                  if (event.key === 'Enter') save()
                  if (event.key === 'Escape') {
                    setDraft(device.name || '')
                    setEditing(false)
                  }
                },
                style: {
                  flex: 1,
                  background: 'transparent',
                  border: '1px solid var(--dsh-border, #2a3550)',
                  borderRadius: 8,
                  padding: '6px 8px',
                  color: 'inherit',
                  fontSize: 13,
                },
              })
            : h('div', { style: { flex: 1 } }, device.name || '手机'),
          h('button', { style: styles.button, onClick: () => (editing ? save() : setEditing(true)) }, editing ? '保存' : '重命名'),
          h('button', { style: styles.button, onClick: remove }, '移除'),
        ]),
        meta ? h('div', { style: styles.dim }, meta) : null,
      ])
    }

    const origin = () => (window.__CCDSH__ && window.__CCDSH__.origin) || 'http://127.0.0.1:7317'

    // ------------------------------------------------------------------
    // Optional desktop-only features (quota pills / read-aloud)
    // ------------------------------------------------------------------
    /**
     * A release build ships WITHOUT the local-only modules behind the QWEN
     * quota pill and the read-aloud button (they need this machine's `bl` CLI,
     * Python + edge-tts, the WorkBuddy bundle). The gateway imports them on
     * demand and reports in `/api/health` which ones it could load; the entry
     * points here ask once and hide themselves when one is absent, so a trimmed
     * build has no dead pill/button and raises no error.
     *
     * Everything stays visible until the probe explicitly says `false`: on this
     * machine the modules exist, and a gateway that cannot be reached yet must
     * not make features disappear.
     */
    let optionalProbe = null
    function probeOptionalCapabilities() {
      if (!optionalProbe) {
        optionalProbe = fetch(`${origin()}/api/health`, { credentials: 'omit' })
          .then((response) => (response.ok ? response.json() : null))
          .then((data) => {
            const optional = data && data.optional
            return optional && typeof optional === 'object' ? optional : null
          })
          .catch(() => {
            // Gateway not up yet: let the next mount try again.
            optionalProbe = null
            return null
          })
      }
      return optionalProbe
    }

    /** False only once `/api/health` says this optional feature is missing. */
    function useOptionalFeature(name) {
      const [available, setAvailable] = React.useState(true)
      React.useEffect(() => {
        let alive = true
        probeOptionalCapabilities().then((capabilities) => {
          if (alive && capabilities && capabilities[name] === false) setAvailable(false)
        })
        return () => {
          alive = false
        }
      }, [name])
      return available !== false
    }

    // ---------------------------------------------------------------------
    // QWEN Token Plan quota readout (composer tool row, `conversation.input.left`)
    // ---------------------------------------------------------------------
    /**
     * Local patch: the quota comes from the official `bl` CLI through the
     * gateway (the model key alone cannot read it), so one reading costs
     * seconds; the gateway caches it for ten minutes and the card refetches only
     * when the user asks.
     *
     * Shape follows the WorkBuddy composer readout: the row carries a bare
     * clickable figure (`千问 · 剩 88%`), and the details live in a card portaled
     * to <body> and positioned ABOVE the trigger. This replaces an earlier
     * version that expanded its details INLINE, in the same flex row — that grew
     * the composer tool row and visibly stretched the input box. A portaled
     * `position: fixed` card is out of document flow, so the composer never
     * changes height.
     */
    const QWEN_CSS_ID = 'dsh-pec/qwen-credits.css'
    const QWEN_CSS = [
      '.dsh-pec-qwen{display:inline-flex;align-items:center;min-width:0;position:relative}',
      '.dsh-pec-qwen-trigger{appearance:none;display:inline-flex;align-items:center;align-self:stretch;padding:2px 6px;border:0;border-radius:6px;background:transparent;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999);white-space:nowrap;cursor:pointer;font-variant-numeric:tabular-nums}',
      '.dsh-pec-qwen-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dsh-pec-qwen-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}',
      '.dsh-pec-qwen-panel{position:fixed;z-index:1100;box-sizing:border-box;width:min(272px,calc(100vw - 24px));padding:12px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-specific-menu,Canvas);box-shadow:var(--dsw-elevation-prominent,0 8px 32px rgba(0,0,0,.22));backdrop-filter:var(--dsw-menu-backdrop-filter,none);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#444)}',
      '.dsh-pec-qwen-panel-inline{position:absolute;top:auto;bottom:calc(100% + 8px);left:0}',
      '.dsh-pec-qwen-panel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}',
      '.dsh-pec-qwen-panel-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,CanvasText)}',
      '.dsh-pec-qwen-panel-refresh{appearance:none;flex:none;margin-left:auto;padding:3px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.34));border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary,#444);font:inherit;font-size:11px;line-height:16px;cursor:pointer}',
      '.dsh-pec-qwen-panel-refresh:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,rgba(127,127,127,.6));color:var(--dsw-alias-label-primary,CanvasText)}',
      '.dsh-pec-qwen-panel-refresh:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}',
      '.dsh-pec-qwen-panel-refresh:disabled{opacity:.5;cursor:default}',
      '.dsh-pec-qwen-bar{height:6px;margin-bottom:10px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-border-l1,rgba(127,127,127,.24))}',
      '.dsh-pec-qwen-bar>span{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary,#5686fe);transition:width .18s ease}',
      '.dsh-pec-qwen-rows{display:flex;flex-direction:column;gap:3px}',
      '.dsh-pec-qwen-row{display:flex;justify-content:space-between;gap:12px;align-items:baseline}',
      '.dsh-pec-qwen-row>span:first-child{flex:none;color:var(--dsw-alias-label-tertiary,GrayText)}',
      '.dsh-pec-qwen-row>span:last-child{font-variant-numeric:tabular-nums;text-align:right;color:var(--dsw-alias-label-primary,CanvasText)}',
      '.dsh-pec-qwen-empty{margin-top:2px;color:var(--dsw-alias-label-tertiary,GrayText)}',
      '.dsh-pec-qwen-error{margin-top:8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,GrayText)}',
    ].join('\n')

    if (typeof document !== 'undefined' && !document.querySelector(`style[data-plugin-css="${QWEN_CSS_ID}"]`)) {
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-pec'
      tag.dataset.pluginCss = QWEN_CSS_ID
      tag.textContent = QWEN_CSS
      document.head.appendChild(tag)
    }

    /**
     * Keep a `position: fixed` card anchored ABOVE its trigger and inside the
     * viewport, re-placing it on scroll/resize and while its own size settles.
     *
     * Above, not below: the trigger sits in the composer tool row at the bottom
     * of the window, so a card that opened downwards would be clamped against
     * the viewport edge and cover the input box.
     */
    function useAnchoredPosition({ open, anchorRef, panelRef }) {
      const [position, setPosition] = React.useState(null)

      React.useLayoutEffect(() => {
        if (!open) {
          setPosition(null)
          return undefined
        }
        const gap = 8
        const margin = 8
        const place = () => {
          const rect = anchorRef.current ? anchorRef.current.getBoundingClientRect() : null
          if (!rect) return
          const panel = panelRef.current
          const width = panel ? panel.offsetWidth : 0
          const height = panel ? panel.offsetHeight : 0
          let left = rect.left
          let top = rect.top - gap - height
          if (width > 0) left = Math.min(Math.max(left, margin), window.innerWidth - width - margin)
          if (height > 0) top = Math.min(Math.max(top, margin), window.innerHeight - height - margin)
          setPosition({ left, top })
        }
        place()
        window.addEventListener('scroll', place, true)
        window.addEventListener('resize', place)
        let observer = null
        if (typeof ResizeObserver !== 'undefined' && panelRef.current) {
          observer = new ResizeObserver(place)
          observer.observe(panelRef.current)
        }
        return () => {
          if (observer) observer.disconnect()
          window.removeEventListener('scroll', place, true)
          window.removeEventListener('resize', place)
        }
      }, [open, anchorRef, panelRef])

      return position
    }

    function QwenCreditsPill() {
      const [data, setData] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const anchorRef = React.useRef(null)
      const panelRef = React.useRef(null)

      const load = React.useCallback((force) => {
        setBusy(true)
        fetch(`${origin()}/api/quota/qwen${force ? '?refresh=1' : ''}`, { credentials: 'omit' })
          .then((response) => response.json())
          .then((value) => setData(value))
          .catch((cause) => setData({ ok: false, error: String((cause && cause.message) || cause) }))
          .finally(() => setBusy(false))
      }, [])

      React.useEffect(() => {
        load(false)
      }, [load])

      // Dismissal is owned here rather than by the shell: the card is portaled
      // to <body>, so an outside pointer is anything outside BOTH halves.
      React.useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        const onPointerDown = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (anchorRef.current && anchorRef.current.contains(target)) return
          if (panelRef.current && panelRef.current.contains(target)) return
          setOpen(false)
        }
        document.addEventListener('keydown', onKeyDown)
        document.addEventListener('pointerdown', onPointerDown)
        return () => {
          document.removeEventListener('keydown', onKeyDown)
          document.removeEventListener('pointerdown', onPointerDown)
        }
      }, [open])

      const position = useAnchoredPosition({ open, anchorRef, panelRef })
      // Optional desktop-only feature: hidden entirely in a release build.
      const showQuota = useOptionalFeature('quota.qwen')
      if (!showQuota) return null

      const remaining = data && typeof data.remainingPercent === 'number' ? data.remainingPercent : null
      const label = remaining === null ? '千问 · —' : `千问 · 剩 ${remaining}%`
      const primary = data && data.primary ? data.primary : null

      const trigger = h(
        'button',
        {
          ref: anchorRef,
          type: 'button',
          className: 'dsh-pec-qwen-trigger',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          title: primary
            ? `本月已用 ${primary.usedPercent}%${primary.resetsAt ? `，${primary.resetsAt} 重置` : ''}`
            : '千问 Token Plan 额度',
          onClick: () => setOpen((value) => !value),
        },
        busy ? `${label} …` : label,
      )

      const rows = []
      if (primary) {
        rows.push(['本月已用', `${primary.usedPercent}%`])
        rows.push(['剩余', `${remaining}%`])
        if (primary.resetsAt) rows.push(['重置', primary.resetsAt])
        if (primary.resetsIn) rows.push(['距重置', primary.resetsIn])
      }
      if (data && data.fetchedAt) rows.push(['读取于', new Date(data.fetchedAt).toLocaleString()])

      const body = [
        primary
          ? h(
              'div',
              { key: 'bar', className: 'dsh-pec-qwen-bar' },
              h('span', {
                style: { width: `${Math.min(100, Math.max(0, primary.usedPercent))}%` },
              }),
            )
          : null,
        rows.length
          ? h(
              'div',
              { key: 'rows', className: 'dsh-pec-qwen-rows' },
              rows.map(([name, value]) =>
                h('div', { key: name, className: 'dsh-pec-qwen-row' }, [
                  h('span', { key: 'k' }, name),
                  h('span', { key: 'v' }, value),
                ]),
              ),
            )
          : h('div', { key: 'empty', className: 'dsh-pec-qwen-empty' }, '还没有读数'),
        data && data.error
          ? h(
              'div',
              { key: 'err', className: 'dsh-pec-qwen-error' },
              `读取失败：${String(data.error).slice(0, 90)}`,
            )
          : null,
      ]

      const card = (extra) =>
        h(
          'div',
          Object.assign(
            {
              className: 'dsh-pec-qwen-panel',
              role: 'dialog',
              'aria-label': '千问 Token Plan 额度',
            },
            extra,
          ),
          [
            h('div', { key: 'head', className: 'dsh-pec-qwen-panel-head' }, [
              h('span', { key: 'title', className: 'dsh-pec-qwen-panel-title' }, '千问 Token Plan'),
              h(
                'button',
                {
                  key: 'refresh',
                  type: 'button',
                  className: 'dsh-pec-qwen-panel-refresh',
                  disabled: busy,
                  onClick: () => load(true),
                },
                busy ? '读取中…' : '刷新',
              ),
            ]),
            ...body,
          ],
        )

      if (!canPortal) {
        // A shell whose module table lacks `react-dom` still gets a CARD, not
        // the old inline expansion: the fallback anchors itself to this pill
        // with `position:absolute`, which is out of document flow too, so the
        // composer row keeps its height either way.
        return h('span', { className: 'dsh-pec-qwen' }, [
          trigger,
          open
            ? card({ key: 'panel', className: 'dsh-pec-qwen-panel dsh-pec-qwen-panel-inline' })
            : null,
        ])
      }

      const panel = open
        ? ReactDOM.createPortal(
            card({
              ref: panelRef,
              style: position || { visibility: 'hidden', left: 0, top: 0 },
            }),
            document.body,
          )
        : null

      return h('span', { className: 'dsh-pec-qwen' }, [trigger, panel])
    }

    // ------------------------------------------------------------------
    // Read-aloud: one button per turn, in the turn tail
    // ------------------------------------------------------------------
    /**
     * Local patch: read this turn's assistant reply out loud.
     *
     * The button carries NO text of its own: it posts `{sessionId, seq}` and the
     * Host reads the prose out of the session. That is deliberate — the client
     * cannot be trusted about what was said, and scraping the rendered DOM would
     * drag in button labels and reasoning blocks. The Host knows exactly which
     * content blocks are `type: 'text'`.
     *
     * Synthesis takes a few seconds the first time a given reply is played (one
     * Python process plus a WebSocket to the voice service), hence the
     * "合成中…" state; afterwards the same reply is served from the clip cache
     * and starts instantly.
     */
    const TTS_CSS_ID = 'dsh-pec/tts.css'
    const TTS_CSS = [
      '.dsh-pec-tts{display:inline-flex;align-items:center;gap:6px;margin-right:8px}',
      '.dsh-pec-tts-button{appearance:none;padding:2px 9px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.28));border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary,#999);font:inherit;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap}',
      '.dsh-pec-tts-button:hover:not(:disabled){color:var(--dsw-alias-label-primary,CanvasText);border-color:var(--dsw-alias-label-dimmed,rgba(127,127,127,.6))}',
      '.dsh-pec-tts-button:disabled{opacity:.6;cursor:default}',
      '.dsh-pec-tts-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}',
      '.dsh-pec-tts-note{font-size:11px;color:var(--dsw-alias-label-tertiary,GrayText);opacity:.85}',
    ].join('\n')

    if (typeof document !== 'undefined' && !document.querySelector(`style[data-plugin-css="${TTS_CSS_ID}"]`)) {
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-pec'
      tag.dataset.pluginCss = TTS_CSS_ID
      tag.textContent = TTS_CSS
      document.head.appendChild(tag)
    }

    function TtsReadButton(props) {
      const sessionId = props && props.sessionId
      const seq = props && props.seq
      const [state, setState] = React.useState('idle')
      const [note, setNote] = React.useState('')
      const audioRef = React.useRef(null)
      const aliveRef = React.useRef(true)

      // Stop the sound when the button unmounts: a collapsed or switched-away
      // conversation must not keep talking after it is gone.
      React.useEffect(() => {
        return () => {
          aliveRef.current = false
          const audio = audioRef.current
          if (audio) {
            audio.pause()
            audio.src = ''
          }
        }
      }, [])

      const stop = React.useCallback(() => {
        const audio = audioRef.current
        if (audio) {
          audio.pause()
          audio.currentTime = 0
        }
        setState('idle')
      }, [])

      const speak = React.useCallback(() => {
        if (state === 'loading') return
        if (state === 'speaking') {
          stop()
          return
        }
        if (!sessionId || seq === undefined) {
          setNote('缺少会话信息')
          return
        }
        setState('loading')
        setNote('')
        fetch(`${origin()}/api/tts/speak`, {
          method: 'POST',
          credentials: 'omit',
          // Local patch: CORS-simple request, no preflight (see DeviceRow.rename).
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ sessionId, seq }),
        })
          .then((response) => response.json())
          .then((data) => {
            if (!data || data.ok !== true) throw new Error((data && data.error) || '合成失败')
            if (!aliveRef.current) return null
            const audio = new Audio(`${origin()}${data.url}`)
            audioRef.current = audio
            audio.addEventListener('ended', () => {
              if (aliveRef.current) setState('idle')
            })
            audio.addEventListener('error', () => {
              if (!aliveRef.current) return
              setState('idle')
              setNote('播放失败')
            })
            return audio.play()
          })
          .then(() => {
            if (aliveRef.current) setState('speaking')
          })
          .catch((error) => {
            if (!aliveRef.current) return
            setState('idle')
            setNote(String((error && error.message) || error).slice(0, 60))
            window.setTimeout(() => {
              if (aliveRef.current) setNote('')
            }, 4000)
          })
      }, [state, stop, sessionId, seq])

      const label = state === 'loading' ? '合成中…' : state === 'speaking' ? '停止朗读' : '朗读'

      // Optional desktop-only feature: hidden entirely in a release build.
      const showTts = useOptionalFeature('tts.ready')
      if (!showTts) return null

      return h('span', { className: 'dsh-pec-tts' }, [
        h(
          'button',
          {
            key: 'btn',
            type: 'button',
            className: 'dsh-pec-tts-button',
            disabled: state === 'loading',
            title: state === 'speaking' ? '停止' : '朗读这一条回复',
            onClick: speak,
          },
          label,
        ),
        note ? h('span', { key: 'note', className: 'dsh-pec-tts-note' }, note) : null,
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'dsh-pec-phone', order: 92, label: '手机连接' },
            Panel,
          ),
        )
        // Beside the composer's left toolbar, like the WorkBuddy credits pill.
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            { name: 'conversation.input.left', id: 'dsh-pec-qwen-credits', order: 5 },
            QwenCreditsPill,
          ),
        )
        // Read-aloud sits in the turn tail, next to the copy/branch icons, so it
        // is attached to the reply it reads rather than to the composer.
        ctx.slots.inject('conversation.chat.turnTail', () =>
          ctx.slots.register(
            {
              name: 'conversation.chat.turnTail',
              id: 'dsh-pec-tts-read',
              order: 40,
              inject: (sessionId) => ({ sessionId }),
            },
            TtsReadButton,
          ),
        )
      },
    }
  },
})

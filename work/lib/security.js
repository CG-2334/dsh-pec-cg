/**
 * Request-origin policy for the phone gateway.
 *
 * The gateway listens on 0.0.0.0 so a phone on the same Wi-Fi can reach it, and
 * it treats a loopback peer as "the PC owner". Both choices are fine on their
 * own, but together they let ANY page a browser loads talk to this API as the
 * owner (plain cross-origin fetch, DNS rebinding, or a form post). These helpers
 * are the gate in front of every request:
 *
 *   1. Host must be one of this machine's own names/addresses — a rebinding page
 *      reaches loopback but still sends `Host: evil.example`.
 *   2. If an Origin is present it must be same-origin with the request Host, a
 *      loopback origin (the DSH desktop window), a configured extra origin
 *      (e.g. the tunnel domain), or nothing at all (CLI/curl).
 *   3. CORS is reflected only for allowed Origins; never `*`.
 *   4. Form content types are refused on mutating API calls (classic CSRF),
 *      while JSON / text-plain / octet-stream keep working.
 *
 * Pure functions only: unit-testable without a Host or a listening socket.
 */

import os from 'node:os'

/** Names that always mean "this machine". */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

/** This machine's host names and addresses: loopback plus every interface. */
export function collectAllowedHosts(extra = []) {
  const hosts = new Set(LOOPBACK_HOSTS)
  // The machine's own name (and its mDNS form) is a legitimate way to reach it.
  try {
    const name = String(os.hostname() || '').toLowerCase()
    if (name) {
      hosts.add(name)
      hosts.add(name + '.local')
    }
  } catch {
    /* ignore */
  }
  try {
    const interfaces = os.networkInterfaces() || {}
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries || []) {
        if (entry && entry.address) hosts.add(String(entry.address).toLowerCase())
      }
    }
  } catch {
    /* a broken table must not take the gateway down */
  }
  // `0.0.0.0` is not a real destination, but typing it in a phone browser lands
  // on this machine, so treat it as a local name instead of a hard 403.
  hosts.add('0.0.0.0')
  for (const host of extra || []) {
    const value = String(host || '').trim().toLowerCase().replace(/\.+$/, '')
    if (value) hosts.add(value)
  }
  return hosts
}

/** `Host: [::1]:7317` / `192.168.1.5:7317` → host part, no port, brackets or root dot. */
export function hostOf(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase()
  if (!raw) return ''
  let host
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    host = end > 0 ? raw.slice(1, end) : raw.replace(/[[\]]/g, '')
  } else {
    const colon = raw.lastIndexOf(':')
    // A single colon can also be an IPv6 address without brackets; only strip
    // when the tail looks like a port.
    host = colon > 0 && /^\d+$/.test(raw.slice(colon + 1)) ? raw.slice(0, colon) : raw
  }
  // `localhost.` is a valid absolute name and browsers accept it in the URL bar.
  return host.replace(/\.+$/, '')
}

export function isHostAllowed(hostHeader, allowedHosts) {
  const host = hostOf(hostHeader)
  return Boolean(host) && allowedHosts.has(host)
}

function originUrl(origin) {
  try {
    return new URL(String(origin).trim())
  } catch {
    return null
  }
}

/** Host:port pair used for the same-origin comparison. */
function originHost(origin) {
  const url = originUrl(origin)
  return url ? url.host.toLowerCase() : ''
}

function originHostname(origin) {
  const url = originUrl(origin)
  if (!url) return ''
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
}

/**
 * The browser's Origin is acceptable when it is:
 *   - the same scheme+host+port as the Host header (the phone page), or
 *   - a loopback origin on any port (the DSH desktop window), or
 *   - in the configured list (a tunnel domain), or
 *   - literally "null" and null origins were explicitly allowed (desktop
 *     shells that load from a custom scheme).
 * No Origin at all means a non-browser caller (curl, the Android shell's
 * HttpURLConnection) and is allowed; it still has to pass Host and auth.
 */
export function isOriginAllowed(origin, hostHeader, options = {}) {
  if (!origin) return true
  const value = String(origin).trim()
  if (!value) return true
  if (value === 'null') return Boolean(options.allowNullOrigin)
  const url = originUrl(value)
  if (!url) return false
  if (options.allowedOrigins && options.allowedOrigins.has(url.origin.toLowerCase())) return true
  const requestedHost = String(hostHeader || '').trim().toLowerCase()
  if (requestedHost && url.host.toLowerCase() === requestedHost) return true
  const hostname = originHostname(value)
  if (LOOPBACK_HOSTS.has(hostname)) return true
  return false
}

/** Same-origin helper for callers that need the normalized pair. */
export function sameOrigin(origin, hostHeader) {
  return Boolean(origin) && originHost(origin) === String(hostHeader || '').trim().toLowerCase()
}

/** A tunnel/reverse proxy forwards the real client in these headers. */
export function isProxyRequest(headers = {}) {
  return Boolean(headers['cf-connecting-ip'] || headers['x-forwarded-for'] || headers['x-real-ip'])
}

/** Content types a plain HTML form can send; those are the CSRF carriers. */
export function isFormContentType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase()
  return type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data'
}

/** Methods that change state, and therefore get the CSRF guard. */
export function isMutatingMethod(method) {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method || '').toUpperCase())
}

export default {
  collectAllowedHosts,
  hostOf,
  isHostAllowed,
  isOriginAllowed,
  sameOrigin,
  isProxyRequest,
  isFormContentType,
  isMutatingMethod,
}
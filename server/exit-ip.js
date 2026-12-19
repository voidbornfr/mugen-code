/**
 * Exit-IP rotation for MUGEN's free lanes.
 *
 * When every free model answers 429/503 the run switches its exit route —
 * Cloudflare WARP, a user-supplied SOCKS5/HTTP proxy list, or a local Tor
 * instance — verifies the new route with an IP echo, refreshes the request
 * session key (identity changes together with the exit IP), and resumes the
 * same conversation. A route is only adopted after the echo answers; a dead
 * proxy is skipped, never parked on. Rotation is single-flight and throttled
 * so a busy retry cycle cannot spawn WARP/Tor churn per attempt.
 *
 * The chat path uses tunnelFetch only while a tunnel route is active; the
 * direct route is plain fetch, so nothing changes until rotation happens.
 * Each request builds its own tunnel socket (agents below hand Node a fresh
 * connection per request), which also covers the 400-retry inside a turn.
 *
 * Cloudflare WARP is driven through warp-cli in proxy mode (127.0.0.1:40000,
 * HTTP CONNECT): the free plan's registration is deleted and re-minted on
 * rotation, which is what actually hands back a new exit address. CLI lanes
 * reach their route through the loopback gate in exit-gate.js.
 */
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'

export const EXIT_IP_MODES = ['auto', 'warp', 'tor', 'proxy', 'direct']

// IP echo endpoints tried in order until one answers with an address. The
// Cloudflare trace edge is the fastest and also confirms a WARP egress; the
// other two are fallbacks for networks that block one of them. MUGEN_IP_ECHO
// overrides the list with a single URL (tests and custom deployments).
const ECHO_ENDPOINTS = [
  'https://www.cloudflare.com/cdn-cgi/trace',
  'https://ifconfig.me/ip',
  'https://api.ipify.org?format=json',
]
const HANDSHAKE_TIMEOUT_MS = 15000
const ECHO_TIMEOUT_MS = 7000
const WARP_CONNECT_TIMEOUT_MS = 12000
const WARP_PROXY_PORT_DEFAULT = 40000
const WARP_PROXY_WAIT_MS = 40000
const WARP_TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
const WARP_REG_BLOCK_MS = 15 * 60_000
const TOR_BOOT_TIMEOUT_MS = 20000
const ROTATE_MIN_INTERVAL_MS = 15000
const MAX_IP_HISTORY = 24

// Cloudflare WARP client modes as `warp-cli mode <arg>` accepts them.
const WARP_MODE_ARGS = {
  Warp: 'warp',
  DnsOverHttps: 'doh',
  WarpWithDnsOverHttps: 'warp+doh',
  DnsOverTls: 'dot',
  WarpWithDnsOverTls: 'warp+dot',
  TunnelOnly: 'tunnel_only',
}

const WARP_CANDIDATES = [
  'C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe',
  'C:\\Program Files (x86)\\Cloudflare\\Cloudflare WARP\\warp-cli.exe',
  '/usr/bin/warp-cli',
  '/usr/sbin/warp-cli',
  '/bin/warp-cli',
]

const TOR_CANDIDATES = [
  'C:\\Program Files\\Tor\\tor\\tor.exe',
  'C:\\Program Files (x86)\\Tor\\tor\\tor.exe',
  '/usr/bin/tor',
  '/usr/local/bin/tor',
  '/opt/homebrew/bin/tor',
]

const state = {
  mode: 'auto',
  proxies: [],
  warpPath: '',
  torPath: '',
  route: { kind: 'direct', label: 'Direct' },
  ip: '',
  epoch: 0,
  sessionKey: randomUUID(),
  ipHistory: [],
  lastRotationAt: 0,
  routeVerifiedAt: 0,
  rotating: null,
  tor: null, // { child, controlHost, controlPort, socksHost, socksPort }
  warpPrev: null, // { mode, connected } before WARP was put in proxy mode
  warpRemembered: false,
  warpRegBlockedUntil: 0,
}

export function warpProxyPort() {
  const n = Number(process.env.MUGEN_WARP_PROXY_PORT || WARP_PROXY_PORT_DEFAULT)
  return Number.isFinite(n) && n > 0 ? n : WARP_PROXY_PORT_DEFAULT
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Apply saved config (called at the start of every chat run). */
export function configureExitIp(cfg = {}) {
  const before = JSON.stringify({ mode: state.mode, proxies: state.proxies.map((p) => `${p.kind}:${p.host}:${p.port}`), warp: state.warpPath, tor: state.torPath })
  if (cfg.exitIpMode && EXIT_IP_MODES.includes(cfg.exitIpMode)) state.mode = cfg.exitIpMode
  if (Array.isArray(cfg.exitIpProxies)) {
    state.proxies = cfg.exitIpProxies.map(parseProxyUrl).filter(Boolean)
  } else if (cfg.exitIpProxies !== undefined) {
    state.proxies = []
  }
  if (cfg.exitIpWarpPath !== undefined) state.warpPath = String(cfg.exitIpWarpPath || '').trim()
  if (cfg.exitIpTorPath !== undefined) state.torPath = String(cfg.exitIpTorPath || '').trim()
  const after = JSON.stringify({ mode: state.mode, proxies: state.proxies.map((p) => `${p.kind}:${p.host}:${p.port}`), warp: state.warpPath, tor: state.torPath })
  // A route change invalidates any cached verification so the new pool is
  // probed before use; an unchanged config keeps the cache hot.
  if (after !== before) state.routeVerifiedAt = 0
}

/** Parse socks5://[user:pass@]host:port, socks5h://, http:// and https:// proxy URLs. */
function parseProxyUrl(raw) {
  try {
    const u = new URL(String(raw).trim())
    if (u.protocol === 'socks5:' || u.protocol === 'socks5h:') {
      if (!u.hostname) return null
      return {
        kind: 'socks5',
        host: u.hostname,
        port: Number(u.port) || 1080,
        username: u.username ? decodeURIComponent(u.username) : '',
        password: u.password ? decodeURIComponent(u.password) : '',
        label: `SOCKS5 ${u.hostname}:${u.port || 1080}`,
      }
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (!u.hostname) return null
      return {
        kind: 'http',
        host: u.hostname,
        port: Number(u.port) || (u.protocol === 'https:' ? 443 : 8080),
        secureProxy: u.protocol === 'https:',
        label: `${u.protocol === 'https:' ? 'HTTPS' : 'HTTP'} proxy ${u.hostname}:${u.port || 8080}`,
      }
    }
  } catch { /* not a URL — ignored */ }
  return null
}

function findWarpPath(explicit = state.warpPath) {
  const candidate = explicit || process.env.MUGEN_WARP_CLI || ''
  if (candidate) return fs.existsSync(candidate) ? candidate : ''
  for (const p of WARP_CANDIDATES) if (fs.existsSync(p)) return p
  return ''
}

function findTorPath(explicit = state.torPath) {
  const candidate = explicit || process.env.MUGEN_TOR || ''
  if (candidate) return fs.existsSync(candidate) ? candidate : ''
  for (const p of TOR_CANDIDATES) if (fs.existsSync(p)) return p
  return ''
}

function sameRoute(a, b) {
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'warp' || a.kind === 'tor' || a.kind === 'direct') return true
  return a.host === b.host && a.port === b.port
}

/** Ordered rotation pool for the configured mode; Direct is always last. */
export function buildRoutePool() {
  const pool = []
  const push = (r) => { if (r && !pool.some((x) => sameRoute(x, r))) pool.push(r) }
  if (state.mode === 'auto' || state.mode === 'warp') {
    const p = findWarpPath()
    if (p) push({ kind: 'warp', path: p, label: 'Cloudflare WARP' })
  }
  if (state.mode === 'auto' || state.mode === 'proxy') {
    for (const r of state.proxies) push(r)
  }
  if (state.mode === 'auto' || state.mode === 'tor') {
    const p = findTorPath()
    if (p) push({ kind: 'tor', path: p, label: 'Tor' })
  }
  push({ kind: 'direct', label: 'Direct' })
  return pool
}

export function currentSessionKey() { return state.sessionKey }
export function activeTunnel() { return Boolean(state.route && state.route.kind !== 'direct') }
export function exitIpStatus() {
  return {
    mode: state.mode,
    route: state.route.label,
    kind: state.route.kind,
    ip: state.ip,
    epoch: state.epoch,
    sessionKey: state.sessionKey,
    history: [...state.ipHistory],
    pool: buildRoutePool().map((r) => r.label),
  }
}

/** WARP/Tor/proxy binaries present for the current config (Settings hint). */
export function detectExitIpRoutes(cfg = {}) {
  return {
    warp: Boolean(findWarpPath(String(cfg.exitIpWarpPath || '').trim())),
    tor: Boolean(findTorPath(String(cfg.exitIpTorPath || '').trim())),
    proxies: Array.isArray(cfg.exitIpProxies) ? cfg.exitIpProxies.length : 0,
  }
}

function adopt(route, ip) {
  state.route = route
  if (ip) state.ip = ip
  state.routeVerifiedAt = Date.now()
  state.epoch += 1
  state.sessionKey = randomUUID()
  if (ip) {
    state.ipHistory.push(ip)
    if (state.ipHistory.length > MAX_IP_HISTORY) state.ipHistory.shift()
  }
}

/** Test/lane reset: back to Direct with a fresh identity. */
export function resetExitIp() {
  state.mode = 'auto'
  state.proxies = []
  state.warpPath = ''
  state.torPath = ''
  state.route = { kind: 'direct', label: 'Direct' }
  state.ip = ''
  state.epoch = 0
  state.sessionKey = randomUUID()
  state.ipHistory = []
  state.lastRotationAt = 0
  state.routeVerifiedAt = 0
  state.rotating = null
  stopTor()
}

/* ----------------------------- socket plumbing ---------------------------- */

function connectTcp(host, port, { useTls = false, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    // Proxy-level TLS (https:// proxies): the proxy is user-configured, so a
    // self-signed cert there is common; target TLS below stays verified.
    const socket = useTls
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false })
      : net.connect({ host, port })
    const done = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('error', onError)
      if (err) { socket.destroy(); reject(err) } else resolve(socket)
    }
    const onError = (err) => done(new Error(`Could not reach the proxy at ${host}:${port} (${err.code || err.message}).`))
    const onAbort = () => done(new Error('Aborted'))
    const timer = setTimeout(
      () => done(new Error(`Could not reach the proxy at ${host}:${port} within ${timeoutMs}ms.`)),
      timeoutMs,
    )
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (useTls) socket.once('secureConnect', () => done(null))
    else socket.once('connect', () => done(null))
  })
}

function writeChunk(socket, buf) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) { reject(new Error('The proxy connection closed.')); return }
    socket.write(buf, (err) => (err ? reject(err) : resolve()))
  })
}

/**
 * Read exactly `exact` bytes, or everything up to and including `until`.
 *
 * Pull-based on 'readable' + read(n) rather than a 'data' handler: attaching
 * 'data' to a socket an earlier read paused never resumes it, so the second
 * handshake read hung until the timeout. read(n) also caps how much comes off
 * the wire, so an exact read cannot overshoot into the reply it is waiting for.
 * A tail left over from an `until` scan is pushed back with unshift while the
 * socket is still paused, which is the one supported place to do it.
 */
function readFrom(socket, { exact = 0, until = null, max = 65536, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0)
    let settled = false
    const cleanup = () => {
      socket.removeListener('readable', onReadable)
      socket.removeListener('end', onEnd)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }
    const succeed = (take) => {
      if (settled) return
      settled = true
      const out = acc.subarray(0, take)
      const rest = acc.subarray(take)
      cleanup()
      if (rest.length) socket.unshift(rest)
      resolve(out)
    }
    const check = () => {
      if (until) {
        const idx = acc.indexOf(until)
        if (idx >= 0) { succeed(idx + until.length); return true }
        if (acc.length > max) { fail(new Error('The proxy handshake reply was too long.')); return true }
      } else if (exact && acc.length >= exact) {
        succeed(exact)
        return true
      }
      return false
    }
    const onReadable = () => {
      while (!settled) {
        const want = exact ? exact - acc.length : 0
        if (exact && want <= 0) break
        const chunk = exact ? socket.read(want) : socket.read()
        if (chunk === null) break
        acc = acc.length ? Buffer.concat([acc, chunk]) : chunk
        if (check()) return
      }
    }
    const onEnd = () => fail(new Error('The proxy closed the connection during the handshake.'))
    const onError = (err) => fail(err)
    const onClose = () => fail(new Error('The proxy closed the connection during the handshake.'))
    const onAbort = () => fail(new Error('Aborted'))
    const timer = setTimeout(() => fail(new Error('The proxy handshake timed out.')), timeoutMs)
    socket.on('readable', onReadable)
    socket.on('end', onEnd)
    socket.on('error', onError)
    socket.on('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    onReadable()
  })
}

const SOCKS_REPLIES = {
  0x01: 'general failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
}

async function socks5Connect(route, { host, port, timeoutMs, signal }) {
  const socket = await connectTcp(route.host, route.port, { timeoutMs, signal })
  try {
    const user = route.username ? Buffer.from(route.username, 'utf8').subarray(0, 255) : null
    const pass = route.password ? Buffer.from(route.password, 'utf8').subarray(0, 255) : Buffer.alloc(0)
    const methods = user ? [0x00, 0x02] : [0x00]
    await writeChunk(socket, Buffer.from([0x05, methods.length, ...methods]))
    const head = await readFrom(socket, { exact: 2, timeoutMs, signal })
    if (head[0] !== 0x05) throw new Error('That proxy is not a SOCKS5 server (bad version byte).')
    if (head[1] === 0x02) {
      if (!user) throw new Error('The SOCKS5 proxy requires credentials but none were configured.')
      await writeChunk(socket, Buffer.concat([
        Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass,
      ]))
      const auth = await readFrom(socket, { exact: 2, timeoutMs, signal })
      if (auth[1] !== 0x00) throw new Error('The SOCKS5 proxy rejected the username/password.')
    } else if (head[1] !== 0x00) {
      throw new Error(`The SOCKS5 proxy offered no acceptable auth method (0x${head[1].toString(16)}).`)
    }
    const hostBuf = Buffer.from(host, 'utf8').subarray(0, 255)
    await writeChunk(socket, Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
      hostBuf,
      Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    ]))
    const rep = await readFrom(socket, { exact: 4, timeoutMs, signal })
    if (rep[0] !== 0x05) throw new Error('That proxy is not a SOCKS5 server (bad reply version).')
    if (rep[1] !== 0x00) {
      throw new Error(`The SOCKS5 proxy could not open the tunnel (${SOCKS_REPLIES[rep[1]] || `code ${rep[1]}`}).`)
    }
    const atyp = rep[3]
    if (atyp === 0x01) await readFrom(socket, { exact: 6, timeoutMs, signal })
    else if (atyp === 0x03) {
      const len = (await readFrom(socket, { exact: 1, timeoutMs, signal }))[0]
      await readFrom(socket, { exact: len + 2, timeoutMs, signal })
    } else if (atyp === 0x04) await readFrom(socket, { exact: 18, timeoutMs, signal })
    else throw new Error('The SOCKS5 proxy replied with an unknown address type.')
    return socket
  } catch (err) {
    socket.destroy()
    throw err
  }
}

async function httpConnect(socket, target, { timeoutMs, signal }) {
  try {
    await writeChunk(socket, Buffer.from(
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n\r\n`,
    ))
    const raw = await readFrom(socket, { until: Buffer.from('\r\n\r\n'), max: 8192, timeoutMs, signal })
    const line = raw.toString('latin1').split('\r\n')[0]
    const m = /^HTTP\/1\.[01] (\d{3})/.exec(line)
    if (!m) throw new Error(`The HTTP proxy replied with garbage (${line.slice(0, 60)}).`)
    if (Number(m[1]) !== 200) throw new Error(`The HTTP proxy refused the CONNECT tunnel (HTTP ${m[1]}).`)
  } catch (err) {
    socket.destroy()
    throw err
  }
}

function startTls(socket, host, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const opts = { socket }
    // SNI only for hostnames; target certificate stays verified unless the
    // test fixture explicitly opts out via MUGEN_TLS_INSECURE=1.
    if (!net.isIP(host)) opts.servername = host
    if (process.env.MUGEN_TLS_INSECURE === '1') opts.rejectUnauthorized = false
    const secure = tls.connect(opts)
    const done = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      secure.removeListener('error', onError)
      if (err) { secure.destroy(); reject(err) } else resolve(secure)
    }
    const onError = (err) => done(err)
    const onAbort = () => done(new Error('Aborted'))
    const timer = setTimeout(() => done(new Error(`TLS handshake with ${host} timed out.`)), timeoutMs)
    secure.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    secure.once('secureConnect', () => done(null))
  })
}

/** Open a raw tunnel socket to `host:port` through the given exit route. */
export async function createTunnelSocket(route, { host, port, secure = false, timeoutMs = HANDSHAKE_TIMEOUT_MS, signal } = {}) {
  if (route.kind === 'socks5') {
    const socket = await socks5Connect(route, { host, port, timeoutMs, signal })
    return secure ? startTls(socket, host, { timeoutMs, signal }) : socket
  }
  if (route.kind === 'http') {
    const socket = await connectTcp(route.host, route.port, { useTls: Boolean(route.secureProxy), timeoutMs, signal })
    const target = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`
    await httpConnect(socket, target, { timeoutMs, signal })
    return secure ? startTls(socket, host, { timeoutMs, signal }) : socket
  }
  if (route.kind === 'tor') {
    // Tor's auto SocksPort is read from its startup log by ensureTor(); the
    // route tunnels through that local SOCKS5 listener with the circuit that
    // SIGNAL NEWNYM just replaced.
    const tor = state.tor
    if (!tor || !tor.socksPort) throw new Error('Tor is not running.')
    const socket = await socks5Connect({ host: tor.socksHost || '127.0.0.1', port: tor.socksPort }, { host, port, timeoutMs, signal })
    return secure ? startTls(socket, host, { timeoutMs, signal }) : socket
  }
  if (route.kind === 'warp') {
    // cloudflare-warp's proxy mode listens on loopback and speaks HTTP CONNECT.
    const proxyPort = route.port || warpProxyPort()
    const socket = await connectTcp('127.0.0.1', proxyPort, { timeoutMs, signal })
    const target = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`
    await httpConnect(socket, target, { timeoutMs, signal })
    return secure ? startTls(socket, host, { timeoutMs, signal }) : socket
  }
  throw new Error(`No tunnel transport for exit route "${route.label || route.kind}".`)
}

/* ------------------------------- transports ------------------------------- */

function decodeStream(res) {
  const enc = String(res.headers['content-encoding'] || '').toLowerCase()
  if (enc.includes('gzip')) return res.pipe(zlib.createGunzip())
  if (enc.includes('deflate')) return res.pipe(zlib.createInflate())
  if (enc.includes('br')) return res.pipe(zlib.createBrotliDecompress())
  return res
}

class TunnelHttpAgent extends http.Agent {
  constructor(route, target, signal) {
    super({ keepAlive: false })
    this.route = route
    this.target = target
    this.tunnelSignal = signal
  }

  createConnection(options, cb) {
    createTunnelSocket(this.route, { ...this.target, signal: this.tunnelSignal }).then(
      (socket) => cb(null, socket),
      (err) => cb(err),
    )
    return undefined
  }
}

class TunnelHttpsAgent extends https.Agent {
  constructor(route, target, signal) {
    super({ keepAlive: false })
    this.route = route
    this.target = target
    this.tunnelSignal = signal
  }

  createConnection(options, cb) {
    createTunnelSocket(this.route, { ...this.target, signal: this.tunnelSignal }).then(
      (socket) => cb(null, socket),
      (err) => cb(err),
    )
    return undefined
  }
}

/** fetch-compatible request through an exit route; Direct delegates to fetch. */
export async function fetchVia(route, url, opts = {}) {
  if (!route || route.kind === 'direct') return fetch(url, opts)
  const u = new URL(url)
  const secure = u.protocol === 'https:'
  const port = u.port ? Number(u.port) : (secure ? 443 : 80)
  const headers = { ...(opts.headers || {}), 'accept-encoding': 'identity', host: u.host }
  const target = { host: u.hostname, port, secure }
  const agent = secure
    ? new TunnelHttpsAgent(route, target, opts.signal)
    : new TunnelHttpAgent(route, target, opts.signal)
  const request = secure ? https.request : http.request
  return await new Promise((resolve, reject) => {
    let settled = false
    const req = request({
      method: opts.method || 'GET',
      host: u.hostname,
      port,
      path: `${u.pathname}${u.search}`,
      headers,
      agent,
    }, (res) => {
      if (settled) { res.resume(); return }
      settled = true
      const status = res.statusCode || 0
      const bodyless = status === 204 || status === 205 || status === 304 || opts.method === 'HEAD'
      const out = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) out.append(k, item)
        else if (v !== undefined) out.append(k, String(v))
      }
      resolve(new Response(bodyless ? null : Readable.toWeb(decodeStream(res)), { status, headers: out }))
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    const onAbort = () => {
      if (settled) return
      settled = true
      req.destroy()
      reject(new Error('Aborted'))
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('close', () => opts.signal?.removeEventListener('abort', onAbort))
    if (opts.body !== undefined && opts.body !== null) req.write(opts.body)
    req.end()
  })
}

/** Chat transport: the active exit route when one is up, plain fetch otherwise. */
export function chatFetch(url, opts = {}) {
  return fetchVia(state.route, url, opts)
}

/* -------------------------------- rotation -------------------------------- */

/** The exit route currently in use (gate and transports read this per connection). */
export function getActiveRoute() { return state.route }

/** Wait until any in-flight rotation has settled, then return the active route. */
export async function waitForActiveRoute({ timeoutMs = 75000 } = {}) {
  const deadline = Date.now() + Math.max(1000, timeoutMs)
  while (state.rotating && Date.now() < deadline) {
    try { await Promise.race([state.rotating, sleep(250)]) } catch { /* rotation errors are reported by its caller */ }
  }
  return state.route
}

/** True when exit-IP rotation is enabled for this config. */
export function exitRotationEnabled(cfg = {}) {
  if (process.env.MUGEN_DISABLE_EXIT_ROTATION === '1') return false
  if (cfg.exitIpRotation === false) return false
  const mode = EXIT_IP_MODES.includes(cfg.exitIpMode) ? cfg.exitIpMode : state.mode
  return mode !== 'direct'
}

/** Extract an IP address from a JSON (`{"ip":…}`), `ip=…` trace, or plain-text echo body. */
function parseEchoIp(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  let ip = text
  if (text.startsWith('{')) {
    try {
      const json = JSON.parse(text)
      ip = String(json.ip || json.address || json.query || '')
    } catch { return '' }
  } else {
    // Cloudflare's cdn-cgi/trace is a key=value list; the IP is the `ip=` line.
    const trace = /(?:^|\n)ip=([^\s]+)/.exec(text)
    if (trace) ip = trace[1]
  }
  ip = ip.trim().replace(/^"|"$/g, '')
  return /^[0-9a-f:.]+$/i.test(ip) && ip.length <= 45 ? ip : ''
}

/** Current egress IP through the given route (default: the active one). */
export async function echoIp({ route = state.route, signal } = {}) {
  const override = String(process.env.MUGEN_IP_ECHO || '').trim()
  const urls = override ? [override] : ECHO_ENDPOINTS
  for (const url of urls) {
    if (signal?.aborted) throw new Error('Aborted')
    try {
      const timeout = AbortSignal.timeout(ECHO_TIMEOUT_MS)
      const res = await fetchVia(route, url, {
        headers: { accept: 'application/json, text/plain, */*' },
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      })
      const text = await res.text()
      if (!res.ok) continue
      const ip = parseEchoIp(text)
      if (ip) return ip
    } catch (err) {
      if (signal?.aborted) throw new Error('Aborted')
      // This endpoint timed out or refused; try the next one.
    }
  }
  return ''
}

function execFileAsync(file, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)} ${args.join(' ')} failed: ${String(stderr || err.message).slice(0, 200)}`))
      else resolve(String(stdout || ''))
    })
  })
}

/* ----------------------------- Cloudflare WARP ---------------------------- */

function shortText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160)
}

/** Run `warp-cli --accept-tos <args>`; never throws, reports ok + combined output. */
function runWarpCli(exe, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(exe, ['--accept-tos', ...args], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`
      resolve({ ok: !err, out: String(out) })
    })
  })
}

function warpRegistrationIsFree(show) {
  return String(show || '').split(/\r?\n/).some((line) => {
    const l = line.toLowerCase()
    return l.includes('account type') && l.includes('free')
  })
}

function warpRegistrationRefused(out) {
  const l = String(out || '').toLowerCase()
  return l.includes('429') || l.includes('rate limit') || l.includes('too many requests') || l.includes('exceeded')
}

/**
 * Remember the Cloudflare app's mode/connection once, before it is switched to
 * proxy mode, so shutdown can hand the app back as it was. A client already in
 * WarpProxy mode has nothing to restore.
 */
async function rememberWarpMode(exe) {
  if (state.warpRemembered) return
  state.warpRemembered = true
  try {
    const settings = await runWarpCli(exe, ['settings'], 8000)
    const line = settings.out.split(/\r?\n/).find((l) => /Mode:/.test(l)) || ''
    const token = (/Mode:\s*([A-Za-z]+)/.exec(line) || [])[1] || ''
    const mode = WARP_MODE_ARGS[token] || ''
    const status = await runWarpCli(exe, ['status'], 8000)
    const connected = /Status update:\s*Connected\b/.test(status.out)
    state.warpPrev = { mode, connected }
  } catch {
    state.warpPrev = null
  }
}

/** Put the Cloudflare app back in the mode it had before MUGEN switched it to proxy mode. */
export async function restoreWarpClientMode() {
  if (!state.warpRemembered) return { ok: true, restored: false }
  const prev = state.warpPrev
  state.warpRemembered = false
  state.warpPrev = null
  const exe = findWarpPath()
  if (!exe || !prev || (!prev.mode && prev.connected !== false)) return { ok: true, restored: false }
  try {
    if (prev.connected === false) await runWarpCli(exe, ['disconnect'], 8000)
    if (prev.mode) await runWarpCli(exe, ['mode', prev.mode], 8000)
    if (prev.connected !== false) await runWarpCli(exe, ['connect'], 10000)
  } catch { /* best effort */ }
  return { ok: true, restored: true }
}

/** Trace request through the local WARP proxy port; returns { ip, loc, warp } or null. */
async function traceWarp(port, signal, timeoutMs = 6000) {
  try {
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) signals.push(signal)
    const res = await fetchVia({ kind: 'warp', port, label: 'Cloudflare WARP' }, WARP_TRACE_URL, {
      method: 'GET',
      headers: { accept: 'text/plain' },
      signal: AbortSignal.any(signals),
    })
    if (!res.ok) { try { await res.body?.cancel() } catch {} ; return null }
    const text = await res.text()
    const field = (key) => {
      const m = new RegExp(`^${key}=(.+)$`, 'm').exec(text)
      return m ? m[1].trim() : ''
    }
    const warp = field('warp')
    const ip = field('ip')
    if (!warp || warp === 'off' || !ip) return null
    return { ip, loc: field('loc'), warp }
  } catch {
    return null
  }
}

async function waitWarpProxy(port, signal) {
  const deadline = Date.now() + WARP_PROXY_WAIT_MS
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Aborted')
    const trace = await traceWarp(port, signal)
    if (trace) return trace
    await sleep(500)
  }
  return null
}

/**
 * Bring Cloudflare WARP up in proxy mode on 127.0.0.1:<port> and verify a trace
 * request really leaves through WARP (`warp=on`). Mirrors opencode-infinite's
 * connect_warp: the app's daemon is switched to proxy mode, registered when
 * no registration exists, connected, and the trace confirms the exit IP.
 */
async function ensureWarpProxyConnected(route, signal) {
  const exe = route.path
  await rememberWarpMode(exe)
  const status = await runWarpCli(exe, ['status'], 8000)
  if (!status.ok) {
    throw new Error('Cloudflare WARP is not available: the Cloudflare app is not installed or warp-cli is not answering.')
  }
  let reg = await runWarpCli(exe, ['registration', 'show'], 8000)
  if (!reg.ok) {
    if (Date.now() < state.warpRegBlockedUntil) {
      throw new Error('Cloudflare is refusing new WARP registrations right now (HTTP 429). Try again later.')
    }
    for (let i = 0; i < 4 && !reg.ok; i++) {
      if (signal?.aborted) throw new Error('Aborted')
      const made = await runWarpCli(exe, ['registration', 'new'], 25000)
      if (made.ok) { reg = made; break }
      if (warpRegistrationRefused(made.out)) {
        state.warpRegBlockedUntil = Date.now() + WARP_REG_BLOCK_MS
        throw new Error('Cloudflare is refusing new WARP registrations right now (HTTP 429). Try again later.')
      }
      await sleep(700)
      reg = await runWarpCli(exe, ['registration', 'show'], 8000)
    }
    if (!reg.ok) throw new Error('Could not create a WARP registration (Cloudflare is refusing new ones for now).')
  }
  await runWarpCli(exe, ['mode', 'proxy'], 8000)
  const port = route.port || warpProxyPort()
  await runWarpCli(exe, ['proxy', 'port', String(port)], 8000)
  const connected = await runWarpCli(exe, ['connect'], 10000)
  if (!connected.ok) throw new Error(`warp-cli connect failed: ${shortText(connected.out)}`)
  const trace = await waitWarpProxy(port, signal)
  if (!trace) throw new Error(`Cloudflare WARP does not answer on 127.0.0.1:${port}.`)
  return trace
}

async function activateWarp(route, signal) {
  return ensureWarpProxyConnected(route, signal)
}

/**
 * New exit IP on WARP: a free registration is deleted and re-minted (only this
 * changes the address on the free tier); WARP+/Teams registrations stay and
 * rotate by reconnecting. Returns the new IP from the verified trace.
 */
async function rotateWarpRoute(route, signal) {
  const exe = route.path
  await rememberWarpMode(exe)
  const show = await runWarpCli(exe, ['registration', 'show'], 8000)
  const free = show.ok && warpRegistrationIsFree(show.out)
  await runWarpCli(exe, ['disconnect'], 8000)
  await sleep(350)
  if (free || !show.ok) {
    const del = await runWarpCli(exe, ['registration', 'delete'], 10000)
    if (del.ok || !show.ok) {
      // Wait for the daemon to drop the old registration before minting a new one.
      for (let i = 0; i < 24; i++) {
        const now = await runWarpCli(exe, ['registration', 'show'], 6000)
        if (!now.ok) break
        await sleep(250)
      }
    }
  }
  const trace = await ensureWarpProxyConnected(route, signal)
  return trace.ip
}

async function ensureTor(route, signal) {
  if (state.tor) return state.tor
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mugen-tor-'))
  const child = spawn(route.path, [
    '-SocksPort', 'auto',
    '-ControlPort', 'auto',
    '-CookieAuthentication', '0',
    '-DataDirectory', dataDir,
    '-Log', 'stdout',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  const onData = (buf) => { output = (output + buf.toString('utf8')).slice(-8000) }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  let exited = false
  child.on('exit', () => { exited = true })
  const deadline = Date.now() + TOR_BOOT_TIMEOUT_MS
  let socks = null
  let control = null
  while (Date.now() < deadline && (!socks || !control)) {
    if (signal?.aborted) { try { child.kill() } catch {} ; throw new Error('Aborted') }
    if (exited) break
    socks = socks || /SocksPort listening on ([0-9.]+):(\d+)/i.exec(output)
    control = control || /ControlPort listening on ([0-9.]+):(\d+)/i.exec(output)
    if (!socks || !control) await sleep(250)
  }
  if (!socks || !control) {
    try { child.kill() } catch {}
    const logTail = output.split('\n').filter((l) => /notice|error|warn/i.test(l)).slice(-2).join(' · ') || 'no log'
    throw new Error(`Tor did not start its ports (${logTail}).`)
  }
  state.tor = {
    child,
    controlHost: control[1],
    controlPort: Number(control[2]),
    socksHost: socks[1],
    socksPort: Number(socks[2]),
  }
  return state.tor
}

function stopTor() {
  if (!state.tor) return
  try { state.tor.child.kill() } catch { /* already gone */ }
  state.tor = null
}

async function torNewNym(tor, { timeoutMs = 8000, signal } = {}) {
  const socket = await connectTcp(tor.controlHost, tor.controlPort, { timeoutMs, signal })
  try {
    await writeChunk(socket, Buffer.from('AUTHENTICATE\r\nSIGNAL NEWNYM\r\nQUIT\r\n'))
    let ok = 0
    let msg = ''
    while (ok < 2) {
      const line = (await readFrom(socket, { until: Buffer.from('\r\n'), timeoutMs, signal })).toString('latin1')
      msg += `${line}\n`
      if (/^250/.test(line)) ok++
      else if (/^5\d\d/.test(line)) throw new Error(`Tor control refused the command: ${line.trim()}`)
    }
  } finally {
    socket.end()
    socket.destroy()
  }
}

async function activate(route, signal) {
  if (route.kind === 'warp') return activateWarp(route, signal)
  if (route.kind === 'tor') {
    const tor = await ensureTor(route, signal)
    return torNewNym(tor, { signal })
  }
  // Proxy routes: the echo below is the reachability check.
}

/** New IP on the route already in use (same route object, fresh exit address). */
async function rotateInPlace(route, signal) {
  if (route.kind === 'warp') {
    for (let i = 0; i < 2; i++) {
      const ip = await rotateWarpRoute(route, signal)
      if (ip && ip !== state.ip) return ip
    }
    return ''
  }
  if (route.kind === 'tor') {
    const tor = await ensureTor(route, signal)
    await torNewNym(tor, { signal })
    await sleep(500)
    return await echoIp({ route, signal })
  }
  return ''
}

function shortErr(err) {
  return String(err?.message || err || 'failed').replace(/\s+/g, ' ').slice(0, 140)
}

/**
 * Make sure a tunnel exit route is selected before a CLI lane starts. The
 * configured pool is tried in order (WARP, user proxies, Tor — Direct never
 * needs an echo); the first route that answers an IP echo is adopted. An
 * already-active tunnel route is re-verified first and kept when it answers.
 */
export async function ensureExitRoute({ signal } = {}) {
  const pool = buildRoutePool()
  const tunnels = pool.filter((r) => r.kind !== 'direct')
  const tried = []
  const result = (extra) => ({
    epoch: state.epoch, sessionKey: state.sessionKey, tried, ...extra,
  })

  if (state.route.kind !== 'direct' && tunnels.some((r) => sameRoute(r, state.route))) {
    // Reuse a just-verified tunnel route instead of paying for an external IP
    // echo before every small turn. Rotation and config changes invalidate it.
    const cacheMs = Number(process.env.MUGEN_ROUTE_CACHE_MS ?? 300000)
    if (state.ip && state.routeVerifiedAt && Number.isFinite(cacheMs) && cacheMs > 0 && Date.now() - state.routeVerifiedAt < cacheMs) {
      return result({ ok: true, changed: false, cached: true, route: state.route.label, kind: state.route.kind, ip: state.ip })
    }
    const ip = await echoIp({ route: state.route, signal }).catch(() => '')
    if (ip) {
      if (ip !== state.ip) state.ip = ip
      state.routeVerifiedAt = Date.now()
      return result({ ok: true, changed: false, route: state.route.label, kind: state.route.kind, ip })
    }
  }

  for (const route of tunnels) {
    if (signal?.aborted) return result({ ok: false, aborted: true, error: 'Aborted', route: state.route.label, ip: state.ip })
    const entry = { route: route.label }
    try {
      await activate(route, signal)
      const ip = await echoIp({ route, signal })
      if (ip) {
        entry.ip = ip
        tried.push(entry)
        adopt(route, ip)
        return result({ ok: true, changed: true, route: route.label, kind: route.kind, ip })
      }
      entry.error = 'no IP echo answer'
    } catch (err) {
      entry.error = shortErr(err)
    }
    tried.push(entry)
  }

  // Nothing tunnelled verified (or none configured): stay on Direct.
  const direct = pool.find((r) => r.kind === 'direct') || { kind: 'direct', label: 'Direct' }
  if (state.route.kind !== 'direct') adopt(direct, '')
  return result({
    ok: true, changed: false, route: direct.label, kind: 'direct', ip: state.ip,
    warning: tried.length ? 'No tunnel route verified; staying on Direct.' : '',
  })
}

async function doRotate({ reason = '', signal } = {}) {
  const pool = buildRoutePool()
  const prevIp = state.ip
  const tried = []
  let fallback = null

  // 1. Same route, fresh exit address: WARP free re-registration / Tor NEWNYM.
  if (state.route.kind === 'warp' || state.route.kind === 'tor') {
    const entry = { route: state.route.label, inPlace: true }
    try {
      const ip = await rotateInPlace(state.route, signal)
      entry.ip = ip || undefined
      if (ip && ip !== prevIp) {
        tried.push(entry)
        adopt(state.route, ip)
        return {
          ok: true, changed: true, reason, tried,
          route: state.route.label, ip, epoch: state.epoch, sessionKey: state.sessionKey,
        }
      }
      if (ip && !fallback) fallback = { route: state.route, ip }
      if (!ip) entry.error = 'exit IP did not change'
    } catch (err) {
      entry.error = shortErr(err)
    }
    tried.push(entry)
  }

  // 2. Other routes in the pool (Direct is always last).
  const candidates = pool.filter((r) => !sameRoute(r, state.route))
  if (!candidates.length && !tried.length) {
    // Direct-only pool: there is no other exit to switch to, but the request
    // identity still refreshes, so a session-keyed limit re-opens.
    adopt(state.route, state.ip)
    return {
      ok: true, changed: false, identityOnly: true, reason, tried: [],
      route: state.route.label, ip: state.ip, epoch: state.epoch, sessionKey: state.sessionKey,
    }
  }

  for (const route of candidates) {
    if (signal?.aborted) break
    const entry = { route: route.label }
    try {
      await activate(route, signal)
      const ip = await echoIp({ route, signal })
      entry.ip = ip
      if (ip && ip !== prevIp) {
        tried.push(entry)
        adopt(route, ip)
        return {
          ok: true, changed: true, reason, tried,
          route: route.label, ip, epoch: state.epoch, sessionKey: state.sessionKey,
        }
      }
      if (ip && !fallback) fallback = { route, ip }
      if (!ip) entry.error = 'no IP echo answer'
    } catch (err) {
      entry.error = shortErr(err)
    }
    tried.push(entry)
  }

  if (fallback) {
    // Every route answered with the IP we already have: the identity still
    // refreshes (new session key) but the exit IP itself did not change.
    adopt(fallback.route, fallback.ip)
    return {
      ok: true, changed: false, reason, tried,
      route: fallback.route.label, ip: fallback.ip, epoch: state.epoch, sessionKey: state.sessionKey,
    }
  }
  return {
    ok: false, changed: false, reason, tried,
    route: state.route.label, ip: state.ip, epoch: state.epoch, sessionKey: state.sessionKey,
    error: 'No exit route could be verified.',
  }
}

/**
 * Switch the exit route and refresh the request identity. Single-flight and
 * throttled (MUGEN_ROTATE_INTERVAL_MS, default 15s) so retry cycles cannot
 * stack rotations; returns { ok:false, throttled:true } inside the window.
 * `force:true` (free-limit recovery) bypasses the throttle.
 */
export async function rotateExitIp(opts = {}) {
  if (state.rotating) return state.rotating
  const minInterval = Number(process.env.MUGEN_ROTATE_INTERVAL_MS ?? ROTATE_MIN_INTERVAL_MS)
  if (!opts.force && Number.isFinite(minInterval) && Date.now() - state.lastRotationAt < minInterval) {
    return {
      ok: false, throttled: true, changed: false,
      route: state.route.label, ip: state.ip, epoch: state.epoch, sessionKey: state.sessionKey,
    }
  }
  state.lastRotationAt = Date.now()
  const run = doRotate(opts).finally(() => { state.rotating = null })
  state.rotating = run
  return run
}

/**
 * Disposable-session check: a throwaway session key against the provider's
 * models list through the active route. Proves the route reaches the gateway
 * before the run resumes on it.
 */
export async function probeDisposableSession({ baseUrl, signal } = {}) {
  const root = String(baseUrl || '').replace(/\/+$/, '')
  if (!root) return { ok: false, status: 0, reason: 'no base URL' }
  const started = Date.now()
  const signals = [AbortSignal.timeout(10000)]
  if (signal) signals.push(signal)
  try {
    const res = await chatFetch(`${root}/models`, {
      method: 'GET',
      headers: { accept: 'application/json', 'x-mugen-session': randomUUID() },
      signal: AbortSignal.any(signals),
    })
    try { await res.body?.cancel() } catch { /* already drained */ }
    return { ok: res.ok, status: res.status, ms: Date.now() - started }
  } catch (err) {
    return { ok: false, status: 0, ms: Date.now() - started, reason: shortErr(err) }
  }
}

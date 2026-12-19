/**
 * Loopback forward-proxy gate for MUGEN's CLI lanes.
 *
 * Ported from opencode-infinite's gate: the bundled agent binary is pointed at
 * a local HTTP proxy (HTTP_PROXY/HTTPS_PROXY) and every upstream connection it
 * opens is tunnelled over the exit route that is active at that moment. The
 * route is resolved per connection, so rotating the exit IP on a free-limit
 * refusal never requires restarting the CLI with other proxy settings — the
 * resumed run leaves through the fresh route.
 *
 * Transports: Direct is plain TCP, WARP/HTTP proxies use HTTP CONNECT, Tor and
 * SOCKS5 proxies use SOCKS5 (all via exit-ip.js). When a connection fails
 * while a rotation is in flight, the gate waits for the route to settle and
 * retries until the deadline, then answers 502.
 */
import net from 'node:net'
import {
  configureExitIp, exitRotationEnabled, ensureExitRoute, rotateExitIp,
  waitForActiveRoute, createTunnelSocket, getActiveRoute,
} from './exit-ip.js'
import { checkBlock } from './egress-monitor.js'

const GATE_HOST = '127.0.0.1'
const GATE_PORT_DEFAULT = 18130
const MAX_HEAD_BYTES = 64 * 1024
const HEAD_TIMEOUT_MS = 10000
const GATE_WAIT_MS_DEFAULT = 75000
const RETRY_DELAY_MS = 300
const NO_PROXY_LIST = '127.0.0.1,localhost,::1'

let server = null
let boundPort = 0
let starting = null
let stopping = false
let gateAbort = new AbortController()
const clientSockets = new Set()
const upstreamSockets = new Set()

function gateWaitMs() {
  const n = Number(process.env.MUGEN_GATE_WAIT_MS ?? GATE_WAIT_MS_DEFAULT)
  return Number.isFinite(n) && n > 0 ? n : GATE_WAIT_MS_DEFAULT
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Environment overlay that points a child at the gate. */
export function gateProxyEnv(url) {
  const proxy = String(url || '').replace(/\/+$/, '')
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: NO_PROXY_LIST,
    no_proxy: NO_PROXY_LIST,
  }
}

/** Start (or reuse) the gate; `port` defaults to MUGEN_GATE_PORT or 18130. */
export async function startExitGate({ port } = {}) {
  if (server && boundPort) return { port: boundPort, url: `http://127.0.0.1:${boundPort}` }
  if (starting) return starting
  starting = (async () => {
    const wanted = Number(port ?? process.env.MUGEN_GATE_PORT ?? GATE_PORT_DEFAULT)
    const listenPort = Number.isFinite(wanted) && wanted >= 0 && wanted < 65536 ? Math.round(wanted) : GATE_PORT_DEFAULT
    const attempt = (p) => new Promise((resolve, reject) => {
      const srv = net.createServer((socket) => handleClient(socket))
      const onError = (err) => reject(err)
      srv.once('error', onError)
      srv.listen(p, GATE_HOST, () => {
        srv.removeListener('error', onError)
        srv.on('error', () => {})
        resolve(srv)
      })
    })
    let srv
    try {
      srv = await attempt(listenPort)
    } catch (err) {
      // Preferred port taken or reserved: fall back to an ephemeral loopback port.
      if (listenPort !== 0 && (err?.code === 'EADDRINUSE' || err?.code === 'EACCES')) srv = await attempt(0)
      else throw err
    }
    server = srv
    boundPort = srv.address().port
    stopping = false
    gateAbort = new AbortController()
    return { port: boundPort, url: `http://127.0.0.1:${boundPort}` }
  })().finally(() => { starting = null })
  return starting
}

/** Stop the gate and tear down every open tunnel. */
export async function stopExitGate() {
  if (!server) { boundPort = 0; return { ok: true } }
  const srv = server
  server = null
  boundPort = 0
  stopping = true
  try { gateAbort.abort() } catch { /* already aborted */ }
  for (const s of clientSockets) { try { s.destroy() } catch { /* gone */ } }
  for (const s of upstreamSockets) { try { s.destroy() } catch { /* gone */ } }
  clientSockets.clear()
  upstreamSockets.clear()
  await new Promise((resolve) => srv.close(() => resolve()))
  stopping = false
  return { ok: true }
}

function sendError(client, status, reason, message) {
  try {
    if (client.destroyed || !client.writable) { client.destroy(); return }
    const body = `${message || reason}\n`
    client.end(
      `HTTP/1.1 ${status} ${reason}\r\n` +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
    )
  } catch { try { client.destroy() } catch { /* gone */ } }
}

function parseHead(headText) {
  const lines = headText.split('\r\n')
  const parts = String(lines[0] || '').trim().split(/\s+/)
  if (parts.length !== 3) return null
  const [method, target, version] = parts
  if (!/^HTTP\/1\.[01]$/.test(version)) return null
  const headers = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon <= 0) return null
    headers.push([line.slice(0, colon), line.slice(colon + 1).trim()])
  }
  return { method: method.toUpperCase(), target, version, headers }
}

function bareHost(host) {
  return String(host || '').replace(/^\[|\]$/g, '')
}

function parseHostPort(raw, defaultPort) {
  const s = String(raw || '').trim()
  if (!s) return null
  let host = ''
  let port = defaultPort
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end < 0) return null
    host = s.slice(1, end)
    const tail = s.slice(end + 1)
    if (tail.startsWith(':')) port = Number(tail.slice(1))
    else if (tail) return null
  } else {
    const first = s.indexOf(':')
    const last = s.lastIndexOf(':')
    if (first > 0 && first === last) {
      host = s.slice(0, first)
      port = Number(s.slice(first + 1))
    } else {
      host = s
    }
  }
  host = bareHost(host)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function openDirect(host, port, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    const socket = net.connect({ host, port })
    const done = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('error', onError)
      if (err) { socket.destroy(); reject(err) } else resolve(socket)
    }
    const onError = (err) => done(new Error(`Could not reach ${host}:${port} (${err.code || err.message}).`))
    const onAbort = () => done(new Error('Aborted'))
    const timer = setTimeout(() => done(new Error(`Timed out connecting to ${host}:${port}.`)), timeoutMs)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('connect', () => done(null))
  })
}

function openViaRoute(route, host, port) {
  if (!route || route.kind === 'direct') return openDirect(host, port, 10000, gateAbort.signal)
  return createTunnelSocket(route, { host, port, secure: false, timeoutMs: 12000, signal: gateAbort.signal })
}

/** Open a socket to host:port through whatever exit route is active, retrying while routes settle. */
async function dialUpstream(host, port) {
  const deadline = Date.now() + gateWaitMs()
  let lastErr = null
  let attempts = 0
  while (Date.now() < deadline) {
    if (stopping || gateAbort.signal.aborted) throw new Error('gate is stopping')
    const route = await waitForActiveRoute({ timeoutMs: Math.max(1000, deadline - Date.now()) })
    if (stopping || gateAbort.signal.aborted) throw new Error('gate is stopping')
    attempts += 1
    try {
      const socket = await openViaRoute(route, host, port)
      socket.setNoDelay(true)
      return socket
    } catch (err) {
      lastErr = err
      // Direct targets fail fast — retrying a refused local port for 75s helps nobody.
      if ((!route || route.kind === 'direct') && attempts >= 1) break
    }
    const left = deadline - Date.now()
    if (left <= 0) break
    await Promise.race([sleep(Math.min(RETRY_DELAY_MS, left)), new Promise((r) => gateAbort.signal.addEventListener('abort', r, { once: true }))])
  }
  throw new Error(`could not reach ${host}:${port} through the exit route${lastErr ? ` (${lastErr.message})` : ''}`)
}

function splice(client, upstream, rest) {
  upstreamSockets.add(upstream)
  const abortBoth = () => {
    upstreamSockets.delete(upstream)
    try { client.destroy() } catch { /* gone */ }
    try { upstream.destroy() } catch { /* gone */ }
  }
  client.on('error', abortBoth)
  upstream.on('error', abortBoth)
  client.on('close', () => {
    // The CLI side went away: tear down the tunnelled connection too.
    upstreamSockets.delete(upstream)
    try { upstream.destroy() } catch { /* gone */ }
  })
  upstream.on('close', () => {
    // The target finished: end the client gracefully so any bytes still
    // buffered toward a slow CLI side flush before the socket closes.
    upstreamSockets.delete(upstream)
    try { if (!client.destroyed) client.end() } catch { /* gone */ }
  })
  if (rest && rest.length) upstream.write(rest)
  upstream.pipe(client)
  client.pipe(upstream)
  client.resume()
}

/** Rewrite an absolute-form proxy request to origin-form, dropping proxy headers. */
function originRequest(headText, req, u) {
  const lines = [headText.split('\r\n')[0]]
  const first = lines[0]
  const parts = first.split(/\s+/)
  const target = `${u.pathname || '/'}${u.search || ''}`
  lines[0] = `${parts[0]} ${target} ${parts[2]}`
  let hasHost = false
  for (const [name, value] of req.headers) {
    const l = name.toLowerCase()
    if (l === 'proxy-connection' || l === 'proxy-authorization') continue
    if (l === 'host') hasHost = true
    lines.push(`${name}: ${value}`)
  }
  if (!hasHost) lines.splice(1, 0, `Host: ${u.host}`)
  return `${lines.join('\r\n')}\r\n\r\n`
}

async function handleRequest(client, headText, rest) {
  const req = parseHead(headText)
  if (!req) { sendError(client, 400, 'Bad Request', 'gate: malformed request head'); return }

  if (req.method === 'CONNECT') {
    const target = parseHostPort(req.target, 443)
    if (!target) { sendError(client, 400, 'Bad Request', 'gate: bad CONNECT target'); return }
    const upstream = await dialUpstream(target.host, target.port)
    client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: mugen-gate\r\n\r\n')
    splice(client, upstream, rest)
    return
  }

  let u = null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.target)) {
    try { u = new URL(req.target) } catch { u = null }
    if (!u || u.protocol !== 'http:') {
      sendError(client, 400, 'Bad Request', 'gate: only plain http absolute-form requests are forwarded (use CONNECT for https)')
      return
    }
  } else if (req.target.startsWith('/')) {
    // Origin-form sent straight to the proxy: the Host header names the target.
    const hostHeader = (req.headers.find(([n]) => n.toLowerCase() === 'host') || [])[1] || ''
    const hp = parseHostPort(hostHeader, 80)
    if (!hp) { sendError(client, 400, 'Bad Request', 'gate: missing Host header'); return }
    try { u = new URL(req.target, `http://${hostHeader}`) } catch { u = null }
    if (!u) { sendError(client, 400, 'Bad Request', 'gate: bad request target'); return }
  } else {
    sendError(client, 400, 'Bad Request', 'gate: unsupported request target')
    return
  }

  const port = Number(u.port) || 80
  const host = bareHost(u.hostname)
  if (!host) { sendError(client, 400, 'Bad Request', 'gate: bad target host'); return }
  const upstream = await dialUpstream(host, port)
  upstream.write(originRequest(headText, req, u))
  splice(client, upstream, rest)
}

function handleClient(client) {
  clientSockets.add(client)
  client.setNoDelay(true)
  client.on('close', () => clientSockets.delete(client))

  let head = Buffer.alloc(0)
  let done = false
  const cleanup = () => {
    clearTimeout(timer)
    client.removeListener('data', onData)
    client.removeListener('end', onEnd)
  }
  const timer = setTimeout(() => {
    if (done) return
    done = true
    cleanup()
    sendError(client, 408, 'Request Timeout', 'gate: request head timed out')
  }, HEAD_TIMEOUT_MS)
  const onEnd = () => {
    if (done) return
    done = true
    cleanup()
    client.destroy()
  }
  const onData = (chunk) => {
    if (done) return
    head = head.length ? Buffer.concat([head, chunk]) : chunk
    const idx = head.indexOf('\r\n\r\n')
    if (idx < 0) {
      if (head.length > MAX_HEAD_BYTES) {
        done = true
        cleanup()
        sendError(client, 431, 'Request Header Fields Too Large', 'gate: request head too large')
      }
      return
    }
    done = true
    cleanup()
    client.pause()
    const rest = head.subarray(idx + 4)
    const headText = head.subarray(0, idx).toString('latin1')
    handleRequest(client, headText, rest).catch((err) => {
      sendError(client, 502, 'Bad Gateway', `gate: ${err?.message || 'upstream unavailable'}`)
    })
  }
  client.on('data', onData)
  client.on('end', onEnd)
  client.on('error', () => { if (!done) { done = true; cleanup() } try { client.destroy() } catch { /* gone */ } })
  client.on('close', () => { if (!done) { done = true; cleanup() } })
}

/**
 * Prepare exit-IP routing for one CLI lane turn: configure the route pool,
 * start the loopback gate, make sure a verified route is active, and rotate
 * away from an address whose daily free block is already spent.
 */
export async function prepareCliExit(cfg = {}, { signal } = {}) {
  configureExitIp(cfg)
  if (!exitRotationEnabled(cfg)) return { enabled: false }
  const started = await startExitGate()
  let route = await ensureExitRoute({ signal })
  if (!signal?.aborted && route?.ip) {
    try {
      if (checkBlock(route.ip).spent) {
        const rotated = await rotateExitIp({ reason: 'egress block spent today', force: true, signal })
        if (rotated?.ok) {
          route = {
            ...route, ok: true, changed: Boolean(rotated.changed),
            kind: getActiveRoute().kind,
            route: rotated.route, ip: rotated.ip, epoch: rotated.epoch, sessionKey: rotated.sessionKey,
          }
        }
      }
    } catch { /* ledger unreadable — proceed on the current route */ }
  }
  return { enabled: true, gateUrl: started.url, route }
}

/**
 * Cloudflare relay for OpenCode CLI inference traffic.
 *
 * OpenCode's keyless free lane applies a per-IP fair-use quota and answers with
 * HTTP 429 / FreeUsageLimitError when it is exhausted. This module runs a small
 * local relay inside MUGEN that forwards only /inference/* requests to one or
 * more Cloudflare Workers deployed from `cloudflare/worker.js`. Each Worker
 * reaches https://opencode.ai from Cloudflare's egress network, so rotating
 * across Workers spreads requests over different egress IPs and fails over
 * around 429/5xx responses instead of dead-ending on this PC's IP.
 *
 * The OpenCode CLI is pointed at the local relay by merging an overlay into
 * OPENCODE_CONFIG_CONTENT (provider.opencode.options.baseURL). No key, cookie
 * or login is forged: the CLI still runs unmodified with whatever credentials
 * it already uses (`Authorization: Bearer public` for the free lane).
 */
import { truncate } from './util.js'

export const CF_RELAY_PREFIX = '/api/opencode/relay'
export const CF_RELAY_HEALTH_PATH = '/__relay/health'
export const OPENCODE_INFERENCE_PATH_PREFIX = '/inference/'
export const DEFAULT_OPENCODE_UPSTREAM = 'https://opencode.ai'

export const CF_MAX_RELAY_URLS = 32
export const CF_MAX_BODY_BYTES = 24 * 1024 * 1024
export const CF_HEADER_TIMEOUT_MS = 45_000
export const CF_PROBE_TIMEOUT_MS = 8_000
export const CF_COOLDOWN_RATE_LIMIT_MS = 60_000
export const CF_COOLDOWN_ERROR_MS = 15_000
export const CF_COOLDOWN_MAX_MS = 10 * 60_000
const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 530])

const REQUEST_SKIP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding',
  'x-mugen-relay-key',
])
const RESPONSE_SKIP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'content-encoding', 'content-length', 'set-cookie',
])

const state = {
  stats: { requests: 0, served: 0, rateLimited: 0, errors: 0, rotations: 0, directFallbacks: 0 },
  workers: new Map(), // baseUrl -> { cooldownUntil, lastStatus, lastError, lastUsedAt, failures }
  rrCursor: 0,
}

/** Reset counters and worker health (used by unit tests). */
export function resetCloudflareRelayState() {
  state.stats = { requests: 0, served: 0, rateLimited: 0, errors: 0, rotations: 0, directFallbacks: 0 }
  state.workers.clear()
  state.rrCursor = 0
}

/**
 * Normalize relay Worker URLs from an array or newline/comma/whitespace
 * separated string. Accepts a bare host, strips a pasted OpenCode inference
 * suffix (`/inference/...`) and trailing slashes, dedupes, caps at 32.
 */
export function normalizeRelayUrls(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\s,;]+/)
      : []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    let s = String(item ?? '').trim()
    if (!s) continue
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`
    let u
    try { u = new URL(s) } catch { continue }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue
    if (!u.hostname) continue
    let pathname = u.pathname.replace(/\/+$/, '')
    pathname = pathname.replace(/\/inference(?:\/.*)?$/i, '').replace(/\/+$/, '')
    const base = `${u.protocol}//${u.host}${pathname}`
    if (seen.has(base)) continue
    seen.add(base)
    out.push(base)
    if (out.length >= CF_MAX_RELAY_URLS) break
  }
  return out
}

/** Local relay base URL the OpenCode CLI should use as provider.opencode.options.baseURL. */
export function localRelayBaseUrl(port = Number(process.env.PORT || 4317)) {
  const p = Number.isFinite(Number(port)) && Number(port) > 0 ? Number(port) : 4317
  return `http://127.0.0.1:${p}${CF_RELAY_PREFIX}${OPENCODE_INFERENCE_PATH_PREFIX}openai/v1`
}

/** JSON overlay placed in OPENCODE_CONFIG_CONTENT to point OpenCode at the local relay. */
export function buildOpenCodeRelayConfigContent(cfg = {}, { port } = {}) {
  return JSON.stringify({
    provider: {
      opencode: {
        options: {
          baseURL: localRelayBaseUrl(port),
        },
      },
    },
  })
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Merge the relay overlay into `env.OPENCODE_CONFIG_CONTENT` (preserving any
 * existing OpenCode JSON config: other providers, models, options). Returns
 * the env object; when the relay is not enabled and configured, env is returned
 * untouched.
 */
export function applyOpenCodeRelayEnv(env, cfg = {}, { port } = {}) {
  const urls = normalizeRelayUrls(cfg?.cfRelayUrls)
  if (!cfg?.cfRelayEnabled || !urls.length) return env
  let existing = {}
  const raw = env?.OPENCODE_CONFIG_CONTENT
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (isPlainObject(parsed)) existing = parsed
    } catch { existing = {} }
  }
  const merged = { ...existing }
  const providers = isPlainObject(existing.provider) ? { ...existing.provider } : {}
  const opencode = isPlainObject(providers.opencode) ? { ...providers.opencode } : {}
  const options = isPlainObject(opencode.options) ? { ...opencode.options } : {}
  options.baseURL = localRelayBaseUrl(port)
  providers.opencode = { ...opencode, options }
  merged.provider = providers
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(merged) }
}

/** Status payload for the settings UI. */
export function cloudflareStatus(cfg = {}, { port } = {}) {
  const urls = normalizeRelayUrls(cfg?.cfRelayUrls)
  const now = Date.now()
  return {
    enabled: Boolean(cfg?.cfRelayEnabled),
    urls,
    hasKey: Boolean(cfg?.cfRelayKey),
    directFallback: Boolean(cfg?.cfRelayDirectFallback),
    localRelayUrl: localRelayBaseUrl(port),
    stats: { ...state.stats },
    workers: urls.map((url) => {
      const w = state.workers.get(url) || {}
      const cooldownUntil = Number(w.cooldownUntil || 0)
      return {
        url,
        cooling: cooldownUntil > now,
        cooldownUntil: cooldownUntil > now ? cooldownUntil : 0,
        lastStatus: w.lastStatus ?? null,
        lastError: w.lastError || '',
        lastUsedAt: w.lastUsedAt || 0,
        failures: w.failures || 0,
      }
    }),
  }
}

/** GET /__relay/health on a Worker. Returns the parsed / probe envelope. */
export async function probeWorker(url, { key = '', timeoutMs = CF_PROBE_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('probe timeout')), timeoutMs)
  const t0 = Date.now()
  const headers = { accept: 'application/json' }
  if (key) headers['x-mugen-relay-key'] = key
  try {
    const res = await fetch(`${url}${CF_RELAY_HEALTH_PATH}`, { method: 'GET', headers, signal: controller.signal })
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    const ok = res.ok && Boolean(body && body.ok === true)
    return {
      url,
      ok,
      status: res.status,
      latencyMs: Date.now() - t0,
      colo: body?.colo || null,
      country: body?.country || null,
      relay: body?.relay || null,
      worker: body?.worker || null,
      keyRequired: typeof body?.keyRequired === 'boolean' ? body.keyRequired : null,
      error: ok ? '' : `HTTP ${res.status}${body?.error ? `: ${body.error}` : ''}`,
      bodyPreview: truncate(text || '', 300),
    }
  } catch (err) {
    return {
      url,
      ok: false,
      status: 0,
      latencyMs: Date.now() - t0,
      colo: null,
      country: null,
      relay: null,
      worker: null,
      keyRequired: null,
      error: err?.name === 'AbortError' ? `timeout after ${timeoutMs} ms` : String(err?.message || err),
      bodyPreview: '',
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Probe every configured Worker URL concurrently. */
export async function probeCloudflareRelay({ urls, key = '', timeoutMs = CF_PROBE_TIMEOUT_MS } = {}) {
  const list = normalizeRelayUrls(urls)
  const results = await Promise.all(list.map((url) => probeWorker(url, { key, timeoutMs })))
  const reachable = results.filter((r) => r.ok).length
  return {
    at: Date.now(),
    total: results.length,
    reachable,
    ok: results.length > 0 && reachable === results.length,
    results,
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.headersSent) {
    try { res.end() } catch {}
    return
  }
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (err) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        const err = new Error('Request body too large')
        err.code = 'TOO_LARGE'
        fail(err)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0))
    })
    req.on('error', (err) => fail(err))
    req.on('aborted', () => fail(new Error('Request aborted')))
  })
}

function waitDrain(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

function cooldownFor(response, status) {
  if (status === 429) {
    const retryAfter = response?.headers?.get?.('retry-after')
    if (retryAfter) {
      const secs = Number(retryAfter)
      if (Number.isFinite(secs) && secs > 0) {
        return Math.min(CF_COOLDOWN_MAX_MS, Math.max(1000, Math.round(secs * 1000)))
      }
      const at = Date.parse(retryAfter)
      if (Number.isFinite(at)) return Math.min(CF_COOLDOWN_MAX_MS, Math.max(1000, at - Date.now()))
    }
    return CF_COOLDOWN_RATE_LIMIT_MS
  }
  return CF_COOLDOWN_ERROR_MS
}

function markWorker(url, patch) {
  const prev = state.workers.get(url) || {}
  state.workers.set(url, { ...prev, ...patch })
}

/**
 * Round-robin start position; Workers that are not cooling are tried first,
 * cooling Workers afterwards in order of earliest expiry so a request still
 * gets a chance once all Workers have been hit.
 */
function orderWorkers(urls) {
  const n = urls.length
  if (!n) return []
  const now = Date.now()
  const start = ((state.rrCursor % n) + n) % n
  const healthy = []
  const cooling = []
  for (let i = 0; i < n; i++) {
    const idx = (start + i) % n
    const url = urls[idx]
    const w = state.workers.get(url)
    const entry = { idx, url, cooldownUntil: Number(w?.cooldownUntil || 0) }
    if (entry.cooldownUntil > now) cooling.push(entry)
    else healthy.push(entry)
  }
  cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.idx - b.idx)
  return [...healthy, ...cooling]
}

/** Issue the upstream request and resolve once response headers arrive. */
async function fetchUpstream({ method, url, headers, body, key, timeoutMs }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), timeoutMs)
  try {
    const h = new Headers()
    for (const [k, v] of Object.entries(headers || {})) {
      if (v == null) continue
      const lower = k.toLowerCase()
      if (REQUEST_SKIP_HEADERS.has(lower)) continue
      if (Array.isArray(v)) {
        for (const item of v) h.append(k, String(item))
      } else {
        h.set(k, String(v))
      }
    }
    h.set('accept-encoding', 'identity')
    if (key) h.set('x-mugen-relay-key', key)
    const m = String(method || 'GET').toUpperCase()
    const hasBody = m !== 'GET' && m !== 'HEAD' && body && body.length > 0
    const response = await fetch(url, {
      method: m,
      headers: h,
      body: hasBody ? body : undefined,
      redirect: 'manual',
      signal: controller.signal,
    })
    clearTimeout(timer)
    return { response, controller }
  } catch (err) {
    clearTimeout(timer)
    return { error: err }
  }
}

/** Stream an upstream Response (including SSE) straight to the Express response. */
async function streamToClient(res, upstreamRes, { relayLabel, nodeLabel, controller }) {
  if (res.destroyed) {
    try { controller?.abort() } catch {}
    try { await upstreamRes.body?.cancel() } catch {}
    return false
  }
  const headers = {}
  upstreamRes.headers.forEach((value, name) => {
    const lower = name.toLowerCase()
    if (RESPONSE_SKIP_HEADERS.has(lower)) return
    headers[name] = value
  })
  headers['x-mugen-relay'] = relayLabel
  if (nodeLabel) headers['x-mugen-relay-node'] = nodeLabel
  if (!headers['cache-control']) headers['cache-control'] = 'no-store'
  res.writeHead(upstreamRes.status, headers)
  res.flushHeaders?.()
  try { res.socket?.setNoDelay?.(true) } catch {}

  const stream = upstreamRes.body
  if (!stream) {
    res.end()
    return true
  }
  const reader = stream.getReader()
  let clientClosed = false
  const onClose = () => {
    if (!res.writableEnded) {
      clientClosed = true
      try { controller?.abort() } catch {}
      reader.cancel().catch(() => {})
    }
  }
  res.once('close', onClose)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || clientClosed) break
      if (value && value.length) {
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        if (!res.write(chunk)) await waitDrain(res)
      }
    }
    if (!res.writableEnded) res.end()
    return true
  } catch (err) {
    try { await reader.cancel() } catch {}
    if (!res.writableEnded) {
      try { res.destroy(err instanceof Error ? err : undefined) } catch { try { res.end() } catch {} }
    }
    return false
  } finally {
    res.off('close', onClose)
  }
}

function splitRelayPath(req) {
  const original = req.originalUrl || req.url || '/'
  const qIdx = original.indexOf('?')
  const pathname = qIdx >= 0 ? original.slice(0, qIdx) : original
  const search = qIdx >= 0 ? original.slice(qIdx) : ''
  let subPath = pathname.startsWith(CF_RELAY_PREFIX) ? pathname.slice(CF_RELAY_PREFIX.length) : pathname
  if (!subPath.startsWith('/')) subPath = `/${subPath}`
  return { subPath, search }
}

/**
 * Express handler mounted at CF_RELAY_PREFIX BEFORE express.json(): the raw
 * request body must reach the Worker untouched (it can be several MB of JSON
 * or multipart) and the response is a raw SSE stream.
 */
export async function handleCloudflareRelay(req, res, { config } = {}) {
  const cfg = config || {}
  state.stats.requests += 1

  const { subPath, search } = splitRelayPath(req)
  if (!subPath.startsWith(OPENCODE_INFERENCE_PATH_PREFIX)) {
    sendJson(res, 404, { error: { message: 'MUGEN relay only proxies /inference/*', type: 'mugen.relay_not_found' } })
    return
  }
  if (!cfg.cfRelayEnabled) {
    sendJson(res, 503, { error: { message: 'Cloudflare relay is disabled in MUGEN settings.', type: 'mugen.relay_disabled' } })
    return
  }
  const urls = normalizeRelayUrls(cfg.cfRelayUrls)
  if (!urls.length) {
    sendJson(res, 503, { error: { message: 'Cloudflare relay is enabled but no Worker URLs are configured.', type: 'mugen.relay_no_workers' } })
    return
  }

  const declared = Number(req.headers['content-length'] || 0)
  if (Number.isFinite(declared) && declared > CF_MAX_BODY_BYTES) {
    sendJson(res, 413, { error: { message: `Relay request body exceeds ${CF_MAX_BODY_BYTES} bytes`, type: 'mugen.relay_body_too_large' } }, { connection: 'close' })
    return
  }
  let body
  try {
    body = await readRequestBody(req, CF_MAX_BODY_BYTES)
  } catch (err) {
    if (err?.code === 'TOO_LARGE') {
      state.stats.errors += 1
      sendJson(res, 413, { error: { message: `Relay request body exceeds ${CF_MAX_BODY_BYTES} bytes`, type: 'mugen.relay_body_too_large' } }, { connection: 'close' })
    } else {
      state.stats.errors += 1
      sendJson(res, 400, { error: { message: `Could not read relay request body: ${err?.message || err}`, type: 'mugen.relay_bad_body' } })
    }
    return
  }

  const key = String(cfg.cfRelayKey || '')
  const method = String(req.method || 'GET').toUpperCase()
  const ordered = orderWorkers(urls)
  let lastFailure = null

  for (const entry of ordered) {
    const attempt = await fetchUpstream({
      method,
      url: `${entry.url}${subPath}${search}`,
      headers: req.headers,
      body,
      key,
      timeoutMs: CF_HEADER_TIMEOUT_MS,
    })

    if (attempt.error) {
      const err = attempt.error
      const message = err?.name === 'AbortError' || /timeout/i.test(String(err?.message || ''))
        ? `upstream timeout after ${CF_HEADER_TIMEOUT_MS} ms`
        : String(err?.message || err)
      const prev = state.workers.get(entry.url) || {}
      markWorker(entry.url, {
        cooldownUntil: Date.now() + CF_COOLDOWN_ERROR_MS,
        lastStatus: 0,
        lastError: message,
        lastUsedAt: Date.now(),
        failures: (prev.failures || 0) + 1,
      })
      lastFailure = { status: 0, message }
      state.stats.rotations += 1
      continue
    }

    const status = attempt.response.status
    if (RETRY_STATUSES.has(status)) {
      const prev = state.workers.get(entry.url) || {}
      const cooldown = cooldownFor(attempt.response, status)
      const errText = `HTTP ${status}${status === 429 ? ' (rate limited)' : ''}`
      markWorker(entry.url, {
        cooldownUntil: Date.now() + cooldown,
        lastStatus: status,
        lastError: errText,
        lastUsedAt: Date.now(),
        failures: (prev.failures || 0) + 1,
      })
      try { await attempt.response.body?.cancel() } catch {}
      lastFailure = { status, message: errText }
      state.stats.rotations += 1
      continue
    }

    // Any non-retryable answer (2xx/3xx/4xx) is passed through untouched.
    markWorker(entry.url, {
      cooldownUntil: 0,
      lastStatus: status,
      lastError: '',
      lastUsedAt: Date.now(),
      failures: 0,
    })
    state.rrCursor = (entry.idx + 1) % urls.length
    state.stats.served += 1
    await streamToClient(res, attempt.response, {
      relayLabel: 'cloudflare',
      nodeLabel: String(entry.idx + 1),
      controller: attempt.controller,
    })
    return
  }

  // Every Worker failed: optional direct request from this machine.
  if (cfg.cfRelayDirectFallback) {
    const directBase = String(process.env.MUGEN_OPENCODE_UPSTREAM || DEFAULT_OPENCODE_UPSTREAM).replace(/\/+$/, '')
    const attempt = await fetchUpstream({
      method,
      url: `${directBase}${subPath}${search}`,
      headers: req.headers,
      body,
      key: '',
      timeoutMs: CF_HEADER_TIMEOUT_MS,
    })
    if (!attempt.error && !RETRY_STATUSES.has(attempt.response.status)) {
      state.stats.directFallbacks += 1
      state.stats.served += 1
      await streamToClient(res, attempt.response, {
        relayLabel: 'direct',
        nodeLabel: '',
        controller: attempt.controller,
      })
      return
    }
    if (attempt.error) {
      lastFailure = { status: 0, message: `direct: ${attempt.error?.message || attempt.error}` }
    } else {
      const status = attempt.response.status
      try { await attempt.response.body?.cancel() } catch {}
      lastFailure = { status, message: `direct HTTP ${status}` }
    }
  }

  const count = urls.length
  const plural = count === 1 ? 'Worker' : 'Workers'
  if (lastFailure?.status === 429) {
    state.stats.rateLimited += 1
    sendJson(res, 429, {
      error: {
        message: `MUGEN free-lane rate limit: all ${count} Cloudflare relay ${plural} were rate limited. Add more Workers or wait for cooldown.`,
        type: 'FreeUsageLimitError',
      },
    }, { 'x-mugen-relay': 'exhausted' })
    return
  }
  state.stats.errors += 1
  sendJson(res, 502, {
    error: {
      message: `Cloudflare relay unavailable: all ${count} relay ${plural} failed${lastFailure?.message ? ` (last: ${lastFailure.message})` : ''}.`,
      type: 'mugen.relay_unavailable',
    },
  }, { 'x-mugen-relay': 'exhausted' })
}

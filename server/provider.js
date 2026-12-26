import { PROVIDERS } from './config.js'
import { FREE_ONLINE_PROVIDER, FREE_ONLINE_DEFAULT_MODEL, FREE_TOOL_CALL_ONLY, fetchFreeModels, freeBaseUrl } from './free-online.js'
import {
  mugenFallbackCandidates, mugenFreeRouteOrder, mugenLaneLabel, mugenRouteLabel, resolveMugenEntry,
} from './mugen-models.js'
import { sleep, truncate } from './util.js'
import { hasScreenshots, withoutScreenshots } from './screenshots.js'
import { describeModel, effortsFor, getModelInfo, isTooLongError, noteModelInfo, takesImages } from './model-info.js'
import {
  chatFetch, configureExitIp, currentSessionKey, probeDisposableSession, rotateExitIp,
} from './exit-ip.js'

const RETRYABLE = new Set([429, 408, 425, 500, 502, 503, 504, 520, 522, 524])
// Local/custom/demo endpoints stay on-machine: falling back to a cloud model
// would leak prompts the user deliberately kept local.
const NO_CLOUD_FALLBACK = new Set(['custom', 'ollama', 'demo', 'opencode-cli', 'mugen-free'])

/* --------------------------- Dead-route parking ---------------------------
 * A route the gateway rejects as *gone* — 404 model_not_found, 401/402/403, or
 * a 400 naming the model itself — cannot come back on retry. Parking it for a
 * while keeps a renamed or retired id from burning a cycle (and the wait
 * banner) on every single run until upstream fixes it.
 */
const DEAD_ROUTE_MS = 15 * 60 * 1000
const deadRoutes = new Map()
const DEAD_STATUS = new Set([401, 402, 403, 404])
const DEAD_DETAIL = /toolcall model requires|does not exist|model_not_found|unknown model|invalid model|no such model|not a valid model|model is unavailable/i

const deadKey = (provider, model) => `${provider}|${model}`

/** True while this route is parked as gone. Parks expire on their own. */
export function isDeadRoute(provider, model) {
  const until = deadRoutes.get(deadKey(provider, model))
  if (!until) return false
  if (until <= Date.now()) { deadRoutes.delete(deadKey(provider, model)); return false }
  return true
}

/** Clear every parked route (tests, lane resets). */
export function resetDeadRoutes() {
  deadRoutes.clear()
}

/**
 * Record a route outcome for dead-route parking. `status == null` clears a
 * park (a later success revives the route). The OpenCode CLI lane reports
 * here too, from agent.js: its upstream retires ids the same way the gateway
 * does, and a parked CLI id is skipped before the binary is ever spawned.
 * A route with no HTTP status (the CLI primary rides the plan with an empty
 * baseUrl) only ever reaches the `status == null` branch, which clears.
 */
export function noteRouteOutcome(route, status, message) {
  const key = deadKey(route.provider, route.model)
  const gone = DEAD_STATUS.has(status) || (status === 400 && DEAD_DETAIL.test(String(message || '')))
  if (gone) deadRoutes.set(key, Date.now() + DEAD_ROUTE_MS)
  else if (status == null || RETRYABLE.has(status)) deadRoutes.delete(key)
}

/**
 * Build the ordered candidate chain for a request: the configured model first,
 * then (when autoFallback is on) MUGEN Free's healthy models or the user's own
 * backup provider keys, and finally Auto Free.
 *
 * `opts.tools` gates tool-call-only models out of a request that carries no
 * tools; `opts.includeDead` keeps parked routes (used only as a last-resort
 * plan when parking emptied the chain).
 */
export function buildRoutePlan(config, opts = {}) {
  const plan = []
  const seen = new Set()
  const allowToolCallOnly = !Array.isArray(opts.tools) || opts.tools.length > 0
  const pushRaw = (c) => {
    if (!c.model) return
    if (!allowToolCallOnly && FREE_TOOL_CALL_ONLY.has(c.model)) return
    if (opts.includeDead !== true && isDeadRoute(c.provider, c.model)) return
    const key = `${c.provider}|${c.model}`
    if (seen.has(key)) return
    seen.add(key)
    plan.push({ ...c, fallback: plan.length > 0 })
  }
  const push = (c) => {
    if (c.provider !== FREE_ONLINE_PROVIDER && !c.baseUrl) return
    pushRaw(c)
  }

  // OpenCode CLI is executed by its own runner (not over HTTP). Its free lane
  // has its own fair-use cooldown, so when auto-fallback is on the plan moves
  // to the selected model's MUGEN twin (if it exists on the Kilo lane) and then
  // the full keyless pool; with auto-fallback off the turn ends with
  // OpenCode's own limit message.
  if (config.provider === 'opencode-cli') {
    const entry = resolveMugenEntry(config)
    const primaryModel = config.model || 'opencode/big-pickle'
    pushRaw({
      provider: 'opencode-cli', baseUrl: '', apiKey: '', model: primaryModel,
      label: entry ? mugenRouteLabel(entry.name) : mugenLaneLabel('opencode-cli', primaryModel),
      mugenModel: entry?.id || '', fallback: false,
    })
    if (config.autoFallback !== false) {
      for (const c of mugenFallbackCandidates(config, opts)) {
        push({
          provider: c.provider, baseUrl: freeBaseUrl(), apiKey: '', model: c.model,
          label: c.label, mugenModel: c.mugenModel || '', fallback: true,
        })
      }
    }
    return plan
  }

  if (config.provider === FREE_ONLINE_PROVIDER) {
    const entry = resolveMugenEntry(config)
    const order = mugenFreeRouteOrder(config.model || FREE_ONLINE_DEFAULT_MODEL, opts)
    order.forEach((c, idx) => {
      if (idx > 0 && config.autoFallback === false) return
      push({
        provider: FREE_ONLINE_PROVIDER, baseUrl: freeBaseUrl(), apiKey: '', model: c.model,
        label: c.fallback ? c.label : (entry ? mugenRouteLabel(entry.name) : c.label),
        mugenModel: c.mugenModel || '',
      })
    })
    return plan
  }

  push({ provider: config.provider, baseUrl: config.baseUrl, apiKey: config.apiKey || '', model: config.model })
  if (config.autoFallback === false || NO_CLOUD_FALLBACK.has(config.provider) || config.provider === 'local') return plan

  // User's own backup provider keys (Settings → Model → Backup providers).
  for (const [pid, key] of Object.entries(config.providerKeys || {})) {
    const preset = PROVIDERS[pid]
    if (!preset || !key || pid === 'custom' || pid === 'demo' || pid === FREE_ONLINE_PROVIDER) continue
    push({ provider: pid, baseUrl: preset.baseUrl, apiKey: key, model: preset.defaultModel })
  }
  // Last resort: the keyless online lane.
  push({
    provider: FREE_ONLINE_PROVIDER, baseUrl: freeBaseUrl(), apiKey: '', model: FREE_ONLINE_DEFAULT_MODEL,
    label: mugenLaneLabel(FREE_ONLINE_PROVIDER, FREE_ONLINE_DEFAULT_MODEL),
  })
  return plan
}

function routeLabel(route) {
  if (route.provider === 'demo') return 'Demo'
  if (route.label) return route.label
  if (route.provider === 'opencode-cli' || route.provider === FREE_ONLINE_PROVIDER) {
    return mugenLaneLabel(route.provider, route.model)
  }
  const preset = PROVIDERS[route.provider]
  return `${preset?.label || route.provider} · ${route.model}`
}

const FREE_RETRY_BASE_MS = 2000
const FREE_RETRY_MAX_MS = 30000
const RETRY_AFTER_CAP_MS = 60000
const MODEL_COOLDOWN_MS = 30000

// Per-route cooldowns: a model that just answered 429/503 sits out while the
// rest of the pool is tried first in later retry cycles.
const routeCooldowns = new Map()
const cooldownKey = (route) => `${route.provider}|${route.model}`

/** Clear all per-model cooldowns (tests, lane resets). */
export function resetRouteCooldowns() {
  routeCooldowns.clear()
}

/** Epoch ms until this route's cooldown expires, or 0 when it is rested. */
export function routeCooldownUntil(route) {
  const until = routeCooldowns.get(cooldownKey(route)) || 0
  return until > Date.now() ? until : 0
}

function markRouteCooldown(route, retryAfterMs) {
  const ms = Math.min(Math.max(MODEL_COOLDOWN_MS, Number(retryAfterMs) || 0), 120000)
  routeCooldowns.set(cooldownKey(route), Date.now() + ms)
}

/** Parse a Retry-After header (delta-seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (value == null) return 0
  const secs = Number(String(value).trim())
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000))
  const when = Date.parse(String(value))
  return Number.isFinite(when) ? Math.max(0, when - now) : 0
}

/**
 * Jittered exponential backoff for free-pool retry cycles. Honours the
 * provider's Retry-After (capped per wait so a run re-checks at least once a
 * minute) and grows to a 30s ceiling instead of hammering a busy lane.
 */
export function freeRetryWaitMs({ cycle = 0, retryAfterMs = 0, baseMs = FREE_RETRY_BASE_MS, random = Math.random } = {}) {
  const base = Math.max(10, Number(baseMs) || FREE_RETRY_BASE_MS)
  const grown = Math.min(FREE_RETRY_MAX_MS, base * 2 ** Math.min(Math.max(0, cycle), 10))
  const jitter = Math.round(random() * Math.min(1000, grown * 0.25))
  const fromHeader = Math.min(Math.max(0, Number(retryAfterMs) || 0), RETRY_AFTER_CAP_MS)
  return Math.max(grown + jitter, fromHeader)
}

function rotateCycleOrder(routes, cycle) {
  if (cycle <= 0 || routes.length < 2) return routes
  const now = Date.now()
  const rested = routes.filter((r) => !(routeCooldowns.get(cooldownKey(r)) > now))
  const cooling = routes.filter((r) => routeCooldowns.get(cooldownKey(r)) > now)
  const rotate = (list) => {
    if (list.length < 2) return list
    const shift = cycle % list.length
    return [...list.slice(shift), ...list.slice(0, shift)]
  }
  // Rested models first (rotated so each cycle starts somewhere new), then the
  // cooling ones — still worth one probe in case a lane freed up early.
  return rested.length ? [...rotate(rested), ...cooling] : rotate(cooling)
}

function sleepCancellable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Aborted')); return }
    const onAbort = () => { cleanup(); reject(new Error('Aborted')) }
    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Stream a chat completion from an OpenAI-compatible endpoint.
 * Returns { content, reasoning, toolCalls, finishReason, usage, route }.
 *
 * Uses the route plan above: transient failures (429, 5xx, network) are retried
 * once, then the next provider/model in the chain is tried without losing the
 * conversation. `onRoute` is called whenever the request moves to a new route.
 *
 * When the plan contains a keyless free route and every route is busy with a
 * retryable error, the pool is cycled again after a jittered backoff that
 * honours Retry-After — indefinitely, until a model answers or the run signal
 * aborts (Stop button). Each wait is reported via `onRateLimitWait` so the UI
 * can show "waiting, retrying automatically" instead of a dead run. Opt out
 * with `endlessFree: false` on the config/opts, or bound the cycles with
 * `maxFreeWaitCycles`. Local/custom-only plans are never parked like this:
 * waiting cannot fix a local endpoint and must not hold a run hostage.
 */
export async function streamChat(opts) {
  const { config, messages, onDelta = () => {}, signal, onRoute, onRateLimitWait } = opts
  if (config.provider === 'demo') {
    return demoRespond({ messages, onDelta })
  }
  const routeOpts = { tools: opts.tools }
  let plan = buildRoutePlan(config, routeOpts)
  // Parking a route must never leave a run with nothing to try: if every
  // candidate is parked, take the unparked chain and let it report the error.
  if (plan.length === 0) plan = buildRoutePlan(config, { ...routeOpts, includeDead: true })
  if (plan.length === 0) {
    throw new Error('No model route is configured. Open Settings → Model and pick a model.')
  }
  configureExitIp({
    exitIpMode: config.exitIpMode,
    exitIpProxies: config.exitIpProxies,
    exitIpWarpPath: config.exitIpWarpPath,
    exitIpTorPath: config.exitIpTorPath,
  })

  const endless = opts.endlessFree !== false
    && config.endlessFree !== false
    && plan.some((r) => r.provider === FREE_ONLINE_PROVIDER)
  // Local-only plans (no cloud free-pool route) never wait on rate limits:
  // local models answer immediately or fail fast.
  const localOnly = !plan.some((r) => r.provider === FREE_ONLINE_PROVIDER)
  const maxCycles = Number.isFinite(Number(opts.maxFreeWaitCycles))
    ? Math.max(0, Number(opts.maxFreeWaitCycles))
    : Infinity
  const retryBaseMs = Number(opts.retryBaseMs) || Number(config.freeRetryBaseMs) || FREE_RETRY_BASE_MS

  let lastErr = null
  let lastFailedRoute = null
  const failures = []
  const fatalKeys = new Set()
  let cycle = 0

  while (true) {
    const routes = cycle === 0
      ? plan
      : rotateCycleOrder(plan.filter((r) => !fatalKeys.has(cooldownKey(r))), cycle)
    if (!routes.length) break
    const attemptsPerRoute = cycle === 0 ? 2 : 1
    let cycleRetryAfterMs = 0
    let cycleRetryable = false

    for (const route of routes) {
      for (let attempt = 0; attempt < attemptsPerRoute; attempt++) {
        if (signal?.aborted) throw new Error('Aborted')
        if (attempt === 0 && typeof onRoute === 'function') {
          try { onRoute({ ...route, label: routeLabel(route), attempt: 0, cycle, from: lastFailedRoute ? { provider: lastFailedRoute.provider, model: lastFailedRoute.model } : null, reason: lastErr ? shortReason(lastErr) : null }) } catch {}
        }
        try {
          const res = await streamChatOnce({
            ...opts,
            config: { ...config, provider: route.provider, baseUrl: route.baseUrl, apiKey: route.apiKey, model: route.model },
            modelOverride: route.model,
          })
          routeCooldowns.delete(cooldownKey(route))
          noteRouteOutcome(route, null, '')
          return { ...res, route: { provider: route.provider, model: route.model, label: routeLabel(route), mugenModel: route.mugenModel || '', fallback: route.fallback } }
        } catch (err) {
          lastErr = err
          if (signal?.aborted) throw new Error('Aborted')
          const status = err?.status
          noteRouteOutcome(route, status, err?.message)
          // A malformed request or rejected key will not succeed on retry:
          // park this route for the rest of the call and move down the chain.
          if (!RETRYABLE.has(status)) { fatalKeys.add(cooldownKey(route)); break }
          cycleRetryable = true
          if (err?.retryAfterMs) cycleRetryAfterMs = Math.max(cycleRetryAfterMs, err.retryAfterMs)
          if (status === 429 || status === 503) markRouteCooldown(route, err.retryAfterMs)
          if (attempt < attemptsPerRoute - 1) {
            // Local-only plans never wait on rate limits — fail fast so the
            // user can switch models or check their local server.
            if (localOnly) { fatalKeys.add(cooldownKey(route)); break }
            // A 429/503 just told us the model is busy: one quick re-probe
            // catches a transient blip, then we move on. Other transient
            // errors get the longer settling pause. (With a deep free pool,
            // a ~1s pause per model would take ~10s to walk the chain.)
            const pause = (status === 429 || status === 503) ? 150 + Math.random() * 150 : 650 + Math.random() * 450
            await sleepCancellable(pause, signal)
          }
        }
      }
      if (!failures.includes(route)) failures.push(route)
      lastFailedRoute = route
      if (plan.length > 1 && lastErr && typeof onRoute === 'function') {
        try { onRoute({ ...route, label: routeLabel(route), failed: true, attempt: attemptsPerRoute - 1, cycle, reason: shortReason(lastErr) }) } catch {}
      }
    }

    if (!cycleRetryable || !endless || cycle >= maxCycles) break

    // Rotate the exit route before the backoff: the next cycle walks the pool
    // from a fresh identity (new exit IP + session key), not the one that just
    // got rate-limited everywhere. The rotated route is verified with a
    // disposable-session probe against the free gateway before we resume.
    // Opt out with exitIpRotation: false on config/opts.
    let exitIp = null
    if ((opts.exitIpRotation ?? config.exitIpRotation) !== false) {
      try {
        const rotate = typeof opts.rotateExitIp === 'function' ? opts.rotateExitIp : rotateExitIp
        exitIp = await rotate({ reason: shortReason(lastErr), signal })
        if (exitIp?.ok && opts.verifyExitRoute !== false) {
          const probeBase = plan.find((r) => r.provider === FREE_ONLINE_PROVIDER)?.baseUrl
          if (probeBase) exitIp = { ...exitIp, probe: await probeDisposableSession({ baseUrl: probeBase, signal }) }
        }
      } catch { exitIp = null }
    }

    const waitMs = freeRetryWaitMs({ cycle, retryAfterMs: cycleRetryAfterMs, baseMs: retryBaseMs })
    const waitInfo = {
      waitMs,
      until: Date.now() + waitMs,
      cycle: cycle + 1,
      reason: shortReason(lastErr),
      tried: routes.map((r) => r.model),
      exitIp: exitIp || null,
      message: `Every free model is busy right now. Waiting ${Math.max(1, Math.round(waitMs / 1000))}s, then trying the pool again automatically (retry ${cycle + 1}).${exitIpNote(exitIp)} Your run has not stopped — press Stop to cancel.`,
    }
    if (typeof onRateLimitWait === 'function') {
      try { onRateLimitWait(waitInfo) } catch {}
    } else if (typeof onRoute === 'function') {
      try { onRoute({ provider: FREE_ONLINE_PROVIDER, model: '', label: 'MUGEN Free', rateLimitWait: true, attempt: 0, cycle: cycle + 1, reason: waitInfo.message }) } catch {}
    }
    cycle++
    await sleepCancellable(waitMs, signal)
  }

  const base = String(lastErr?.message || lastErr || 'The model is unavailable.')
  const tried = plan.map((r) => r.provider === FREE_ONLINE_PROVIDER ? r.model : (PROVIDERS[r.provider]?.label || r.provider)).join(' → ')
  const freeOnly = plan.every((r) => r.provider === FREE_ONLINE_PROVIDER)
  const err = new Error(
    plan.length > 1
      ? `${base}\n\n${freeOnly
        ? `Every free model is busy right now (tried ${plan.length}: ${tried}). Wait a few seconds and send again, or pick a different model under MUGEN Free in the model picker.`
        : `Tried ${plan.length} routes (${tried}). Wait a moment and send again, pick another model, or disable auto-fallback in Settings → Model.`}`
      : base,
  )
  err.status = lastErr?.status
  throw err
}

function shortReason(err) {
  const status = err?.status ? `${err.status} ` : ''
  const msg = String(err?.message || err || 'Unavailable').replace(/\s+/g, ' ').trim()
  return `${status}${msg}`.slice(0, 140)
}

/** One line for the wait banner describing what the exit rotation just did. */
function exitIpNote(rot) {
  if (!rot?.ok) return ''
  if (rot.changed && rot.ip) return ` Exit route switched to ${rot.route} — new exit IP ${rot.ip}.`
  if (rot.ip) return ` Exit route refreshed on ${rot.route} (exit IP ${rot.ip} unchanged).`
  return ` Request identity refreshed on ${rot.route}.`
}

// How many of a model's thinking settings its provider has refused.
const refusedHints = new Map()

async function streamChatOnce({
  config,
  messages,
  tools = [],
  signal,
  onDelta = () => {},
  temperature,
  maxTokens,
  modelOverride,
}) {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (!baseUrl) throw new Error('No base URL configured. Open Settings → Model to connect a provider.')
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`

  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
  // One identity per exit epoch: the session key rotates together with the
  // exit IP so a rate-limited identity never rides along on the new route.
  if (config.exitIpRotation !== false) headers['X-Mugen-Session'] = currentSessionKey()
  if (config.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'http://localhost:4317'
    headers['X-Title'] = 'MUGEN'
  }

  const body = {
    model: modelOverride || config.model,
    messages,
    stream: true,
    temperature: temperature ?? config.temperature ?? 0.2,
  }
  if (maxTokens) body.max_tokens = maxTokens
  if (tools.length) {
    body.tools = tools
    body.tool_choice = 'auto'
  }

  const effectiveThinking = config.instantReply ? 'off' : (config.thinkingLevel || 'medium')
  const supportsReasoningParam = ['mugen-free', 'openrouter', 'openai', 'groq', 'cerebras', 'xai'].includes(config.provider)
  const isGateway = config.provider === 'mugen-free' || config.provider === 'openrouter'
  // Settings to try in order; a refused one is dropped for the next, and the
  // last resort is to send none.
  let hints = []
  if (supportsReasoningParam) {
    if (effectiveThinking === 'off') {
      hints = [isGateway ? { reasoning: { effort: 'none', exclude: true } } : { reasoning_effort: 'low' }]
    } else if (effectiveThinking === 'low') {
      hints = [{ reasoning_effort: 'low' }]
    } else {
      hints = effortsFor(effectiveThinking, { ...config, model: body.model })
        .map((effort) => (isGateway ? { reasoning: { effort } } : { reasoning_effort: effort }))
    }
  }
  const hintKey = `${config.provider}|${baseUrl}|${body.model}|${effectiveThinking}`
  let hintAt = Math.min(refusedHints.get(hintKey) || 0, hints.length)
  const deepThinking = hints.length > 0 && (effectiveThinking === 'high' || effectiveThinking === 'max')

  // Idle watchdog: abort with HTTP 408 (retryable) if the provider stalls on
  // first token or stops sending chunks, so fallback routes engage promptly.
  // Deep thinking can stay silent for much longer before the first word.
  const firstChunkMs = config.instantReply ? 12_000 : deepThinking ? 120_000 : 25_000
  const streamIdleMs = config.instantReply ? 25_000 : deepThinking ? 120_000 : 45_000
  const controller = new AbortController()
  let idleTimer = null
  let timedOutReason = ''
  const armIdle = (ms, label = 'stream idle timeout') => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      timedOutReason = `The model stopped responding (${label}).`
      const err = new Error(timedOutReason)
      err.status = 408
      controller.abort(err)
    }, ms)
  }
  const onAbort = () => controller.abort(signal?.reason || new Error('Aborted'))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  armIdle(firstChunkMs, 'first-token timeout')

  const postChat = (payload) => chatFetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal })

  // Tool screenshots only go to models known to read images.
  const route = { ...config, model: body.model }
  let pictures = hasScreenshots(messages)
  if (pictures && !takesImages(route)) {
    pictures = false
    body.messages = withoutScreenshots(messages)
  }
  let picturesRefused = false

  let res
  let errorText = null
  try {
    while (true) {
      errorText = null
      res = await postChat({ ...body, ...hints[hintAt] })
      if (![400, 404, 415, 422].includes(res.status)) break
      errorText = await res.text().catch(() => '')
      if (isTooLongError({ status: 400, message: errorText })) break
      const hintsLeft = res.status === 400 && hintAt < hints.length
      if (pictures && (!hintsLeft || /image|vision|multimodal|modalit/i.test(errorText))) {
        pictures = false
        picturesRefused = true
        body.messages = withoutScreenshots(messages)
      } else if (hintsLeft) hintAt++
      else break
      armIdle(firstChunkMs, 'first-token timeout')
    }
    if (res.ok && hintAt > 0) refusedHints.set(hintKey, hintAt)
    if (res.ok && picturesRefused) noteModelInfo(route, { images: false })
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer)
    if (signal?.aborted) throw new Error('Aborted')
    if (timedOutReason) {
      const timeoutErr = new Error(timedOutReason)
      timeoutErr.status = 408
      throw timeoutErr
    }
    const cause = err?.cause?.code || err?.cause?.message || err?.message || String(err)
    const connErr = new Error(connectionError(endpoint, cause))
    connErr.status = 502
    throw connErr
  }

  if (!res.ok) {
    if (idleTimer) clearTimeout(idleTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    const text = errorText ?? await res.text().catch(() => '')
    const err = new Error(httpError(res.status, text, { ...config, model: modelOverride || config.model }))
    err.status = res.status
    err.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
    throw err
  }

  const contentType = res.headers.get('content-type') || ''

  try {
    if (contentType.includes('application/json')) {
      // Provider ignored stream:true and returned a complete JSON response.
      const json = await res.json()
      return consumeCompletion(json, onDelta)
    }
    if (!res.body) throw new Error('The provider returned an empty response body.')

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const state = { content: '', reasoning: '', toolCalls: new Map(), finishReason: null, usage: null }
    let sawDone = false

    const handleLine = (rawLine) => {
      const line = rawLine.trim()
      if (!line || line.startsWith(':')) return
      if (line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) return
      const data = line.startsWith('data:') ? line.slice(5).trim() : line
      if (data === '[DONE]') sawDone = true
      if (!data || data === '[DONE]') return
      let json
      try { json = JSON.parse(data) } catch { return }
      if (json.error) {
        const msg = json.error.message || JSON.stringify(json.error)
        throw new Error(`Provider error: ${msg}`)
      }
      consumeChunk(json, state, onDelta)
    }

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      armIdle(streamIdleMs, 'stream idle timeout')
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) handleLine(line)
    }

    const toolCalls = [...state.toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, tc]) => tc)
      .filter((tc) => tc.function.name)

    return {
      content: state.content,
      reasoning: state.reasoning,
      toolCalls,
      finishReason: state.finishReason,
      cutOff: cutOffReason(state, sawDone, config),
      usage: state.usage,
    }
  } catch (err) {
    if (signal?.aborted) throw new Error('Aborted')
    if (timedOutReason) {
      const timeoutErr = new Error(timedOutReason)
      timeoutErr.status = 408
      throw timeoutErr
    }
    throw err
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

function consumeChunk(json, state, onDelta) {
  if (json.usage) state.usage = json.usage
  const choice = json.choices?.[0]
  if (!choice) return
  if (choice.finish_reason) state.finishReason = choice.finish_reason
  const delta = choice.delta || choice.message || {}
  const reasoning = delta.reasoning_content ?? delta.reasoning
  if (typeof reasoning === 'string' && reasoning) {
    state.reasoning += reasoning
    onDelta({ type: 'thinking', text: reasoning })
  }
  if (typeof delta.content === 'string' && delta.content) {
    state.content += delta.content
    onDelta({ type: 'text', text: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const part of delta.tool_calls) {
      const index = Number.isInteger(part.index) ? part.index : 0
      let tc = state.toolCalls.get(index)
      if (!tc) {
        tc = { id: '', type: 'function', function: { name: '', arguments: '' } }
        state.toolCalls.set(index, tc)
      }
      if (part.id) tc.id = part.id
      if (part.function?.name) tc.function.name += part.function.name
      if (typeof part.function?.arguments === 'string') tc.function.arguments += part.function.arguments
      // Some providers send the whole tool call at once.
      if (part.function?.arguments && typeof part.function.arguments !== 'string') {
        tc.function.arguments += JSON.stringify(part.function.arguments)
      }
      if (tc.function.name) {
        onDelta({ type: 'tool_call', id: tc.id, name: tc.function.name, bytes: tc.function.arguments.length })
      }
    }
  }
}

function consumeCompletion(json, onDelta) {
  const state = { content: '', reasoning: '', toolCalls: new Map(), finishReason: null, usage: json.usage || null }
  consumeChunk(json, state, onDelta)
  const toolCalls = [...state.toolCalls.values()].filter((tc) => tc.function.name)
  return {
    content: state.content, reasoning: state.reasoning, toolCalls,
    finishReason: state.finishReason, cutOff: LENGTH_STOP.test(state.finishReason) ? 'length' : null, usage: state.usage,
  }
}

const LENGTH_STOP = /^(?:length|max_tokens)$/i
// Some local servers never mark the end of a reply. A missing marker only
// means a dropped connection on servers that normally send one.
const marksEnd = new Set()

/** Why a streamed reply is incomplete: 'length', 'dropped' or null. */
function cutOffReason(state, sawDone, config) {
  if (LENGTH_STOP.test(state.finishReason)) return 'length'
  const server = `${config.provider}|${normalizeBaseUrl(config.baseUrl)}`
  if (state.finishReason || sawDone) { marksEnd.add(server); return null }
  const local = config.provider === 'custom' || config.provider === 'ollama'
  return !local || marksEnd.has(server) ? 'dropped' : null
}

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

function httpError(status, body, config) {
  let detail = ''
  try {
    const json = JSON.parse(body)
    detail = json?.error?.message || json?.message || json?.error || ''
    if (typeof detail !== 'string') detail = JSON.stringify(detail)
  } catch {
    detail = body
  }
  detail = truncate(String(detail || '').trim(), 600)
  const hints = {
    400: 'Check the model name and that tools/function calling are supported.',
    401: 'Authentication failed. Check your API key in Settings → Model.',
    402: 'The provider says this account is out of credits.',
    403: 'The provider refused the request. Check key permissions or model access.',
    404: 'Not found. Check the base URL and model name in Settings → Model.',
    408: 'The provider timed out. Try again.',
    429: 'Rate limited by the provider. Wait a moment or pick a different model (MUGEN Free and local Ollama models are one click away).',
    500: 'The provider had an internal error. Try again.',
    502: 'The provider gateway is unavailable. Try again.',
    503: 'The provider is overloaded. Try again shortly.',
  }
  const hint = hints[status] || (status >= 500 ? 'The provider is having trouble. Try again.' : '')
  return (
    `Model request failed (HTTP ${status})${config?.model ? ` for "${config.model}"` : ''}.` +
    (detail ? `\n${detail}` : '') +
    (hint ? `\n${hint}` : '')
  )
}

function connectionError(endpoint, cause) {
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/.test(endpoint)
  const base = `Could not reach the model endpoint at ${endpoint} (${cause}).`
  if (isLocal) {
    return `${base}\nIs the local server running? For Ollama: install it from ollama.com, run "ollama serve", then "ollama pull <model>". Or pick another provider in Settings → Model.`
  }
  return `${base}\nCheck your internet connection and the base URL in Settings → Model.`
}

/** Ask an OpenAI-compatible provider which models it offers. */
export async function fetchModels(config) {
  if (config.provider === 'opencode-cli') {
    const { listOpenCodeModels } = await import('./opencode-cli.js')
    return listOpenCodeModels()
  }
  if (config.provider === FREE_ONLINE_PROVIDER) {
    const catalog = await fetchFreeModels({ refresh: true })
    return catalog.models.map((m) => ({
      id: m.id,
      label: m.name,
      contextLength: m.contextLength,
      free: true,
      blurb: m.blurb,
      tags: m.tags,
    }))
  }
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (!baseUrl) throw new Error('No base URL configured.')
  const origin = baseUrl.replace(/\/v1$/, '')
  const headers = { Accept: 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

  if (config.provider === 'ollama') {
    try {
      const res = await fetch(`${origin}/api/tags`, { headers, signal: AbortSignal.timeout(5000) })
      if (res.ok) {
        const json = await res.json()
        const models = (json.models || []).map((m) => m.name).filter(Boolean)
        return models.map((id) => ({ id, label: id }))
      }
    } catch {
      // fall through to OpenAI-compatible /models
    }
  }

  const endpoint = baseUrl.endsWith('/models') ? baseUrl : `${baseUrl}/models`
  const res = await fetch(endpoint, { headers, signal: AbortSignal.timeout(15000) })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(httpError(res.status, text, config))
  }
  const json = await res.json()
  const data = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
  for (const m of data) {
    const id = m?.id || m?.name
    if (id) noteModelInfo({ provider: config.provider, baseUrl, model: id }, describeModel(m))
  }
  let models = data
    .map((m) => ({
      id: m.id || m.name,
      label: m.name || m.id,
      contextLength: m.context_length || m.contextLength || null,
      free: isFreeModel(m),
    }))
    .filter((m) => m.id)
  // Put free models first (OpenRouter :free, zero-priced models) and sort by id.
  models.sort((a, b) => Number(b.free) - Number(a.free) || a.id.localeCompare(b.id))
  return models
}

const learning = new Map()

/**
 * Look up a model's limits before its first use. Best effort: a provider that
 * is slow or lists nothing must not hold up the answer.
 */
export async function learnModel(config, waitMs = 2500) {
  if (config.provider === 'demo' || config.provider === 'opencode-cli') return
  const info = getModelInfo(config)
  if (info.contextLength && info.images !== undefined) return
  const key = `${config.provider}|${config.baseUrl}|${config.model}`
  if (!learning.has(key)) {
    const load = config.provider === FREE_ONLINE_PROVIDER ? fetchFreeModels() : fetchModels(config)
    learning.set(key, Promise.resolve(load).catch(() => {}))
  }
  let timer
  await Promise.race([learning.get(key), new Promise((resolve) => { timer = setTimeout(resolve, waitMs) })])
  clearTimeout(timer)
}

function isFreeModel(m) {
  if (typeof m.id === 'string' && m.id.endsWith(':free')) return true
  const prompt = m.pricing?.prompt
  if (prompt !== undefined && Number(prompt) === 0) {
    const completion = m.pricing?.completion
    if (completion === undefined || Number(completion) === 0) return true
  }
  return false
}

/* ----------------------------------------------------------------------------
 * Demo provider — deterministic, offline, scripted. Not a language model.
 * It exercises the real agent loop and real tools so the UI and tooling can be
 * tried and tested without any API key.
 * ------------------------------------------------------------------------- */

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MUGEN — Demo</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #050505; color: #f4f4f2;
      font-family: Inter, system-ui, sans-serif; }
    main { text-align: center; padding: 48px; }
    .mark { width: 56px; height: 56px; border: 1px solid #fff; border-radius: 14px; display: grid; place-items: center;
      margin: 0 auto 28px; font-family: Georgia, serif; font-style: italic; font-size: 28px; }
    h1 { font-size: clamp(40px, 8vw, 84px); font-weight: 500; letter-spacing: -0.04em; margin: 0 0 12px; }
    p { color: #8a8a8a; font-size: 15px; letter-spacing: 0.02em; margin: 0; }
  </style>
</head>
<body>
  <main>
    <div class="mark">M</div>
    <h1>Built by MUGEN.</h1>
    <p>This page was written by an agent, inside your workspace.</p>
  </main>
</body>
</html>
`

const DEMO_PAGE_CHECK = `node -e "const fs=require('fs');const s=fs.readFileSync('mugen-demo/index.html','utf8');if(!s.includes('Built by MUGEN'))process.exit(1);console.log('Verified mugen-demo/index.html —', s.length, 'bytes')"`

const BUILD_RE = /\b(build|create|make|write|generate|scaffold|website|web ?page|landing|html|app)\b/i
const BROWSE_RE = /\b(browse|open (the )?(browser|site|page)|navigate|screenshot the (web|page))\b/i
const SCRAPE_RE = /\b(scrape|fetch|download|curl)\b/i
const SEARCH_RE = /\b(search (the )?(web|internet)|google|look up)\b/i
const PC_RE = /\b(pc|computer|desktop|screen ?shot|control (my|the) (pc|computer)|mouse|keyboard)\b/i
const FILES_RE = /\b(list|explore|files|project|workspace|structure)\b/i

function demoPlan(userText) {
  if (BROWSE_RE.test(userText)) {
    return {
      steps: [
        { tool: 'think', args: { thought: 'I will open a page in the built-in browser, capture it for the workbench, and read what is on it.' } },
        { tool: 'browse', args: { action: 'open', url: 'https://example.com' } },
      ],
      final: 'I opened **example.com** in the built-in browser.\n\n- The page snapshot is now visible in the **Browser** panel.\n- The browser tool supports `open`, `click`, `type`, `press`, `scroll`, `extract`, `links`, `screenshot` and `eval`.\n\nConnect a real model in **Settings → Model** and it can drive the browser on its own.',
    }
  }
  if (SCRAPE_RE.test(userText)) {
    return {
      steps: [
        { tool: 'think', args: { thought: 'I will fetch the page server-side, convert the HTML to readable text, and summarize it.' } },
        { tool: 'fetch_url', args: { url: 'https://example.com' } },
      ],
      final: 'I fetched **https://example.com** and converted the HTML into readable text.\n\nThis is the same `fetch_url` tool a real model uses for scraping docs, APIs and articles. For JavaScript-heavy pages, the agent uses `browse` instead.',
    }
  }
  if (SEARCH_RE.test(userText)) {
    return {
      steps: [
        { tool: 'think', args: { thought: 'I will run a keyless web search and collect the top results.' } },
        { tool: 'web_search', args: { query: userText.replace(/.*\b(?:about|for)\b/i, '').trim() || 'MUGEN coding agent' } },
      ],
      final: 'That was a live web search through the `web_search` tool.\n\nIt returns titles, URLs and snippets that a model can then open with `fetch_url` or `browse`.',
    }
  }
  if (PC_RE.test(userText)) {
    const steps = [
      { tool: 'think', args: { thought: 'I will take a desktop screenshot with the computer tool to confirm PC control works.' } },
      { tool: 'computer', args: { action: 'screenshot' } },
    ]
    return {
      steps,
      final: 'I captured your desktop with the `computer` tool.\n\nThat tool can also **move and click the mouse, type text, press keys, scroll, read the clipboard, list windows and launch apps** — on Windows it drives the real desktop. Every action is shown in the conversation with a screenshot.',
    }
  }
  if (BUILD_RE.test(userText)) {
    return {
      steps: [
        { tool: 'think', args: { thought: 'The user wants something built. I will plan, write a small self-contained page in mugen-demo/, then verify the file from a shell command.' } },
        {
          tool: 'todo_write',
          args: {
            todos: [
              { content: 'Write mugen-demo/index.html', status: 'in_progress' },
              { content: 'Verify the page via shell', status: 'pending' },
              { content: 'Summarize the result', status: 'pending' },
            ],
          },
        },
        { tool: 'write_file', args: { path: 'mugen-demo/index.html', content: DEMO_HTML } },
        {
          tool: 'todo_write',
          args: {
            todos: [
              { content: 'Write mugen-demo/index.html', status: 'completed' },
              { content: 'Verify the page via shell', status: 'in_progress' },
              { content: 'Summarize the result', status: 'pending' },
            ],
          },
        },
        { tool: 'run_command', args: { command: DEMO_PAGE_CHECK, description: 'Verify the generated page' } },
        {
          tool: 'todo_write',
          args: {
            todos: [
              { content: 'Write mugen-demo/index.html', status: 'completed' },
              { content: 'Verify the page via shell', status: 'completed' },
              { content: 'Summarize the result', status: 'completed' },
            ],
          },
        },
      ],
      final: 'Done. I built a small standalone page and verified it.\n\n**Created**\n- `mugen-demo/index.html` — a self-contained monochrome landing page.\n\n**Verified**\n- Ran a shell check confirming the file exists and contains the expected content.\n\nOpen `mugen-demo/index.html` in a browser to see it. Because this is Demo mode the steps are scripted — connect a real model in **Settings → Model** and MUGEN will plan and build whatever you ask.',
    }
  }
  if (FILES_RE.test(userText)) {
    return {
      steps: [
        { tool: 'list_dir', args: { path: '.', depth: 2 } },
        { tool: 'think', args: { thought: 'I have the workspace listing. I will summarize what is here.' } },
      ],
      final: 'Here is the workspace as I see it. The listing above came from the real `list_dir` tool, running against the workspace selected in MUGEN.\n\nDemo mode follows a small script, so for open-ended work connect a real model — local **Ollama** is unlimited and free, or bring a key for OpenRouter, Freebuff API, Groq or OpenAI.',
    }
  }
  return {
    steps: [{ tool: 'think', args: { thought: 'This is Demo mode: a scripted, offline agent. I will explain what I can demonstrate.' } }],
    final: 'You are talking to **Demo mode** — a scripted, offline agent that exercises the real tool pipeline without a language model.\n\nTry asking me to:\n\n- **“Build a landing page”** — writes `mugen-demo/index.html` and verifies it in the shell\n- **“List the project files”** — runs `list_dir` and `think`\n- **“Browse example.com”** — drives the built-in browser and updates the Browser panel\n- **“Scrape example.com”** — fetches and converts a page to text\n- **“Take a screenshot of my PC”** — controls your desktop\n\nThe UI, streaming, tools, approvals, files, terminal and browser panel all work exactly as they do with a real model. Open **Settings → Model** to connect Ollama (unlimited, local) or a cloud provider.',
  }
}

async function demoRespond({ messages, onDelta }) {
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { lastUserIdx = i; break }
  }
  const userText = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : ''
  const plan = demoPlan(userText)
  const after = messages.slice(lastUserIdx + 1)
  const usedNames = []
  for (const m of after) {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      for (const tc of m.tool_calls) {
        // Count every call, including repeated todo_write calls, by index.
        usedNames.push(tc.function?.name)
      }
    }
  }
  const stepIndex = usedNames.length
  const step = plan.steps[stepIndex]

  if (step) {
    await sleep(120)
    return {
      content: '',
      reasoning: '',
      toolCalls: [
        {
          id: `call_demo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: { name: step.tool, arguments: JSON.stringify(step.args) },
        },
      ],
      finishReason: 'tool_calls',
      usage: null,
    }
  }

  // Stream the final answer word by word.
  const words = plan.final.split(/(\s+)/)
  let content = ''
  for (const w of words) {
    content += w
    onDelta({ type: 'text', text: w })
    if (w.trim()) await sleep(8)
  }
  return { content, reasoning: '', toolCalls: [], finishReason: 'stop', usage: null }
}

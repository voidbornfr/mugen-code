/**
 * Image generation — free keyless providers + daily quota.
 *
 * Every request follows the same pipeline:
 *
 *   User asks for image
 *   → Check: has this user used < 5 today?   (no → "daily limit reached")
 *   → Check: has Whale used < 150 today?     (no → "Whale's out of images for today")
 *   → Generate image (FLUX.1-schnell on Hugging Face, then Pollinations)
 *   → Add +1 to that user's count and to the global count
 *
 * The quota lives in MUGEN_HOME/image-quota.json and resets at local midnight.
 * A slot is reserved while the image is being generated (so concurrent
 * requests can never overshoot a limit), and it is only counted once the
 * image actually came back from a provider — a failed generation releases its
 * slot and costs nothing.
 *
 * Providers need no account and no API key:
 *   1. FLUX.1 [schnell] on the Black Forest Labs Hugging Face Space, through its
 *      public Gradio API (`MUGEN_HF_IMAGE_SPACE` overrides the Space origin);
 *   2. Pollinations' anonymous image endpoint (`MUGEN_POLLINATIONS_BASE`,
 *      optional `MUGEN_POLLINATIONS_MODEL`).
 */
import fs from 'node:fs'
import path from 'node:path'
import { MUGEN_HOME, ensureHome, saveGeneratedFile } from './paths.js'

export const GLOBAL_IMAGE_POOL = 'Whale'
export const DEFAULT_USER_DAILY_LIMIT = 5
export const DEFAULT_GLOBAL_DAILY_LIMIT = 150
export const USER_LIMIT_MESSAGE = 'daily limit reached'
export const GLOBAL_LIMIT_MESSAGE = `${GLOBAL_IMAGE_POOL}'s out of images for today`

const QUOTA_FILE = path.join(MUGEN_HOME, 'image-quota.json')
const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

export class ImageGenError extends Error {
  constructor(message, { status = 500, code = 'IMAGE_GEN_FAILED' } = {}) {
    super(message)
    this.name = 'ImageGenError'
    this.status = status
    this.code = code
  }
}

/* --------------------------------- Limits --------------------------------- */

function envPositiveInt(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function imageUserDailyLimit() {
  return envPositiveInt('MUGEN_IMAGE_USER_DAILY_LIMIT', DEFAULT_USER_DAILY_LIMIT)
}

export function imageGlobalDailyLimit() {
  return envPositiveInt('MUGEN_IMAGE_GLOBAL_DAILY_LIMIT', DEFAULT_GLOBAL_DAILY_LIMIT)
}

/** Local calendar day the quota resets on, e.g. "2026-12-21". */
export function imageDayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(d.getTime())) return imageDayKey(new Date())
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function normalizeImageUserId(userId) {
  const raw = String(userId || '').trim()
  return USER_ID_RE.test(raw) ? raw : 'local'
}

/* --------------------------------- Quota ---------------------------------- */

function emptyQuota(date) {
  return { date, global: 0, users: {} }
}

function readQuotaFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const users = {}
    if (raw.users && typeof raw.users === 'object' && !Array.isArray(raw.users)) {
      for (const [id, count] of Object.entries(raw.users)) {
        const n = Number(count)
        if (USER_ID_RE.test(id) && Number.isFinite(n) && n > 0) users[id] = Math.floor(n)
      }
    }
    return {
      date: typeof raw.date === 'string' ? raw.date : '',
      global: Math.max(0, Math.floor(Number(raw.global) || 0)),
      users,
    }
  } catch {
    return null
  }
}

function writeQuotaFile(state) {
  ensureHome()
  const tmp = `${QUOTA_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, QUOTA_FILE)
}

/** Today's persisted counts, rolled over to zero if the stored day is stale. */
function currentQuotaState(now = new Date()) {
  const date = imageDayKey(now)
  const stored = readQuotaFile()
  if (!stored || stored.date !== date) return emptyQuota(date)
  return stored
}

// Slots held by generations that are still in flight. They count against the
// limits while the image is being made and are removed on commit or failure.
const inFlight = { global: 0, users: new Map() }

function inFlightForUser(userId) {
  return inFlight.users.get(userId) || 0
}

function addInFlight(userId, delta) {
  inFlight.global = Math.max(0, inFlight.global + delta)
  const next = Math.max(0, inFlightForUser(userId) + delta)
  if (next === 0) inFlight.users.delete(userId)
  else inFlight.users.set(userId, next)
}

/** Snapshot of the daily image quota for one user (including in-flight slots). */
export function getImageQuota({ userId, now = new Date() } = {}) {
  const date = imageDayKey(now)
  const state = currentQuotaState(now)
  const uid = normalizeImageUserId(userId)
  const userLimit = imageUserDailyLimit()
  const globalLimit = imageGlobalDailyLimit()
  const userUsed = (state.users[uid] || 0) + inFlightForUser(uid)
  const globalUsed = state.global + inFlight.global
  return {
    date,
    user: uid,
    userUsed,
    userLimit,
    userRemaining: Math.max(0, userLimit - userUsed),
    globalPool: GLOBAL_IMAGE_POOL,
    globalUsed,
    globalLimit,
    globalRemaining: Math.max(0, globalLimit - globalUsed),
    userLimitReached: userUsed >= userLimit,
    globalLimitReached: globalUsed >= globalLimit,
  }
}

/**
 * Check both limits and hold a slot. Throws ImageGenError (HTTP 429) with the
 * exact user-facing message when a limit is reached.
 */
export function reserveImageGeneration({ userId, now = new Date() } = {}) {
  const uid = normalizeImageUserId(userId)
  const state = currentQuotaState(now)
  const userLimit = imageUserDailyLimit()
  const globalLimit = imageGlobalDailyLimit()
  const userUsed = (state.users[uid] || 0) + inFlightForUser(uid)
  if (userUsed >= userLimit) {
    throw new ImageGenError(USER_LIMIT_MESSAGE, { status: 429, code: 'IMAGE_USER_LIMIT' })
  }
  const globalUsed = state.global + inFlight.global
  if (globalUsed >= globalLimit) {
    throw new ImageGenError(GLOBAL_LIMIT_MESSAGE, { status: 429, code: 'IMAGE_GLOBAL_LIMIT' })
  }
  addInFlight(uid, 1)
  return { userId: uid, date: imageDayKey(now), settled: false }
}

/** Generation succeeded: release the slot and add +1 to the user and global counts. */
export function commitImageGeneration(reservation, now = new Date()) {
  if (!reservation || reservation.settled) return currentQuotaState(now)
  reservation.settled = true
  addInFlight(reservation.userId, -1)
  const state = currentQuotaState(now)
  state.users[reservation.userId] = (state.users[reservation.userId] || 0) + 1
  state.global += 1
  writeQuotaFile(state)
  return state
}

/** Generation failed or was aborted: release the slot, count nothing. */
export function releaseImageGeneration(reservation) {
  if (!reservation || reservation.settled) return
  reservation.settled = true
  addInFlight(reservation.userId, -1)
}

/* ---------------------------- Keyless providers ---------------------------- */

const PROVIDER_TIMEOUT_MS = 120_000

function mimeToExt(mime) {
  const ct = String(mime || '').toLowerCase()
  if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg'
  if (ct.includes('webp')) return 'webp'
  return 'png'
}

function sniffImageMime(buf, fallback = '') {
  if (buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  }
  const ct = String(fallback || '').split(';')[0].trim().toLowerCase()
  return /^image\//.test(ct) ? ct : ''
}

async function readErrorDetail(res) {
  try {
    const text = await res.text()
    try {
      const json = JSON.parse(text)
      const detail = json?.error?.message || json?.errors?.[0]?.message || json?.error || json?.message
      if (typeof detail === 'string' && detail.trim()) return detail.trim().slice(0, 300)
    } catch {}
    return /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text.slice(0, 300)) ? String(text || '').trim().slice(0, 300) : ''
  } catch {
    return ''
  }
}

/** One AbortSignal that fires on the caller's abort or after `ms`. */
function withTimeout(signal, ms) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms)
  const onAbort = () => ctl.abort(signal.reason)
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: ctl.signal,
    done() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    },
  }
}

function isCallerAbort(err, signal) {
  return Boolean(signal?.aborted) && (err?.name === 'AbortError' || err?.name === 'TimeoutError' || signal.reason === err)
}

function abortError() {
  return Object.assign(new Error('Aborted'), { name: 'AbortError' })
}

/* --- 1. Hugging Face Space: FLUX.1 [schnell] over the public Gradio API --- */

const DEFAULT_HF_SPACE_BASE = 'https://black-forest-labs-flux-1-schnell.hf.space'

function hfSpaceBase() {
  return String(process.env.MUGEN_HF_IMAGE_SPACE || DEFAULT_HF_SPACE_BASE).replace(/\/+$/, '')
}

/** Parse a Gradio SSE stream body into its final event ({ event, data }). */
export function parseGradioEvents(text) {
  let last = null
  let current = null
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      current = { event: line.slice(6).trim(), data: '' }
    } else if (line.startsWith('data:') && current) {
      current.data += line.slice(5).trim()
      if (current.event === 'complete' || current.event === 'error') last = current
    }
  }
  return last
}

/**
 * Keyless FLUX.1-schnell via the official Black Forest Labs Hugging Face Space.
 * Two-step Gradio "call" API: POST starts a job → GET streams its result → GET the file.
 */
export async function generateViaHuggingFace({ prompt, signal, seed, width = 1024, height = 1024 } = {}) {
  const base = hfSpaceBase()
  const chosenSeed = Number.isFinite(seed) ? Math.floor(seed) : Math.floor(Math.random() * 2_147_483_647)
  const t = withTimeout(signal, PROVIDER_TIMEOUT_MS)
  try {
    let res = await fetch(`${base}/gradio_api/call/infer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // infer(prompt, seed, randomize_seed, width, height, num_inference_steps)
      body: JSON.stringify({ data: [prompt, chosenSeed, false, width, height, 4] }),
      signal: t.signal,
    })
    if (!res.ok) {
      const detail = await readErrorDetail(res)
      throw new ImageGenError(`FLUX (Hugging Face) failed (${res.status})${detail ? `: ${detail}` : ''}`, { status: 502, code: 'IMAGE_HF_ERROR' })
    }
    const eventId = (await res.json().catch(() => null))?.event_id
    if (!eventId || !/^[\w-]{1,80}$/.test(eventId)) {
      throw new ImageGenError('FLUX (Hugging Face) did not start a job.', { status: 502, code: 'IMAGE_HF_ERROR' })
    }

    res = await fetch(`${base}/gradio_api/call/infer/${eventId}`, { headers: { Accept: 'text/event-stream' }, signal: t.signal })
    if (!res.ok) {
      throw new ImageGenError(`FLUX (Hugging Face) failed (${res.status}).`, { status: 502, code: 'IMAGE_HF_ERROR' })
    }
    const final = parseGradioEvents(await res.text())
    if (!final || final.event !== 'complete') {
      let detail = ''
      try { detail = typeof JSON.parse(final?.data || 'null') === 'string' ? JSON.parse(final.data) : '' } catch {}
      throw new ImageGenError(
        `FLUX (Hugging Face) is busy or out of free GPU time${detail ? `: ${String(detail).slice(0, 200)}` : '.'}`,
        { status: 503, code: 'IMAGE_HF_BUSY' },
      )
    }
    let file = null
    try { file = JSON.parse(final.data)?.[0] } catch {}
    const filePath = typeof file === 'string' ? file : file?.path
    if (!filePath) throw new ImageGenError('FLUX (Hugging Face) returned no image.', { status: 502, code: 'IMAGE_HF_EMPTY' })
    // Only ever download from the Space itself, never a URL the reply points elsewhere.
    const fileUrl = `${base}/gradio_api/file=${filePath.split('/').map(encodeURIComponent).join('/')}`

    res = await fetch(fileUrl, { headers: { Accept: 'image/*' }, signal: t.signal })
    if (!res.ok) throw new ImageGenError(`Could not download the FLUX image (${res.status}).`, { status: 502, code: 'IMAGE_HF_ERROR' })
    const buf = Buffer.from(await res.arrayBuffer())
    const mime = sniffImageMime(buf, res.headers.get('content-type'))
    if (!mime || buf.length < 100) throw new ImageGenError('FLUX (Hugging Face) returned an empty image.', { status: 502, code: 'IMAGE_HF_EMPTY' })
    return { buffer: buf, mime, model: 'flux-1-schnell', route: 'huggingface' }
  } catch (err) {
    if (isCallerAbort(err, signal)) throw abortError()
    if (err instanceof ImageGenError) throw err
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new ImageGenError('FLUX (Hugging Face) took too long.', { status: 504, code: 'IMAGE_HF_TIMEOUT' })
    }
    throw new ImageGenError(`Could not reach FLUX (Hugging Face): ${err?.message || err}`, { status: 502, code: 'IMAGE_HF_UNREACHABLE' })
  } finally {
    t.done()
  }
}

/* --- 2. Pollinations: plain GET, anonymous tier (about 1 image / 45 s per network) --- */

const DEFAULT_POLLINATIONS_BASE = 'https://image.pollinations.ai'

function pollinationsBase() {
  return String(process.env.MUGEN_POLLINATIONS_BASE || DEFAULT_POLLINATIONS_BASE).replace(/\/+$/, '')
}

/** Optional: unset lets the service pick the model its anonymous tier serves. */
function pollinationsModel() {
  const raw = String(process.env.MUGEN_POLLINATIONS_MODEL || '').trim()
  return /^[a-z0-9][\w.-]{0,40}$/i.test(raw) ? raw : ''
}

export async function generateViaPollinations({ prompt, signal, seed } = {}) {
  const base = pollinationsBase()
  const model = pollinationsModel()
  const chosenSeed = Number.isFinite(seed) ? Math.floor(seed) : Math.floor(Math.random() * 1_000_000_000)
  const url = `${base}/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&seed=${chosenSeed}&nologo=true${model ? `&model=${encodeURIComponent(model)}` : ''}`
  const t = withTimeout(signal, PROVIDER_TIMEOUT_MS)
  try {
    const res = await fetch(url, { method: 'GET', headers: { Accept: 'image/*' }, signal: t.signal })
    if (!res.ok) {
      const detail = await readErrorDetail(res)
      if (res.status === 429 || res.status === 402) {
        throw new ImageGenError(
          `The free Pollinations service is rate-limited right now${detail ? `: ${detail}` : '.'}`,
          { status: 503, code: 'IMAGE_POLLINATIONS_RATE_LIMIT' },
        )
      }
      throw new ImageGenError(`Pollinations failed (${res.status})${detail ? `: ${detail}` : ''}`, { status: 502, code: 'IMAGE_POLLINATIONS_ERROR' })
    }
    const buf = Buffer.from(await res.arrayBuffer())
    const mime = sniffImageMime(buf, res.headers.get('content-type'))
    if (!mime) {
      const text = buf.toString('utf8').trim().slice(0, 300)
      throw new ImageGenError(`Pollinations did not return an image${text ? `: ${text}` : '.'}`, { status: 502, code: 'IMAGE_POLLINATIONS_ERROR' })
    }
    if (buf.length < 100) throw new ImageGenError('Pollinations returned an empty image.', { status: 502, code: 'IMAGE_POLLINATIONS_EMPTY' })
    return { buffer: buf, mime, model: `pollinations${model ? `/${model}` : ''}`, route: 'pollinations' }
  } catch (err) {
    if (isCallerAbort(err, signal)) throw abortError()
    if (err instanceof ImageGenError) throw err
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new ImageGenError('Pollinations took too long.', { status: 504, code: 'IMAGE_POLLINATIONS_TIMEOUT' })
    }
    throw new ImageGenError(`Could not reach Pollinations: ${err?.message || err}`, { status: 502, code: 'IMAGE_POLLINATIONS_UNREACHABLE' })
  } finally {
    t.done()
  }
}

/** Keyless providers in the order they are tried. Tests may replace `fn`. */
export const IMAGE_PROVIDERS = [
  { name: 'huggingface', fn: (opts) => generateViaHuggingFace(opts) },
  { name: 'pollinations', fn: (opts) => generateViaPollinations(opts) },
]

/**
 * Try each keyless provider in turn (FLUX on Hugging Face, then Pollinations).
 * No account or API key is involved. Only a caller abort stops the fallback.
 */
export async function generateWithImageProviders({ prompt, signal } = {}) {
  const errors = []
  for (const provider of IMAGE_PROVIDERS) {
    if (signal?.aborted) throw abortError()
    try {
      return await provider.fn({ prompt, signal })
    } catch (err) {
      if (err?.name === 'AbortError') throw err
      errors.push(err)
    }
  }
  const rateLimited = errors.some((e) => /BUSY|RATE_LIMIT/.test(e?.code || ''))
  throw new ImageGenError(
    rateLimited
      ? 'The free image generators are busy right now. Wait a minute and try again.'
      : `Image generation failed: ${errors.map((e) => e?.message || String(e)).join(' · ')}`,
    { status: 503, code: rateLimited ? 'IMAGE_PROVIDERS_BUSY' : 'IMAGE_PROVIDERS_FAILED' },
  )
}

/* ------------------------------- Public flow ------------------------------- */

export function normalizeImagePrompt(prompt) {
  return String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 1500)
}

/**
 * Full image pipeline: quota checks → keyless FLUX / Pollinations → +1 user, +1 global.
 * The image is written into `saveDir` (or `config.workspace`) when available so the
 * file lands on the user's PC; with neither it falls back to the artifact store.
 * Throws ImageGenError with the user-facing message on limits or failures.
 */
export async function generateImage({ prompt, userId, config = {}, signal, now = new Date(), saveDir, fileName, overwrite = false } = {}) {
  const clean = normalizeImagePrompt(prompt)
  if (!clean) {
    throw new ImageGenError('Describe the image you want me to create.', { status: 400, code: 'IMAGE_PROMPT_REQUIRED' })
  }

  // 1. has this user used < 5 today?  2. has Whale used < 150 today?
  const reservation = reserveImageGeneration({ userId, now })

  let result
  let saved
  try {
    // 3. Generate the image with the free keyless providers.
    result = await generateWithImageProviders({ prompt: clean, signal })
    const targetDir = saveDir !== undefined
      ? saveDir
      : (typeof config?.workspace === 'string' && config.workspace ? config.workspace : '')
    saved = saveGeneratedFile(result.buffer, {
      dir: targetDir,
      ext: mimeToExt(result.mime),
      name: fileName,
      overwrite,
      prefix: 'image',
      slug: clean,
    })
  } catch (err) {
    releaseImageGeneration(reservation)
    throw err
  }

  // 4. Add +1 to that user's count and to the global count.
  commitImageGeneration(reservation, now)

  return {
    kind: 'image',
    prompt: clean,
    url: saved.url || '',
    path: saved.path,
    name: saved.file,
    model: result.model,
    route: result.route,
  }
}

/** Test helper: forget persisted progress for the current day + release any in-flight slots. */
export function resetImageQuotaForTests() {
  inFlight.global = 0
  inFlight.users.clear()
  try { fs.unlinkSync(QUOTA_FILE) } catch {}
}

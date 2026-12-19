import fs from 'node:fs'
import { AUTOMATIONS_FILE, ensureHome } from './paths.js'
import { createSession, getSession, saveSession, newId } from './sessions.js'
import { MODE_IDS, DEFAULT_MODE } from './modes.js'

/**
 * Automations: saved agent runs with a schedule.
 *
 * A definition is prompt + posture (workspace, model, mode, agent, thinking,
 * skills, approval) + schedule. Every execution creates a real MUGEN thread so
 * the transcript, diffs, todos and tool cards are inspectable afterwards. The
 * scheduler is a single unref'd timer; no work happens while the process is
 * stopped, and a missed slot is caught up once on the next boot.
 */

const MAX_RUNS_PER_AUTOMATION = 20
const RUN_TIMEOUT_MS = 30 * 60 * 1000
const TICK_CEILING_MS = 30_000
const MAX_CONCURRENT_RUNS = 2
const THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max']
const APPROVAL_MODES = ['auto', 'ask', 'readonly']

function httpError(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ---------------------------------- Cron ---------------------------------- */

const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
const DAY_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

const CRON_SPECS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES },
  { name: 'day of week', min: 0, max: 7, names: DAY_NAMES },
]

function cronValue(token, spec) {
  const text = String(token || '').trim().toLowerCase()
  if (!text) return NaN
  if (spec.names && Object.prototype.hasOwnProperty.call(spec.names, text)) return spec.names[text]
  if (!/^\d+$/.test(text)) return NaN
  return Number(text)
}

function parseCronField(text, spec) {
  const raw = String(text || '').trim().toLowerCase()
  if (!raw) throw httpError(400, `Cron ${spec.name} field is empty.`)
  const values = new Set()
  for (const part of raw.split(',')) {
    if (!part) throw httpError(400, `Cron ${spec.name} field has an empty list item.`)
    let step = 1
    let range = part
    const slash = part.indexOf('/')
    if (slash >= 0) {
      range = part.slice(0, slash)
      const stepText = part.slice(slash + 1)
      if (!/^\d+$/.test(stepText)) throw httpError(400, `Cron ${spec.name} step must be a number.`)
      step = Number(stepText)
      if (step < 1 || step > spec.max - spec.min + 1) throw httpError(400, `Cron ${spec.name} step is out of range.`)
    }
    let lo
    let hi
    if (range === '*' || range === '?') {
      lo = spec.min
      hi = spec.max
    } else if (range.includes('-')) {
      const [a, b] = range.split('-')
      lo = cronValue(a, spec)
      hi = cronValue(b, spec)
      if (!Number.isInteger(lo) || !Number.isInteger(hi)) throw httpError(400, `Cron ${spec.name} range is invalid.`)
    } else {
      lo = cronValue(range, spec)
      if (!Number.isInteger(lo)) throw httpError(400, `Cron ${spec.name} value "${range}" is invalid.`)
      hi = step > 1 ? spec.max : lo
    }
    if (lo < spec.min || hi > spec.max || lo > hi) {
      throw httpError(400, `Cron ${spec.name} must stay between ${spec.min} and ${spec.max}.`)
    }
    for (let v = lo; v <= hi; v += step) values.add(v)
  }
  if (spec.name === 'day of week' && values.has(7)) {
    values.delete(7)
    values.add(0)
  }
  return { values, restricted: raw !== '*' && raw !== '?' }
}

export function parseCron(expression) {
  const text = String(expression || '').trim().replace(/\s+/g, ' ')
  if (!text) throw httpError(400, 'Cron expression is empty.')
  const parts = text.split(' ')
  if (parts.length !== 5) throw httpError(400, 'Cron needs five fields: minute hour day-of-month month day-of-week.')
  return {
    expression: text,
    minute: parseCronField(parts[0], CRON_SPECS[0]),
    hour: parseCronField(parts[1], CRON_SPECS[1]),
    day: parseCronField(parts[2], CRON_SPECS[2]),
    month: parseCronField(parts[3], CRON_SPECS[3]),
    weekday: parseCronField(parts[4], CRON_SPECS[4]),
  }
}

export function cronMatches(parsed, date) {
  if (!parsed.minute.values.has(date.getMinutes())) return false
  if (!parsed.hour.values.has(date.getHours())) return false
  if (!parsed.month.values.has(date.getMonth() + 1)) return false
  const dom = parsed.day.values.has(date.getDate())
  const dow = parsed.weekday.values.has(date.getDay())
  if (parsed.day.restricted && parsed.weekday.restricted) return dom || dow
  return dom && dow
}

/** First matching minute strictly after `fromMs`, or 0 when nothing matches in five years. */
export function nextCronRun(parsed, fromMs = Date.now()) {
  const cursor = new Date(fromMs)
  cursor.setSeconds(0, 0)
  cursor.setMinutes(cursor.getMinutes() + 1)
  const deadline = fromMs + 5 * 366 * 24 * 60 * 60 * 1000
  while (cursor.getTime() <= deadline) {
    if (!parsed.month.values.has(cursor.getMonth() + 1)) {
      cursor.setDate(1)
      cursor.setMonth(cursor.getMonth() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }
    if (!parsed.hour.values.has(cursor.getHours())) {
      cursor.setMinutes(0, 0, 0)
      cursor.setHours(cursor.getHours() + 1)
      continue
    }
    if (!parsed.minute.values.has(cursor.getMinutes())) {
      cursor.setSeconds(0, 0)
      cursor.setMinutes(cursor.getMinutes() + 1)
      continue
    }
    if (cronMatches(parsed, cursor)) return cursor.getTime()
    cursor.setHours(0, 0, 0, 0)
    cursor.setDate(cursor.getDate() + 1)
  }
  return 0
}

/* -------------------------------- Schedule -------------------------------- */

function validTime(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim())
  if (!m) return null
  const hour = Number(m[1])
  const minute = Number(m[2])
  if (hour > 23 || minute > 59) return null
  return { hour, minute, text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` }
}

export function normalizeSchedule(input) {
  const raw = input && typeof input === 'object' ? input : { type: 'manual' }
  const type = String(raw.type || 'manual')
  if (type === 'manual') return { type: 'manual' }
  if (type === 'minutes' || type === 'hours') {
    const every = Number(raw.every)
    const max = type === 'minutes' ? 1440 : 168
    if (!Number.isInteger(every) || every < 1 || every > max) {
      throw httpError(400, `Every ${type === 'minutes' ? 'N minutes' : 'N hours'} must be a whole number from 1 to ${max}.`)
    }
    return { type, every }
  }
  if (type === 'daily') {
    const time = validTime(raw.time)
    if (!time) throw httpError(400, 'Daily schedule needs a time as HH:MM.')
    let days = Array.isArray(raw.days) ? [...new Set(raw.days.map(Number))] : []
    days = days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b)
    if (!days.length) days = [0, 1, 2, 3, 4, 5, 6]
    return { type: 'daily', time: time.text, days }
  }
  if (type === 'cron') {
    const expression = String(raw.expression || '').trim()
    parseCron(expression)
    return { type: 'cron', expression: expression.replace(/\s+/g, ' ') }
  }
  throw httpError(400, 'Schedule type must be manual, minutes, hours, daily or cron.')
}

function nextDailyRun(schedule, fromMs) {
  const time = validTime(schedule.time)
  if (!time) return 0
  const days = new Set(Array.isArray(schedule.days) && schedule.days.length ? schedule.days : [0, 1, 2, 3, 4, 5, 6])
  const start = new Date(fromMs)
  for (let i = 0; i < 15; i++) {
    const candidate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, time.hour, time.minute, 0, 0)
    if (candidate.getTime() <= fromMs) continue
    if (!days.has(candidate.getDay())) continue
    return candidate.getTime()
  }
  return 0
}

export function nextRunForSchedule(schedule, fromMs = Date.now()) {
  const normalized = normalizeSchedule(schedule)
  if (normalized.type === 'manual') return 0
  if (normalized.type === 'minutes') return fromMs + normalized.every * 60_000
  if (normalized.type === 'hours') return fromMs + normalized.every * 3_600_000
  if (normalized.type === 'daily') return nextDailyRun(normalized, fromMs)
  return nextCronRun(parseCron(normalized.expression), fromMs)
}

/** Human line for the UI, kept server-side so the schedule text never drifts. */
export function describeSchedule(schedule) {
  const s = normalizeSchedule(schedule)
  if (s.type === 'manual') return 'Manual'
  if (s.type === 'minutes') return `Every ${s.every} minute${s.every === 1 ? '' : 's'}`
  if (s.type === 'hours') return `Every ${s.every} hour${s.every === 1 ? '' : 's'}`
  if (s.type === 'daily') {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const days = s.days.length === 7 ? 'every day' : s.days.map((d) => dayNames[d]).join(', ')
    return `${days} at ${s.time}`
  }
  return `Cron ${s.expression}`
}

/* --------------------------------- Storage -------------------------------- */

let storeCache = null

function emptyStore() {
  return { version: 1, automations: {} }
}

function normalizeRun(run) {
  if (!run || typeof run !== 'object') return null
  return {
    id: String(run.id || ''),
    trigger: run.trigger === 'schedule' ? 'schedule' : 'manual',
    status: ['running', 'completed', 'error', 'aborted', 'timeout'].includes(run.status) ? run.status : 'error',
    startedAt: Number(run.startedAt) || Date.now(),
    finishedAt: Number(run.finishedAt) || null,
    durationMs: Number(run.durationMs) || 0,
    sessionId: String(run.sessionId || ''),
    runId: String(run.runId || ''),
    error: String(run.error || ''),
    summary: String(run.summary || ''),
    toolCalls: Number(run.toolCalls) || 0,
  }
}

function normalizeRecord(id, raw) {
  if (!raw || typeof raw !== 'object') return null
  const schedule = (() => {
    try { return normalizeSchedule(raw.schedule) } catch { return { type: 'manual' } }
  })()
  const enabled = raw.enabled !== false
  return {
    id,
    name: String(raw.name || 'Automation').slice(0, 80),
    prompt: String(raw.prompt || '').slice(0, 20_000),
    schedule,
    enabled,
    workspace: String(raw.workspace || ''),
    model: String(raw.model || '').slice(0, 200),
    agentMode: MODE_IDS.includes(raw.agentMode) ? raw.agentMode : DEFAULT_MODE,
    agent: String(raw.agent || 'default').slice(0, 60),
    thinkingLevel: THINKING_LEVELS.includes(raw.thinkingLevel) ? raw.thinkingLevel : 'medium',
    skills: Array.isArray(raw.skills) ? raw.skills.filter((s) => typeof s === 'string').slice(0, 20) : [],
    approvalMode: APPROVAL_MODES.includes(raw.approvalMode) ? raw.approvalMode : 'auto',
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    lastRunAt: Number(raw.lastRunAt) || 0,
    lastStatus: String(raw.lastStatus || ''),
    lastError: String(raw.lastError || '').slice(0, 1000),
    nextRunAt: Number(raw.nextRunAt) || 0,
    runs: Array.isArray(raw.runs) ? raw.runs.map(normalizeRun).filter(Boolean).slice(0, MAX_RUNS_PER_AUTOMATION) : [],
  }
}

function loadStore({ fresh = false } = {}) {
  if (storeCache && !fresh) return storeCache
  let stored = null
  try { stored = JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf8')) } catch { stored = null }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = emptyStore()
  if (!stored.automations || typeof stored.automations !== 'object' || Array.isArray(stored.automations)) stored.automations = {}
  for (const [id, record] of Object.entries(stored.automations)) {
    const normalized = normalizeRecord(id, record)
    if (normalized) stored.automations[id] = normalized
    else delete stored.automations[id]
  }
  storeCache = stored
  return stored
}

function saveStore(store) {
  ensureHome()
  const tmp = `${AUTOMATIONS_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch {}
  fs.renameSync(tmp, AUTOMATIONS_FILE)
  storeCache = store
}

/* --------------------------------- Runtime -------------------------------- */

let runtimeRef = null
let getConfigRef = () => ({ workspace: '', model: '', provider: '' })
let started = false
let timer = null
let lastTickAt = 0
let lastFiredAt = 0
const active = new Map() // automationId -> { entry, promise }
const clients = new Set()

export function configureAutomations({ runtime, getConfig } = {}) {
  if (runtime) runtimeRef = runtime
  if (typeof getConfig === 'function') getConfigRef = getConfig
  return schedulerStatus()
}

function emit(event, payload = {}) {
  const frame = `data: ${JSON.stringify({ type: 'automation', event, at: Date.now(), ...payload })}\n\n`
  for (const client of [...clients]) {
    try { client.write(frame) } catch {}
  }
}

export function subscribeAutomationEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  res.write(`data: ${JSON.stringify({ type: 'automation', event: 'snapshot', at: Date.now(), automations: listAutomations().automations })}\n\n`)
  clients.add(res)
  const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 15_000)
  res.on('close', () => {
    clearInterval(ping)
    clients.delete(res)
  })
}

/* --------------------------------- Public --------------------------------- */

function publicRun(run) {
  if (!run) return null
  return {
    id: run.id,
    trigger: run.trigger,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    sessionId: run.sessionId,
    runId: run.runId,
    error: run.error,
    summary: run.summary,
    toolCalls: run.toolCalls,
  }
}

function publicAutomation(record, { detail = false } = {}) {
  const live = active.get(record.id)
  return {
    id: record.id,
    name: record.name,
    prompt: record.prompt,
    schedule: record.schedule,
    scheduleLabel: describeSchedule(record.schedule),
    enabled: record.enabled,
    workspace: record.workspace,
    model: record.model,
    agentMode: record.agentMode,
    agent: record.agent,
    thinkingLevel: record.thinkingLevel,
    skills: record.skills,
    approvalMode: record.approvalMode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastRunAt: record.lastRunAt,
    lastStatus: record.lastStatus,
    lastError: record.lastError,
    nextRunAt: record.nextRunAt,
    running: Boolean(live),
    activeRunId: live?.entry?.runId || '',
    runCount: record.runs.length,
    lastRun: publicRun(record.runs[0]),
    ...(detail ? { runs: record.runs.map(publicRun) } : {}),
  }
}

export function listAutomations() {
  const store = loadStore()
  const rows = Object.values(store.automations)
    .map((record) => publicAutomation(record))
    .sort((a, b) => (b.lastRunAt || b.createdAt) - (a.lastRunAt || a.createdAt))
  return {
    automations: rows,
    scheduler: schedulerStatus(),
    running: rows.filter((row) => row.running).length,
    enabled: rows.filter((row) => row.enabled).length,
    total: rows.length,
  }
}

export function getAutomation(id) {
  const record = loadStore().automations[String(id)]
  if (!record) throw httpError(404, 'Automation not found.')
  return publicAutomation(record, { detail: true })
}

function readInput(input, base = {}) {
  const body = input && typeof input === 'object' ? input : {}
  const name = body.name !== undefined ? String(body.name).replace(/\s+/g, ' ').trim().slice(0, 80) : base.name
  const prompt = body.prompt !== undefined ? String(body.prompt).trim().slice(0, 20_000) : base.prompt
  if (!name) throw httpError(400, 'Automation needs a name.')
  if (!prompt) throw httpError(400, 'Automation needs a prompt.')
  const schedule = body.schedule !== undefined ? normalizeSchedule(body.schedule) : normalizeSchedule(base.schedule)
  return {
    name,
    prompt,
    schedule,
    enabled: typeof body.enabled === 'boolean' ? body.enabled : (base.enabled !== false),
    workspace: body.workspace !== undefined ? String(body.workspace || '').trim() : (base.workspace || ''),
    model: body.model !== undefined ? String(body.model || '').trim().slice(0, 200) : (base.model || ''),
    agentMode: MODE_IDS.includes(body.agentMode) ? body.agentMode : (MODE_IDS.includes(base.agentMode) ? base.agentMode : DEFAULT_MODE),
    agent: body.agent !== undefined ? String(body.agent || 'default').trim().slice(0, 60) : (base.agent || 'default'),
    thinkingLevel: THINKING_LEVELS.includes(body.thinkingLevel) ? body.thinkingLevel : (THINKING_LEVELS.includes(base.thinkingLevel) ? base.thinkingLevel : 'medium'),
    skills: Array.isArray(body.skills)
      ? [...new Set(body.skills.filter((s) => typeof s === 'string').map((s) => s.slice(0, 80)))].slice(0, 20)
      : (Array.isArray(base.skills) ? [...base.skills] : []),
    approvalMode: APPROVAL_MODES.includes(body.approvalMode) ? body.approvalMode : (APPROVAL_MODES.includes(base.approvalMode) ? base.approvalMode : 'auto'),
  }
}

export function createAutomation(input) {
  const store = loadStore({ fresh: true })
  const data = readInput(input)
  const now = Date.now()
  const record = {
    id: newId('au'),
    ...data,
    createdAt: now,
    updatedAt: now,
    lastRunAt: 0,
    lastStatus: '',
    lastError: '',
    nextRunAt: 0,
    runs: [],
  }
  record.nextRunAt = record.enabled ? nextRunForSchedule(record.schedule, now) : 0
  store.automations[record.id] = record
  saveStore(store)
  scheduleNext()
  emit('created', { automation: publicAutomation(record) })
  return publicAutomation(record)
}

export function updateAutomation(id, patch) {
  const store = loadStore({ fresh: true })
  const record = store.automations[String(id)]
  if (!record) throw httpError(404, 'Automation not found.')
  const data = readInput(patch, record)
  const scheduleChanged = JSON.stringify(record.schedule) !== JSON.stringify(data.schedule) || record.enabled !== data.enabled
  Object.assign(record, data)
  record.updatedAt = Date.now()
  if (scheduleChanged) record.nextRunAt = record.enabled ? nextRunForSchedule(record.schedule, Date.now()) : 0
  saveStore(store)
  scheduleNext()
  emit('updated', { automation: publicAutomation(record) })
  return publicAutomation(record)
}

export function deleteAutomation(id) {
  const store = loadStore({ fresh: true })
  const key = String(id)
  if (!store.automations[key]) throw httpError(404, 'Automation not found.')
  const live = active.get(key)
  if (live?.entry?.runId) {
    try { runtimeRef?.abortRun(live.entry.runId) } catch {}
  }
  delete store.automations[key]
  saveStore(store)
  scheduleNext()
  emit('deleted', { automationId: key })
  return { ok: true, removed: true }
}

/* ---------------------------------- Runs ---------------------------------- */

function summarizeSession(session) {
  if (!session) return { summary: '', toolCalls: 0 }
  const toolCalls = session.messages.filter((m) => m.role === 'tool').length
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const message = session.messages[i]
    if (message.role !== 'assistant') continue
    const text = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((part) => part?.text || '').join(' ')
        : ''
    const clean = text.replace(/\s+/g, ' ').trim()
    if (clean) return { summary: clean.slice(0, 800), toolCalls }
  }
  return { summary: '', toolCalls }
}

function stamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function awaitRun(runId, timeoutMs) {
  if (!runtimeRef) return { runId, status: 'error', error: 'Automation runtime is not ready.' }
  if (typeof runtimeRef.waitForRun === 'function') return runtimeRef.waitForRun(runId, { timeoutMs })
  // Fallback for a runtime without waitForRun: poll the run record.
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = runtimeRef.getRun(runId)
    if (!run) return { runId, status: 'error', error: 'The run disappeared before it finished.' }
    if (run.finishedAt) {
      const end = [...run.events].reverse().find((ev) => ev.type === 'run_end')
      return { runId, status: run.status, error: end?.error || '', steps: end?.steps || 0 }
    }
    await sleep(400)
  }
  return { runId, status: 'timeout', error: `Run did not finish within ${Math.round(timeoutMs / 60_000)} minutes.` }
}

function finalizeEntry(automationId, entry, patch) {
  Object.assign(entry, patch)
  entry.finishedAt = entry.finishedAt || Date.now()
  entry.durationMs = entry.finishedAt - entry.startedAt
  const store = loadStore({ fresh: true })
  const record = store.automations[automationId]
  if (record) {
    const idx = record.runs.findIndex((r) => r.id === entry.id)
    if (idx >= 0) record.runs[idx] = normalizeRun(entry)
    else record.runs.unshift(normalizeRun(entry))
    record.runs = record.runs.slice(0, MAX_RUNS_PER_AUTOMATION)
    record.lastRunAt = entry.startedAt
    record.lastStatus = entry.status
    record.lastError = entry.error || ''
    record.updatedAt = Date.now()
    saveStore(store)
    emit('finished', { automationId, automation: publicAutomation(record), run: publicRun(entry) })
  } else {
    emit('finished', { automationId, run: publicRun(entry) })
  }
  return entry
}

export function runAutomation(id, { trigger = 'manual', wait = false } = {}) {
  const key = String(id)
  const store = loadStore({ fresh: true })
  const record = store.automations[key]
  if (!record) throw httpError(404, 'Automation not found.')
  if (active.has(key)) throw httpError(409, 'That automation is already running.')
  if (!runtimeRef) throw httpError(503, 'The agent runtime is not ready yet. Try again once the server has finished starting.')
  const config = getConfigRef() || {}
  const workspace = record.workspace || config.workspace || ''
  const entry = {
    id: newId('ar'),
    trigger: trigger === 'schedule' ? 'schedule' : 'manual',
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    durationMs: 0,
    sessionId: '',
    runId: '',
    error: '',
    summary: '',
    toolCalls: 0,
  }

  // The thread is created first so a preflight failure still leaves a record
  // the user can inspect rather than a silent no-op.
  const session = createSession({ workspace, title: `${record.name} · ${stamp()}` })
  session.automationId = key
  session.automationName = record.name
  saveSession(session)
  entry.sessionId = session.id

  let startedRun
  try {
    startedRun = runtimeRef.startRun(session.id, record.prompt, {
      workspace,
      model: record.model || undefined,
      agentMode: record.agentMode,
      agent: record.agent,
      thinkingLevel: record.thinkingLevel,
      skills: record.skills,
      approvalMode: record.approvalMode,
      narration: false,
    })
  } catch (err) {
    entry.status = 'error'
    entry.error = err?.message || String(err)
    finalizeEntry(key, entry, {})
    throw err
  }
  entry.runId = startedRun.runId

  const store2 = loadStore({ fresh: true })
  const record2 = store2.automations[key]
  if (record2) {
    record2.runs.unshift(normalizeRun(entry))
    record2.runs = record2.runs.slice(0, MAX_RUNS_PER_AUTOMATION)
    record2.lastRunAt = entry.startedAt
    record2.lastStatus = 'running'
    record2.lastError = ''
    record2.updatedAt = Date.now()
    saveStore(store2)
  }
  emit('started', { automationId: key, automation: record2 ? publicAutomation(record2) : null, run: publicRun(entry) })

  const promise = (async () => {
    const result = await awaitRun(startedRun.runId, RUN_TIMEOUT_MS)
    if (result.status === 'timeout') {
      try { runtimeRef?.abortRun(startedRun.runId) } catch {}
    }
    const finishedSession = getSession(entry.sessionId)
    const { summary, toolCalls } = summarizeSession(finishedSession)
    let status = 'completed'
    if (result.status === 'aborted') status = 'aborted'
    else if (result.status === 'timeout') status = 'timeout'
    else if (result.status !== 'done') status = 'error'
    return finalizeEntry(key, entry, {
      status,
      error: result.error || '',
      summary,
      toolCalls,
      finishedAt: Date.now(),
    })
  })()
  active.set(key, { entry, promise })
  promise.finally(() => { active.delete(key) }).catch(() => {})

  if (wait) return { automation: getAutomation(key), run: publicRun(entry), done: promise }
  return { automation: getAutomation(key), run: publicRun(entry) }
}

/** Run now and resolve with the finished history entry (agent tool path). */
export async function runAutomationAndWait(id, { trigger = 'manual' } = {}) {
  const started = runAutomation(id, { trigger, wait: true })
  const entry = await started.done
  return { automation: automationToolResult(String(id)), run: publicRun(entry) }
}

export function abortAutomation(id) {
  const key = String(id)
  const live = active.get(key)
  if (!live?.entry?.runId) return { ok: false, aborted: false }
  const aborted = Boolean(runtimeRef?.abortRun(live.entry.runId))
  return { ok: true, aborted, runId: live.entry.runId }
}

/* -------------------------------- Scheduler ------------------------------- */

export function schedulerStatus() {
  const store = loadStore()
  const records = Object.values(store.automations)
  return {
    running: started,
    activeRuns: active.size,
    lastTickAt,
    lastFiredAt,
    scheduled: records.filter((r) => r.enabled && r.schedule.type !== 'manual').length,
    nextRunAt: records.filter((r) => r.enabled && r.nextRunAt).reduce((min, r) => (min && min < r.nextRunAt ? min : r.nextRunAt), 0),
  }
}

function scheduleNext() {
  if (timer) { clearTimeout(timer); timer = null }
  if (!started) return
  const store = loadStore()
  const now = Date.now()
  let next = 0
  for (const record of Object.values(store.automations)) {
    if (!record.enabled || record.schedule.type === 'manual') continue
    if (!record.nextRunAt) continue
    if (!next || record.nextRunAt < next) next = record.nextRunAt
  }
  const wait = next ? Math.max(250, Math.min(next - now, TICK_CEILING_MS)) : TICK_CEILING_MS
  timer = setTimeout(() => {
    timer = null
    tick().catch((err) => { console.error('[mugen] automation scheduler:', err?.message || err) })
  }, wait)
  timer.unref?.()
}

async function tick() {
  if (!started) return
  lastTickAt = Date.now()
  const now = Date.now()
  const store = loadStore({ fresh: true })
  const due = []
  for (const record of Object.values(store.automations)) {
    if (!record.enabled || record.schedule.type === 'manual') continue
    if (record.nextRunAt && record.nextRunAt <= now) due.push(record.id)
  }
  for (const id of due) {
    if (active.has(id)) {
      // A slow run should not stack a second copy behind it.
      const skipStore = loadStore({ fresh: true })
      const skip = skipStore.automations[id]
      if (skip) {
        skip.nextRunAt = nextRunForSchedule(skip.schedule, Date.now())
        skip.updatedAt = Date.now()
        saveStore(skipStore)
      }
      continue
    }
    if (active.size >= MAX_CONCURRENT_RUNS) {
      const waitStore = loadStore({ fresh: true })
      const waiting = waitStore.automations[id]
      if (waiting) {
        waiting.nextRunAt = Date.now() + 60_000
        saveStore(waitStore)
      }
      continue
    }
    const fireStore = loadStore({ fresh: true })
    const record = fireStore.automations[id]
    if (!record) continue
    record.nextRunAt = nextRunForSchedule(record.schedule, Date.now())
    record.updatedAt = Date.now()
    saveStore(fireStore)
    lastFiredAt = Date.now()
    try {
      runAutomation(id, { trigger: 'schedule' })
    } catch (err) {
      console.error(`[mugen] automation ${id} could not start: ${err?.message || err}`)
    }
  }
  if (due.length) emit('scheduler', { scheduler: schedulerStatus() })
  scheduleNext()
}

export function startAutomationScheduler() {
  if (started) return schedulerStatus()
  started = true
  // A slot that passed while the process was down is caught up once, shortly
  // after boot, instead of firing immediately during startup.
  const store = loadStore({ fresh: true })
  const now = Date.now()
  let changed = false
  for (const record of Object.values(store.automations)) {
    if (!record.enabled || record.schedule.type === 'manual') {
      if (record.nextRunAt) { record.nextRunAt = 0; changed = true }
      continue
    }
    if (!record.nextRunAt || record.nextRunAt <= now) {
      record.nextRunAt = Math.max(now + 1500, nextRunForSchedule(record.schedule, now) || 0)
      changed = true
    }
  }
  if (changed) saveStore(store)
  scheduleNext()
  return schedulerStatus()
}

export function stopAutomationScheduler() {
  started = false
  if (timer) { clearTimeout(timer); timer = null }
  return schedulerStatus()
}

/* ---------------------------------- Tools --------------------------------- */

export function automationToolResult(id) {
  const automation = getAutomation(id)
  return {
    id: automation.id,
    name: automation.name,
    enabled: automation.enabled,
    schedule: automation.scheduleLabel,
    nextRunAt: automation.nextRunAt,
    running: automation.running,
    lastStatus: automation.lastStatus,
    lastError: automation.lastError,
    lastRun: automation.lastRun,
  }
}

export { RUN_TIMEOUT_MS, MAX_RUNS_PER_AUTOMATION }

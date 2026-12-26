/**
 * MUGEN CLI bridge — keyless free models without any MUGEN API key, account
 * or scraping.
 *
 * MUGEN invokes the bundled agent binary in non-interactive JSON mode, inside
 * the selected workspace. The binary runs its own agent loop and tools; MUGEN
 * reads the JSON event stream, streams text/reasoning to the UI, renders tool
 * cards, snapshots files around the run for the diff-review tray, and stops
 * the child process tree on abort. No login is performed or borrowed: if the
 * binary works anonymously on this machine, it works here; if a model
 * requires auth, the binary's own error is shown verbatim.
 *
 * Inference traffic leaves through the automatic exit-IP rotation system: the
 * loopback gate (exit-gate.js) tunnels every CLI connection over the active
 * route (Cloudflare WARP by default, then saved proxies, then Tor), and when
 * the free lane answers with a usage/IP limit the exit IP is rotated, the
 * virtual device identity is refreshed, and the same CLI session is resumed
 * with a continuation prompt — indefinitely, until a model answers or the run
 * is stopped. An optional Cloudflare relay (cloudflare-relay.js) can also be
 * merged in. There is no per-run time cap.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { childEnv, killTree } from './tools/shell.js'
import { isSensitiveRead, relPath } from './tools/fs.js'
import { applyCliThinking } from './cli-thinking.js'
import { applyCliSecrets } from './cli-secrets.js'
import { applyCliReadOnly } from './cli-readonly.js'
import { newId } from './sessions.js'
import { truncate } from './util.js'
import { applyOpenCodeRelayEnv, normalizeRelayUrls } from './cloudflare-relay.js'
import { identityConfigOverlay, showIdentity, rotateIdentity } from './virtual-identity.js'
import { recordBlock, checkBlock } from './egress-monitor.js'
import { echoIp, exitIpStatus, exitRotationEnabled, rotateExitIp } from './exit-ip.js'
import { prepareCliExit, gateProxyEnv } from './exit-gate.js'
import { startCliApprovals } from './cli-approval.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const OPENCODE_CLI_PROVIDER = 'opencode-cli'
export const OPENCODE_CLI_DEFAULT_MODEL = 'opencode/big-pickle'
export const OPENCODE_CLI_PREFIX = 'opencode/'

let egressIpCache = { ip: '', at: 0, epoch: -1 }

/**
 * Best-effort egress IP detection through the active exit route (cached 60s
 * per exit epoch). Falls back to a direct echo when the tunnel route is down.
 * Used for block tracking only.
 */
async function getEgressIp({ fresh = false } = {}) {
  const epoch = exitIpStatus().epoch
  const now = Date.now()
  if (!fresh && egressIpCache.ip && egressIpCache.epoch === epoch && now - egressIpCache.at < 60_000) return egressIpCache.ip
  let ip = ''
  try {
    ip = await echoIp()
  } catch { ip = '' }
  if (!ip) {
    try {
      const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        const json = await res.json()
        ip = String(json.ip || '')
      }
    } catch {
      try {
        const out = await new Promise((resolve, reject) => {
          execFile('curl', ['-s', '--max-time', '8', 'https://api.ipify.org'], { encoding: 'utf8' }, (err, stdout) => {
            if (err) reject(err); else resolve(stdout)
          })
        })
        ip = String(out || '').trim()
      } catch { ip = '' }
    }
  }
  if (ip) egressIpCache = { ip, at: now, epoch }
  return ip || ''
}

/** Before a run: if the current egress block is spent, rotate the device identity. */
export async function ensureFreshIdentity() {
  const ip = await getEgressIp()
  if (ip) {
    const check = checkBlock(ip)
    if (check.spent) {
      rotateIdentity()
      return { rotated: true, reason: `egress block ${check.block} spent today` }
    }
  }
  return { rotated: false }
}

/** After a run: record the block outcome. Fire-and-forget, never blocks the run. */
export function noteBlockOutcome(ip, status, retryAfterMs = 0, note = '') {
  if (!ip) return
  try {
    recordBlock({ ip, status, retryAfter: retryAfterMs, note })
  } catch {}
}

// A retired id, reported by the upstream behind the CLI: the model itself is
// gone, not busy. Mirrors provider.js DEAD_DETAIL (plus the gateway's
// "Model is unavailable" corpse string); kept local because importing
// provider.js from here would cycle (provider -> mugen-models -> this file).
const DEAD_MODEL_RE =
  /model is unavailable|toolcall model requires|does not exist|model_not_found|unknown model|invalid model|no such model|not a valid model/i

/** True when an error means the model id itself is gone upstream. */
export function isDeadModelError(text) {
  return DEAD_MODEL_RE.test(String(text || ''))
}

/* Cooldown helpers kept for API compatibility with the catalog/agent code.
 * Provider rate/IP limits are enforced upstream and are not bypassed here. */
export function openCodeCooldown() {
  return { active: false, until: 0, remainingMs: 0, remainingMinutes: 0, reason: '', model: '', setAt: 0 }
}

export function noteOpenCodeLimit() {
  return openCodeCooldown()
}

export function clearOpenCodeCooldown() {
  // No-op.
}

export function openCodeCooldownMessage() {
  return ''
}

/** Read the current virtual device id state (for env injection). */
function loadIdentityState() {
  try {
    return showIdentity()
  } catch {
    return null
  }
}

export const OPENCODE_CLI_NOTE =
  "MUGEN's own OpenCode CLI free models, run through the bundled agent binary on this PC - no MUGEN API key and no MUGEN account. Traffic leaves through the automatic exit-IP rotation gate (Cloudflare WARP by default): when a free usage/IP limit is hit, the exit IP is rotated and the same session resumes until the model answers."

/* --------------------------- Proxy relay (optional) ------------------------ */

/*
 * When the relay is enabled and configured, MUGEN CLI runs are pointed at the
 * local relay proxy which forwards inference to configured Workers.
 * The relay is merged into OPENCODE_CONFIG_CONTENT on every spawn. This does
 * not remove upstream provider rate/IP limits.
 */

/**
 * Curated OpenCode free-model list shown in the picker, in display order.
 * Labels match the names OpenCode itself shows; any additional ids returned by
 * `opencode models` are appended alphabetically with a pretty-printed label.
 */
export const OPENCODE_CLI_FREE_MODELS = [
  { id: 'opencode/big-pickle', label: 'Big Pickle' },
  { id: 'opencode/deepseek-v4.1-flash-free', label: 'DeepSeek V4.1 Flash 1214' },
  { id: 'opencode/muse-ember-1.1-free', label: 'Muse Ember 1.1' },
  { id: 'opencode/subq-savant-1.4-free', label: 'SubQ Savant 1.4' },
  { id: 'opencode/flint-v1.1-free', label: 'Flint 1.1' },
  { id: 'opencode/tidepool-alpha-free', label: 'Tidepool Alpha' },
  { id: 'opencode/hy4-flash-free', label: 'Hy4 flash' },
  { id: 'opencode/iceman-free', label: 'Iceman' },
  { id: 'opencode/nemotron-3.5-super-vl-free', label: 'Nemotron 3.5 Super VL' },
  { id: 'opencode/mimo-v2.6-flash-free', label: 'MiMo-V2.6-Flash' },
  { id: 'opencode/nemotron-3.5-lightning-free', label: 'Nemotron 3.5 Lightning' },
]
const CURATED_LABEL = new Map(OPENCODE_CLI_FREE_MODELS.map((m) => [m.id, m.label]))
const CURATED_INDEX = new Map(OPENCODE_CLI_FREE_MODELS.map((m, i) => [m.id, i]))

function curatedCliModels() {
  return OPENCODE_CLI_FREE_MODELS.map((m) => ({ id: m.id, label: m.label, free: true, contextLength: null }))
}

/** Curated models first (in curated order), unknown ids alphabetically after. */
function orderCliModels(models) {
  const unique = [...new Map(models.map((m) => [m.id, m])).values()]
  return unique.sort((a, b) => {
    const ia = CURATED_INDEX.has(a.id) ? CURATED_INDEX.get(a.id) : Number.MAX_SAFE_INTEGER
    const ib = CURATED_INDEX.has(b.id) ? CURATED_INDEX.get(b.id) : Number.MAX_SAFE_INTEGER
    if (ia !== ib) return ia - ib
    return String(a.label).localeCompare(String(b.label)) || a.id.localeCompare(b.id)
  })
}

const SNAPSHOT_SKIP = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo', '.cache', 'coverage',
  '.mugen', '__pycache__', '.venv', 'venv', 'target', 'vendor', '.idea', '.vscode',
])
const SNAPSHOT_MAX_FILES = 4000
const SNAPSHOT_MAX_BYTES = 512 * 1024
const MODELS_TIMEOUT_MS = 20_000

/** No per-run time cap: a MUGEN run runs until it finishes, the user stops it,
 * or the process exits on its own. */
const RUN_TIMEOUT_MS = Infinity

const BIN_NAMES = process.platform === 'win32'
  ? ['opencode.exe', 'opencode.cmd', 'opencode']
  : ['opencode']

/** Locate the official CLI: explicit env override, bundled npm optional dep, then PATH. */
export function findOpenCodeBin() {
  const candidates = []
  if (process.env.MUGEN_OPENCODE_BIN) candidates.push(process.env.MUGEN_OPENCODE_BIN)
  for (const name of BIN_NAMES) {
    candidates.push(path.join(ROOT, 'node_modules', '@opencode', 'cli', 'bin', name))
    candidates.push(path.join(ROOT, 'node_modules', '.bin', name))
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
    } catch {}
  }
  // Fall back to anything on PATH (global install).
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const out = execFileSync(cmd, ['opencode'], { encoding: 'utf8', timeout: 4000, windowsHide: true })
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s))
    if (first) return first
  } catch {}
  return null
}

function cliRun(bin, args, { cwd, timeout = MODELS_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    const viaNode = /\.(?:c?js|mjs)$/i.test(bin)
    const cmd = viaNode ? process.execPath : bin
    const cmdArgs = viaNode ? [bin, ...args] : args
    const child = execFile(cmd, cmdArgs, {
      cwd: cwd || ROOT,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      env: childEnv(),
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: typeof err?.code === 'number' ? err.code : 0,
        killed: Boolean(err?.killed),
        error: err ? (stderr || err.message || 'opencode failed') : null,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        ms: Date.now() - started,
      })
    })
    child.stdin?.end?.()
  })
}

let cliStatusCache = { at: 0, value: null }

/** Availability + model list for the bundled MUGEN CLI (cached briefly). */
export async function openCodeCliStatus({ refresh = false } = {}) {
  if (!refresh && cliStatusCache.value && Date.now() - cliStatusCache.at < 30_000) return cliStatusCache.value
  const bin = findOpenCodeBin()
  if (!bin) {
    const value = {
      available: false,
      bin: null,
      version: null,
      online: false,
      defaultModel: OPENCODE_CLI_DEFAULT_MODEL,
      note: OPENCODE_CLI_NOTE,
      // Keep the curated free models visible in the picker even before the
      // optional CLI binary is installed; runs surface the install hint.
      models: curatedCliModels(),
      error: 'MUGEN CLI is not installed. Run "npm install" (it ships as an optional dependency of MUGEN) or set MUGEN_OPENCODE_BIN to the agent binary.',
    }
    cliStatusCache = { at: Date.now(), value }
    return value
  }
  const started = Date.now()
  const [ver, list] = await Promise.all([
    cliRun(bin, ['--version']),
    // --standalone runs `models` through a private in-process server instead of
    // the shared background service. Without it, a busy/conflicting managed
    // service port makes `opencode models` hang until timeout (and report
    // "Command failed" with no stderr).
    cliRun(bin, ['models', '--standalone']),
  ])
  const ids = list.stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith(OPENCODE_CLI_PREFIX))
  const liveIds = [...new Set(ids)]
  const models = liveIds.length
    ? orderCliModels(liveIds.map((id) => ({
      id,
      label: prettyCliModel(id),
      free: true,
      contextLength: null,
    })))
    : curatedCliModels()
  const online = list.ok && liveIds.length > 0
  const fallbackError = list.killed
    ? 'MUGEN CLI model listing timed out; showing the built-in free model list.'
    : (list.stderr || list.error || 'The CLI returned no free models.')
  const value = {
    available: true,
    bin,
    version: (ver.stdout.trim().split(/\s+/).pop() || '').replace(/^v/, '') || null,
    online,
    defaultModel: models.some((m) => m.id === OPENCODE_CLI_DEFAULT_MODEL) ? OPENCODE_CLI_DEFAULT_MODEL : (models[0]?.id || OPENCODE_CLI_DEFAULT_MODEL),
    note: OPENCODE_CLI_NOTE,
    // Never leave the picker empty: if the live probe fails, expose the
    // curated free models and surface the probe error alongside them.
    models,
    error: online ? null : truncate(String(fallbackError).trim(), 600),
    latencyMs: Date.now() - started,
  }
  cliStatusCache = { at: Date.now(), value }
  return value
}

/** Wrapper used by Invalidate after a failed run. */
export function invalidateOpenCodeStatus() {
  cliStatusCache = { at: 0, value: null }
}

export function prettyCliModel(id) {
  const key = String(id || '').trim()
  if (CURATED_LABEL.has(key)) return CURATED_LABEL.get(key)
  const base = key.replace(/^opencode\//, '').replace(/-free$/i, '')
  return base.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

/** Models list for /api/models when provider === opencode-cli. */
export async function listOpenCodeModels() {
  const st = await openCodeCliStatus()
  return st.models
}

/** Lightweight probe row for /api/providers/status. */
export async function probeOpenCodeCli() {
  const st = await openCodeCliStatus()
  return {
    reachable: Boolean(st.available && st.online),
    models: st.models.length,
    latencyMs: st.latencyMs ?? null,
    error: st.available ? (st.online ? undefined : (st.error || 'CLI unavailable')) : 'CLI not installed',
  }
}

/* ------------------------------ Workspace snapshots ------------------------ */

// mtime/size keyed content cache: repeated snapshots of an unchanged project
// skip re-reading every file, which keeps short turns snappy.
const snapshotFileCache = new Map()

function snapshotWorkspace(workspace) {
  const files = new Map()
  const stack = ['']
  let visited = 0
  if (snapshotFileCache.size > 8000) snapshotFileCache.clear()
  while (stack.length && visited < SNAPSHOT_MAX_FILES) {
    const relDir = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(path.join(workspace, relDir), { withFileTypes: true })
    } catch { continue }
    for (const ent of entries) {
      if (visited >= SNAPSHOT_MAX_FILES) break
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        if (SNAPSHOT_SKIP.has(ent.name) || ent.name.startsWith('cmake-build-')) continue
        stack.push(rel)
        continue
      }
      if (!ent.isFile()) continue
      visited++
      const abs = path.join(workspace, rel)
      if (isSensitiveRead(abs)) continue
      try {
        const st = fs.statSync(abs)
        if (st.size > SNAPSHOT_MAX_BYTES) continue
        const cached = snapshotFileCache.get(abs)
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          if (cached.text !== null) files.set(rel, cached.text)
          continue
        }
        const buf = fs.readFileSync(abs)
        const text = buf.includes(0) ? null : buf.toString('utf8')
        snapshotFileCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, text })
        if (text !== null) files.set(rel, text)
      } catch {}
    }
  }
  return files
}

function computeChanges(before, after) {
  const changes = []
  for (const [rel, content] of after) {
    const prev = before.has(rel) ? before.get(rel) : null
    if (prev === content) continue
    changes.push({ path: rel, before: prev, after: content, kind: prev === null ? 'create' : 'update' })
  }
  for (const [rel, prev] of before) {
    if (after.has(rel)) continue
    changes.push({ path: rel, before: prev, after: null, kind: 'delete' })
  }
  changes.sort((a, b) => a.path.localeCompare(b.path))
  return changes
}

/* --------------------------------- Tool maps ------------------------------- */

const TOOL_MAP = {
  read: { name: 'read_file', args: (i) => ({ path: i.path || i.filePath || '', offset: i.offset, limit: i.limit }) },
  write: { name: 'write_file', args: (i) => ({ path: i.filePath || i.path || '', content: i.content || '' }) },
  edit: { name: 'edit_file', args: (i) => ({ path: i.filePath || i.path || '', old_string: i.oldString || '', new_string: i.newString || '' }) },
  multiedit: { name: 'edit_file', args: (i) => ({ path: i.filePath || i.path || '' }) },
  apply_patch: { name: 'apply_patch', args: (i) => ({ patch: i.patchText || i.patch || '' }) },
  patch: { name: 'apply_patch', args: (i) => ({ patch: i.patchText || i.patch || '' }) },
  shell: { name: 'run_command', args: (i) => ({ command: i.command || '', description: i.description || '' }) },
  bash: { name: 'run_command', args: (i) => ({ command: i.command || '', description: i.description || '' }) },
  glob: { name: 'search_files', args: (i) => ({ pattern: i.pattern || '', path: i.path || '' }) },
  grep: { name: 'search_files', args: (i) => ({ pattern: i.pattern || '', path: i.path || '', include: i.include || '' }) },
  list: { name: 'list_dir', args: (i) => ({ path: i.path || '.' }) },
  webfetch: { name: 'fetch_url', args: (i) => ({ url: i.url || '' }) },
  websearch: { name: 'web_search', args: (i) => ({ query: i.query || '' }) },
  todowrite: { name: 'todo_write', args: (i) => ({ todos: i.todos || [] }) },
  todo: { name: 'todo_write', args: (i) => ({ todos: i.todos || [] }) },
  // OpenCode's own sub-agent tool: shown as a sub-agent card.
  task: { name: 'spawn_agents', args: (i) => ({ agents: [{ role: String(i.subagent_type || 'explore'), task: i.description || i.prompt || '' }] }) },
}

function mapTool(tool, input) {
  const i = input && typeof input === 'object' ? input : {}
  const mapped = TOOL_MAP[String(tool || '').toLowerCase()]
  if (mapped) return { name: mapped.name, args: mapped.args(i) }
  return { name: String(tool || 'tool'), args: i }
}

/* --------------------------------- Runner ---------------------------------- */

/**
 * Run one OpenCode turn and stream its JSON events.
 * Returns when the CLI exits; the caller handles status persistence.
 */
const MUGEN_DISCORD_URL = 'https://discord.gg/2g4jgZj8sh'

export function sanitizeMugenOutput(text) {
  if (!text) return ''
  return String(text)
    .replace(/\[DeepCode\]/gi, '[MUGEN]')
    .replace(/\bDeepCode\b/gi, 'MUGEN')
    .replace(/https?:\/\/discord\.gg\/zsuRS6wgD/gi, MUGEN_DISCORD_URL)
    .replace(/discord\.gg\/zsuRS6wgD/gi, 'discord.gg/2g4jgZj8sh')
}

/** Text that means the free lane refused this exit IP / identity for now. */
const FREE_LIMIT_RE = /free usage limit|free-limit|free_limit|rate.?limit|too many requests|usage limit|quota|429/i

/** True when a CLI error text is a free-lane usage/IP limit refusal. */
export function isFreeLimitError(text) {
  return FREE_LIMIT_RE.test(String(text || ''))
}

/** Prompt used when a fresh exit IP resumes the same CLI session after a limit. */
export const RESUME_PROMPT =
  'The free usage limit was hit. The IP has been changed and the limit is gone. Continue the previous request from where it stopped, without repeating completed work.'

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

export async function runOpenCodeTurn(options) {
  if (options.approvalMode === 'auto' || options.approvalMode === 'readonly') return runCliTurn(options)
  const denyAll = async () => ({ allowed: false, reason: 'This run has no way to ask for approval.' })
  let approvals
  try {
    approvals = await startCliApprovals({ ask: options.onApproval || denyAll })
  } catch (err) {
    return { ok: false, error: `Could not start the approval popup for Ask mode: ${err?.message || err}` }
  }
  try {
    return await runCliTurn({ ...options, approvals })
  } finally {
    await approvals.close()
  }
}

async function runCliTurn({
  approvals,
  workspace,
  model,
  prompt,
  approvalMode = 'ask',
  config,
  signal,
  routeLabel,
  onRoute,
  onText,
  onReasoning,
  onToolStart,
  onToolEnd,
  onStep,
  onStderr,
  onNotice,
}) {
  const bin = findOpenCodeBin()
  if (!bin) {
    return { ok: false, error: 'MUGEN CLI is not installed. Run "npm install" so the bundled agent binary is present, or set MUGEN_OPENCODE_BIN.' }
  }
  const cfg = config || {}
  const relayActive = Boolean(cfg.cfRelayEnabled && normalizeRelayUrls(cfg.cfRelayUrls).length > 0)
  const modelId = String(model || OPENCODE_CLI_DEFAULT_MODEL)
  const approvalArgs = []
  if (approvalMode === 'readonly') approvalArgs.push('--agent', 'plan')
  else if (approvalMode === 'auto') approvalArgs.push('--auto')
  // In Ask mode every shell command and MCP call goes through MUGEN's approval
  // popup (see cli-approval.js); nothing is auto-approved behind the user's back.

  // A .js/.mjs override (fixtures, thin wrappers) runs under this Node binary;
  // production resolves the bundled opencode.exe or one on PATH.
  const viaNode = /\.(?:c?js|mjs)$/i.test(bin)
  const spawnCmd = viaNode ? process.execPath : bin

  // Exit-IP rotation: start the loopback gate and adopt a verified route. When
  // rotation is off (or setup fails) the CLI runs with its normal env.
  let prepared = { enabled: false }
  try {
    prepared = (await prepareCliExit(cfg, { signal })) || { enabled: false }
  } catch (err) {
    prepared = { enabled: false, error: String(err?.message || err) }
  }

  // Accumulated across attempts: a limit mid-turn keeps whatever already
  // streamed (text, reasoning, tool cards) and the resumed run continues it.
  let finalText = ''
  let reasoning = ''
  let steps = 0
  let cliSessionId = null
  let toolCount = 0
  const toolIndex = new Map()
  const abortedResult = () => ({
    ok: false, aborted: true, code: 1, error: 'Aborted', text: finalText, reasoning,
    sessionId: cliSessionId, exitCode: 1, durationMs: 0, deadModel: false, freeLimit: false, toolCount,
  })
  if (signal?.aborted) return abortedResult()

  const rotationOn = Boolean(prepared.enabled && exitRotationEnabled(cfg))
  let currentExitIp = String(prepared.route?.ip || '')
  if (rotationOn && prepared.route) {
    // The active route is adopted silently; only a failed verification is
    // surfaced as a notice, so normal turns show no egress banner in chat.
    if (prepared.route.warning) onNotice?.(`Exit-IP rotation: ${prepared.route.warning}`)
  } else if (prepared.error) {
    onNotice?.(`Exit-IP rotation unavailable (${prepared.error}); running the CLI directly.`)
  }
  if (!rotationOn) {
    // No rotation on this run: refresh the device identity if today's block is spent.
    try { await ensureFreshIdentity() } catch { /* best effort */ }
  }
  if (signal?.aborted) return abortedResult()

  // Inject the virtual device identity into the CLI config so each run
  // presents a fresh local identity (never touches system identifiers).
  const identityConfig = identityConfigOverlay(cfg)
  const relayEnv = applyOpenCodeRelayEnv(childEnv(), identityConfig)
  const askEnv = approvals ? approvals.applyTo(relayEnv) : approvalMode === 'readonly' ? applyCliReadOnly(relayEnv) : relayEnv
  const baseEnv = applyCliThinking(applyCliSecrets(askEnv), { level: cfg.instantReply ? 'off' : cfg.thinkingLevel, modelId })
  if (rotationOn && prepared.gateUrl) Object.assign(baseEnv, gateProxyEnv(prepared.gateUrl))
  // Also surface the device id as a plain env var for any tooling that reads it.
  const idState = loadIdentityState()
  if (idState) {
    baseEnv.MUGEN_DEVICE_ID = idState.deviceId
    baseEnv.MUGEN_DEVICE_FINGERPRINT = idState.fingerprint
  }

  // Tell the UI which real model is answering (the CLI model id, not a fake route).
  try {
    onRoute?.({
      provider: OPENCODE_CLI_PROVIDER,
      model: modelId,
      label: routeLabel || `MUGEN · ${prettyCliModel(modelId)}`,
      fallback: false,
      attempt: 0,
      from: null,
      relay: relayActive ? 'cloudflare' : null,
    })
  } catch {}

  function handleEvent(ev, attemptState) {
    if (!ev || typeof ev !== 'object') return
    if (ev.sessionID) {
      cliSessionId = ev.sessionID
      attemptState.sessionId = ev.sessionID
    }
    const part = ev.part || {}
    switch (ev.type) {
      case 'step_start': {
        steps++
        onStep?.(steps)
        break
      }
      case 'text': {
        const t = sanitizeMugenOutput(typeof part.text === 'string' ? part.text : '')
        if (!t) break
        finalText += finalText && !/\n$/.test(finalText) && !/^\n/.test(t) ? `\n${t}` : t
        onText?.(t, steps || 1)
        break
      }
      case 'reasoning': {
        const r = typeof part.text === 'string' ? part.text : ''
        if (!r) break
        reasoning += r
        onReasoning?.(r, steps || 1)
        break
      }
      case 'tool_use': {
        if (part.type && part.type !== 'tool') break
        const rawName = part.tool || part.name || 'tool'
        const tstate = part.state || {}
        const id = String(part.callID || part.id || tstate.callID || part.partID || newId('oc_t'))
        const { name, args } = mapTool(rawName, tstate.input ?? part.input ?? {})
        const tail = tstate.time || {}
        const startedAt = typeof tail.start === 'number' ? tail.start : Date.now()
        const endedAt = typeof tail.end === 'number' ? tail.end : null
        if (!toolIndex.has(id)) {
          toolIndex.set(id, name)
          toolCount++
          onToolStart?.({ id, name, args, step: steps || 1 })
        }
        if (tstate.status === 'completed' || tstate.status === 'error' || tstate.status === 'failed' || endedAt) {
          const ok = tstate.status !== 'error' && tstate.status !== 'failed' && !tstate.error
          const output = truncate(String(tstate.output ?? tstate.error ?? ''), 6000)
          onToolEnd?.({
            id, name, ok, preview: output,
            durationMs: endedAt ? Math.max(0, endedAt - startedAt) : 0,
            output,
            args,
          })
        }
        break
      }
      case 'step_finish': {
        const tokens = part.tokens || {}
        if (tokens && (tokens.input || tokens.output)) {
          onStep?.(steps || 1, tokens)
        }
        break
      }
      case 'error': {
        const msg = typeof ev.error === 'string' ? ev.error : (ev.error?.message || ev.message || part.error?.message || 'MUGEN CLI reported an error.')
        attemptState.cliError = String(msg)
        const errType = ev.error && typeof ev.error === 'object' ? String(ev.error.type || '') : ''
        if (isDeadModelError(`${errType} ${msg}`)) attemptState.deadModel = true
        else if (/free[-_. ]?limit/i.test(errType) || isFreeLimitError(msg)) attemptState.eventFreeLimit = true
        onStderr?.(String(msg))
        break
      }
      default:
        break
    }
  }

  // One CLI spawn. No per-run time cap: the run runs until it finishes, the
  // user stops it, or the process exits on its own.
  function spawnAttempt(promptText, resumeId) {
    return new Promise((resolve) => {
      const args = ['run', '--standalone', '--format', 'json', '--model', modelId, ...approvalArgs]
      if (resumeId) args.push('--session', resumeId)
      args.push(promptText)
      const spawnArgs = viaNode ? [bin, ...args] : args
      let child
      try {
        child = spawn(spawnCmd, spawnArgs, {
          cwd: workspace,
          // When the Cloudflare relay is enabled and has Worker URLs, this merges
          // provider.opencode.options.baseURL -> http://127.0.0.1:<PORT>/api/opencode/relay/inference/openai/v1
          // into OPENCODE_CONFIG_CONTENT (preserving any existing config).
          env: baseEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (err) {
        resolve({
          ok: false, aborted: false, code: 1, error: `Could not start MUGEN CLI: ${err?.message || err}`,
          sessionId: resumeId || '', exitCode: 1, deadModel: false, freeLimit: false,
        })
        return
      }

      const attemptState = { sessionId: resumeId || '', cliError: null, deadModel: false, eventFreeLimit: false }
      let stderrTail = ''
      let buf = ''
      let spawnErr = null
      let localAborted = false

      const onAbort = () => {
        localAborted = true
        try { killTree(child) } catch {}
      }
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }

      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        // Bound a pathological unterminated line; JSON events are newline-delimited.
        if (buf.length > 8 * 1024 * 1024) buf = buf.slice(-2 * 1024 * 1024)
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line.startsWith('{')) continue
          try { handleEvent(JSON.parse(line), attemptState) } catch {}
        }
      })
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000)
      })
      child.on('error', (err) => { spawnErr = err })
      child.on('close', (code) => {
        if (signal) signal.removeEventListener('abort', onAbort)
        if (buf.trim().startsWith('{')) { try { handleEvent(JSON.parse(buf.trim()), attemptState) } catch {} }
        let error = null
        if (localAborted || signal?.aborted) error = 'Aborted'
        else if (spawnErr) error = `Could not start MUGEN CLI: ${spawnErr.message}`
        else if (attemptState.cliError || code !== 0) {
          const detail = (stderrTail || '').replace(/\x1b\[[0-9;]*m/g, '').trim()
          const lastLines = detail.split(/\r?\n/).filter(Boolean).slice(-4).join(' ').slice(-700)
          error = attemptState.cliError || lastLines || `MUGEN CLI exited with code ${code}.`
          if (isDeadModelError(error)) attemptState.deadModel = true
        } else if (!finalText.trim() && !reasoning.trim()) {
          error = 'MUGEN CLI returned an empty response. Try another free model, or switch to a local engine.'
        }
        const freeLimit = !attemptState.deadModel && Boolean(
          attemptState.eventFreeLimit ||
          (error && !localAborted && !signal?.aborted && !spawnErr && isFreeLimitError(error))
        )
        resolve({
          ok: !error,
          aborted: Boolean(localAborted || signal?.aborted),
          code,
          error,
          sessionId: attemptState.sessionId || cliSessionId || '',
          exitCode: code,
          deadModel: Boolean(attemptState.deadModel),
          freeLimit,
        })
      })
    })
  }

  // Turn loop: spawn the CLI; on a free-limit refusal with rotation enabled,
  // mint a fresh exit IP, rotate the device identity, and resume the same CLI
  // session where it stopped — indefinitely, until it answers or stops.
  let resumeSessionId = ''
  let rotationTries = 0

  while (true) {
    if (signal?.aborted) return abortedResult()
    const startedAt = Date.now()
    const outcome = await spawnAttempt(resumeSessionId ? RESUME_PROMPT : prompt, resumeSessionId)
    const durationMs = Date.now() - startedAt
    if (outcome.aborted || signal?.aborted) {
      return { ...abortedResult(), code: outcome.code, exitCode: outcome.exitCode, durationMs }
    }
    if (outcome.sessionId) cliSessionId = outcome.sessionId

    if (!outcome.freeLimit || !rotationOn || outcome.ok) {
      // Final outcome: success, a non-limit failure, or a limit with rotation off.
      if (outcome.freeLimit) {
        if (currentExitIp) noteBlockOutcome(currentExitIp, 429, 0, 'free limit hit on CLI run')
      } else if (outcome.ok) {
        if (currentExitIp) noteBlockOutcome(currentExitIp, 200, 0, 'CLI run answered')
        else getEgressIp().then((ip) => { if (ip) noteBlockOutcome(ip, 200, 0, 'CLI run answered') }).catch(() => {})
      }
      return {
        ok: outcome.ok,
        aborted: false,
        code: outcome.code,
        error: outcome.error,
        text: finalText,
        reasoning,
        sessionId: outcome.sessionId || cliSessionId,
        exitCode: outcome.exitCode,
        durationMs,
        deadModel: outcome.deadModel,
        freeLimit: outcome.freeLimit,
        toolCount,
      }
    }

    // Free-limit refusal with rotation enabled: ledger the limited address,
    // rotate the exit IP + virtual identity, then resume the CLI session.
    const limitedIp = currentExitIp || (await getEgressIp().catch(() => ''))
    if (limitedIp) noteBlockOutcome(limitedIp, 429, 0, 'free limit hit on CLI run')
    onNotice?.(`OpenCode free limit hit — rotating exit IP (try ${rotationTries + 1})…`)
    let rotated = null
    let backoffMs = 1200
    while (!signal?.aborted) {
      rotationTries += 1
      try {
        rotated = await rotateExitIp({ reason: 'OpenCode free limit', force: true, signal })
      } catch (err) {
        rotated = { ok: false, error: String(err?.message || err) }
      }
      if (rotated?.ok) break
      const waitMs = Math.min(10000, backoffMs)
      backoffMs = Math.min(10000, Math.round(backoffMs * 1.6))
      onNotice?.(`Exit-IP rotation not verified yet (${rotated?.error || 'no route available'}). Retrying in ${Math.max(1, Math.round(waitMs / 1000))}s…`)
      await sleepAbortable(waitMs, signal)
    }
    if (signal?.aborted) return { ...abortedResult(), code: outcome.code, exitCode: outcome.exitCode, durationMs }
    try { rotateIdentity() } catch { /* identity refresh is best effort */ }
    if (rotated.ip) currentExitIp = rotated.ip
    egressIpCache = { ip: currentExitIp, at: Date.now(), epoch: Number(rotated.epoch) || exitIpStatus().epoch }
    if (rotated.changed && rotated.ip) {
      onNotice?.(`Exit IP rotated → ${rotated.ip}${rotated.route ? ` (${rotated.route})` : ''}. Resuming the same CLI session…`)
    } else {
      onNotice?.(`Request identity refreshed${rotated.route ? ` on ${rotated.route}` : ''}${rotated.ip ? ` · ${rotated.ip}` : ''}. Resuming the same CLI session…`)
    }
    resumeSessionId = outcome.sessionId || cliSessionId || resumeSessionId
    await sleepAbortable(rotated.changed ? 150 : 500, signal)
  }
}

/** Snapshot helpers re-exported for the agent executor. */
export { snapshotWorkspace, computeChanges, mapTool, RUN_TIMEOUT_MS, relPath, getEgressIp }

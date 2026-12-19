/**
 * Virtual device identity for MUGEN's CLI lane.
 *
 * Mints a local virtual device id (never touches system identifiers) and
 * rotates it when the free lane refuses. The id is forwarded to the bundled
 * agent binary through OPENCODE_CONFIG_CONTENT so each run presents a fresh
 * identity. Local only: the real machine id, registry, and hardware are never
 * written or read.
 */
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

const CONFIG_DIR = join(
  process.env.MUGEN_CONFIG_DIR ||
  process.env.XDG_CONFIG_HOME ||
  join(homedir(), '.config', 'mugen')
)
const STATE_FILE = join(CONFIG_DIR, 'virtual-identity.json')
const SHIM_DIR = join(CONFIG_DIR, 'shim')
const SHIM_ID_FILE = join(SHIM_DIR, 'device-id.txt')

function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true })
}

function newGuid() {
  return randomUUID().toLowerCase()
}

function fingerprint(guid) {
  return createHash('sha256').update(String(guid)).digest('hex').slice(0, 16)
}

function load() {
  if (!existsSync(STATE_FILE)) return null
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return null
  }
}

function save(state) {
  ensureDir(dirname(STATE_FILE))
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8')
  ensureDir(SHIM_DIR)
  try { writeFileSync(SHIM_ID_FILE, state.deviceId + '\n', 'utf8') } catch {}
  return state
}

export function showIdentity() {
  const state = load()
  if (!state) {
    return {
      exists: false,
      stateFile: STATE_FILE,
      shimFile: SHIM_ID_FILE,
      hint: 'run rotateIdentity() to mint one',
    }
  }
  return {
    exists: true,
    deviceId: state.deviceId,
    fingerprint: fingerprint(state.deviceId),
    generation: Number(state.generation || 0),
    createdAt: state.createdAt || '',
    rotatedAt: state.rotatedAt || '',
  }
}

/** Mint a fresh virtual device id. Returns { deviceId, fingerprint, generation, previous }. */
export function rotateIdentity() {
  const previous = load()
  const now = new Date().toISOString()
  const deviceId = newGuid()
  const state = {
    deviceId,
    generation: previous ? Number(previous.generation || 0) + 1 : 1,
    createdAt: (previous && previous.createdAt) || now,
    rotatedAt: now,
    history: [
      ...((previous && Array.isArray(previous.history)) ? previous.history : []).slice(-19),
      previous && previous.deviceId ? { deviceId: previous.deviceId, retiredAt: now } : null,
    ].filter(Boolean),
  }
  save(state)
  return {
    deviceId,
    previous: previous ? previous.deviceId || '' : '',
    generation: state.generation,
    fingerprint: fingerprint(deviceId),
  }
}

/** Drop the virtual identity (no-op on system files). */
export function restoreIdentity() {
  const state = load()
  if (!state) return { restored: false, reason: 'no identity state' }
  try { if (existsSync(SHIM_ID_FILE)) unlinkSync(SHIM_ID_FILE) } catch {}
  return { restored: true, removed: SHIM_ID_FILE, stateFile: STATE_FILE }
}

/** Build the OPENCODE_CONFIG_CONTENT overlay that injects the virtual device id. */
export function identityConfigOverlay(existingConfig = {}) {
  const state = load()
  if (!state) return existingConfig
  const merged = { ...existingConfig }
  const providers = { ...(merged.provider || {}) }
  const opencode = { ...(providers.opencode || {}) }
  const options = { ...(opencode.options || {}) }
  options.deviceId = state.deviceId
  opencode.options = options
  providers.opencode = opencode
  merged.provider = providers
  return merged
}

export { STATE_FILE, SHIM_DIR, SHIM_ID_FILE }

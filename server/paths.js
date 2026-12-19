import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'

/** Real user home — ignore legacy AppData\Roaming\DeepCode\home overrides. */
export const REAL_HOME = (() => {
  const raw = os.homedir()
  if (process.platform === 'win32' && /[\\/]AppData[\\/]Roaming[\\/]DeepCode[\\/]home/i.test(raw)) {
    const m = raw.match(/^([A-Za-z]:\\Users\\[^\\]+)/i)
    if (m && fs.existsSync(m[1])) return m[1]
  }
  return raw
})()

/** Root for all MUGEN state. Override with MUGEN_HOME (used by tests). */
export const MUGEN_HOME = process.env.MUGEN_HOME
  ? path.resolve(process.env.MUGEN_HOME)
  : path.join(REAL_HOME, '.mugen')

export const SESSIONS_DIR = path.join(MUGEN_HOME, 'sessions')
export const ARTIFACTS_DIR = path.join(MUGEN_HOME, 'artifacts')
export const CONFIG_FILE = path.join(MUGEN_HOME, 'config.json')
// Connection tokens and automation definitions live beside the config, each in
// their own file so a corrupt automation schedule cannot cost the user their
// integrations (or the reverse).
export const INTEGRATIONS_FILE = path.join(MUGEN_HOME, 'integrations.json')
export const AUTOMATIONS_FILE = path.join(MUGEN_HOME, 'automations.json')

export function ensureHome() {
  for (const dir of [MUGEN_HOME, SESSIONS_DIR, ARTIFACTS_DIR]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  // The default workspace lives beside the sessions. It is created here, once,
  // and never inside loadConfig: a workspace that is momentarily missing is
  // usually mid-rename (project move), and mkdir there would resurrect the path
  // the move just left behind.
  try { fs.mkdirSync(path.join(MUGEN_HOME, 'scratch'), { recursive: true }) } catch {}
}

/**
 * No-project workspaces. Each thread started without a project gets its own
 * folder, MUGEN_HOME/scratch-threads/<thread id>, so a new thread never sees an
 * older thread's files. MUGEN_HOME/scratch is the shared folder that threads
 * created before v2.0.1 still use.
 */
export const SCRATCH_DIR = path.join(MUGEN_HOME, 'scratch')
export const SCRATCH_THREADS_DIR = path.join(MUGEN_HOME, 'scratch-threads')
export const SCRATCH_RE = /[\\/]\.mugen[\\/](?:scratch|scratch-threads[\\/][^\\/]+)[\\/]?$/i

export function isScratchWorkspace(dir) {
  if (!dir) return false
  const abs = path.resolve(String(dir))
  if (SCRATCH_RE.test(abs)) return true
  const rel = path.relative(MUGEN_HOME, abs)
  return rel === 'scratch' || (/^scratch-threads[\\/][^\\/]+$/.test(rel))
}

/** The no-project folder of one thread (created on demand). */
export function threadScratchDir(sessionId) {
  const safe = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'default'
  const dir = path.join(SCRATCH_THREADS_DIR, safe)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Save a binary or text artifact under MUGEN_HOME/artifacts and return its public URL. */
export function saveArtifact(data, ext = 'png', prefix = 'artifact') {
  ensureHome()
  const safeExt = String(ext).replace(/[^a-z0-9]/gi, '') || 'bin'
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${safeExt}`
  const filePath = path.join(ARTIFACTS_DIR, name)
  fs.writeFileSync(filePath, data)
  return { file: name, path: filePath, url: `/api/artifacts/${name}` }
}

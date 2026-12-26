import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MUGEN_HOME, ensureHome } from './paths.js'
import { checkPackage } from './update-check.js'
import { installPackage, tryStartServer } from './update-install.js'

/**
 * Self-updater for the MUGEN source checkout.
 *
 * It checks the public GitHub repository (latest commit on the default branch
 * and the latest release, if any), downloads exactly that commit, checks the
 * package (update-check.js), copies it over the project folder, runs
 * `npm install` and `npm run build`, and starts the new version once on a
 * spare port. If any step fails the previous version is put back.
 * User state lives in MUGEN_HOME and is never touched. The running Node process
 * keeps its loaded server modules, so a server restart is reported when needed.
 *
 * No shell is used to download or extract; only npm runs through the platform
 * shell (npm is a .cmd shim on Windows).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
export const GITHUB_REPO = 'voidbornfr/mugen-code'
export const GITHUB_URL = `https://github.com/${GITHUB_REPO}`

const STATE_FILE = path.join(MUGEN_HOME, 'update-state.json')

const status = {
  state: 'idle', // idle | checking | downloading | extracting | installing | building | done | error
  busy: false,
  error: '',
  log: [],
  info: null,
  checkedAt: 0,
  restartRequired: false,
  startedAt: 0,
  finishedAt: 0,
}

function readLocalVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function readStateFile() {
  try {
    const v = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

function writeStateFile(data) {
  try {
    ensureHome()
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2), 'utf8')
  } catch {}
}

function parseSemver(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/)
  return m ? m.slice(1, 4).map(Number) : [0, 0, 0]
}

function semverGt(a, b) {
  const x = parseSemver(a)
  const y = parseSemver(b)
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i]
  }
  return false
}

function logLine(line) {
  const text = String(line || '').replace(/\r/g, '').trimEnd()
  if (!text) return
  for (const row of text.split('\n')) {
    if (!row.trim()) continue
    status.log.push(row.slice(0, 400))
  }
  if (status.log.length > 80) status.log = status.log.slice(-80)
}

async function fetchWithTimeout(url, { timeout = 20000, headers = {}, as = 'json' } = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'mugen-code-updater',
      Accept: as === 'json' ? 'application/vnd.github+json, application/json' : '*/*',
      ...headers,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
  })
  if (as === 'buffer') {
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
    return { res, buffer: Buffer.from(await res.arrayBuffer()) }
  }
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  return { res, data, text }
}

function publicInfo() {
  const localVersion = readLocalVersion()
  return {
    repo: GITHUB_REPO,
    repoUrl: GITHUB_URL,
    currentVersion: localVersion,
    latestVersion: status.info?.latestVersion || '',
    latestCommit: status.info?.latestCommit || '',
    latestCommitShort: status.info?.latestCommit ? status.info.latestCommit.slice(0, 7) : '',
    latestMessage: status.info?.latestMessage || '',
    latestDate: status.info?.latestDate || '',
    latestUrl: status.info?.latestUrl || GITHUB_URL,
    releaseName: status.info?.releaseName || '',
    releaseNotes: status.info?.releaseNotes || null,
    canRestart: process.env.MUGEN_SUPERVISED === '1',
    updateAvailable: Boolean(status.info?.updateAvailable),
    repoEmpty: Boolean(status.info?.repoEmpty),
    note: status.info?.note || '',
    checkedAt: status.checkedAt,
    state: status.state,
    busy: status.busy,
    error: status.error,
    log: status.log.slice(-30),
    restartRequired: status.restartRequired,
    startedAt: status.startedAt,
    finishedAt: status.finishedAt,
  }
}

export function getUpdateStatus() {
  return publicInfo()
}

export async function checkForUpdate() {
  status.state = 'checking'
  status.error = ''
  status.checkedAt = Date.now()
  try {
    const repoRes = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_REPO}`)
    if (!repoRes.res.ok) {
      const msg = repoRes.res.status === 404
        ? `Repository ${GITHUB_REPO} was not found on GitHub.`
        : repoRes.res.status === 403
          ? 'GitHub API rate limit reached. Try again later.'
          : `GitHub answered HTTP ${repoRes.res.status}.`
      throw new Error(msg)
    }
    const branch = repoRes.data?.default_branch || 'main'
    let latestCommit = ''
    let latestMessage = ''
    let latestDate = ''
    let latestUrl = `${GITHUB_URL}/tree/${branch}`
    let repoEmpty = false
    let note = ''

    const commits = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_REPO}/commits?sha=${encodeURIComponent(branch)}&per_page=1`)
    if (commits.res.status === 409 || (commits.res.ok && Array.isArray(commits.data) && commits.data.length === 0)) {
      repoEmpty = true
      note = `The GitHub repository ${GITHUB_REPO} has no commits yet. Push your code there, then check again.`
    } else if (commits.res.ok && Array.isArray(commits.data) && commits.data[0]) {
      const c = commits.data[0]
      latestCommit = String(c.sha || '')
      latestMessage = String(c.commit?.message || '').split('\n')[0].slice(0, 160)
      latestDate = String(c.commit?.author?.date || c.commit?.committer?.date || '')
      latestUrl = String(c.html_url || latestUrl)
    } else if (!commits.res.ok) {
      note = `Could not read commits (HTTP ${commits.res.status}).`
    }

    let latestVersion = ''
    if (!repoEmpty) {
      try {
        const raw = await fetchWithTimeout(`https://raw.githubusercontent.com/${GITHUB_REPO}/${encodeURIComponent(branch)}/package.json?t=${Date.now()}`, { headers: { Accept: 'application/json' } })
        if (raw.res.ok && raw.data && typeof raw.data === 'object') latestVersion = String(raw.data.version || '')
      } catch {}
      try {
        const rel = await fetchWithTimeout(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`)
        if (rel.res.ok && rel.data && rel.data.tag_name) {
          const tag = String(rel.data.tag_name).replace(/^v/i, '')
          if (!latestVersion || semverGt(tag, latestVersion)) latestVersion = tag
          note = note || `Latest release: ${rel.data.name || rel.data.tag_name}`
        }
      } catch {}
    }

    // Release notes for the newest version, shown before installing.
    let releaseNotes = null
    if (!repoEmpty) {
      try {
        const cl = await fetchWithTimeout(`https://raw.githubusercontent.com/${GITHUB_REPO}/${encodeURIComponent(branch)}/public/changelog.json?t=${Date.now()}`, { headers: { Accept: 'application/json' } })
        const list = Array.isArray(cl.data?.releases) ? cl.data.releases : []
        releaseNotes = list.find((r) => r && r.version === latestVersion) || list[0] || null
      } catch {}
    }

    const localVersion = readLocalVersion()
    const stored = readStateFile()
    let updateAvailable = false
    if (!repoEmpty) {
      if (latestVersion && semverGt(latestVersion, localVersion)) updateAvailable = true
      else if (latestCommit && stored.appliedCommit && stored.appliedCommit !== latestCommit) updateAvailable = true
    }

    status.info = {
      latestVersion: latestVersion || localVersion,
      latestCommit,
      latestMessage,
      latestDate,
      latestUrl,
      releaseName: releaseNotes?.title || '',
      releaseNotes,
      updateAvailable,
      repoEmpty,
      note: repoEmpty
        ? note
        : updateAvailable
          ? (note || 'A newer version is available on GitHub.')
          : `Up to date${latestVersion ? ` (v${localVersion})` : ''}.`,
    }
    status.state = 'idle'
  } catch (err) {
    status.error = err?.name === 'TimeoutError' ? 'GitHub did not answer in time. Check your connection and try again.' : (err?.message || String(err))
    status.state = 'error'
  }
  status.checkedAt = Date.now()
  return publicInfo()
}

function runCommand(cmd, args, { cwd = ROOT, timeoutMs = 10 * 60 * 1000, shell = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, shell, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    let timer = null
    let settled = false
    const done = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      done(reject, new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    const feed = (chunk) => {
      const text = chunk.toString('utf8')
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) logLine(line)
      }
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', (err) => done(reject, err))
    child.on('close', (code) => {
      if (code === 0) done(resolve, null)
      else done(reject, new Error(`${cmd} ${args.join(' ')} exited with code ${code}`))
    })
  })
}

async function runApply() {
  let tmpDir = ''
  let commit = ''
  try {
    status.log = []
    status.startedAt = Date.now()
    status.finishedAt = 0
    status.restartRequired = false
    status.error = ''

    status.state = 'checking'
    const info = await checkForUpdate()
    if (status.error) throw new Error(status.error)
    if (info.repoEmpty) throw new Error(info.note || `The GitHub repository ${GITHUB_REPO} has no commits yet.`)
    if (!info.latestCommit) throw new Error('Could not find a commit to install on GitHub.')

    // The exact commit that was just checked, not whatever the branch holds now.
    commit = info.latestCommit
    const archiveUrl = `https://codeload.github.com/${GITHUB_REPO}/tar.gz/${commit}`

    status.state = 'downloading'
    logLine(`Downloading ${commit.slice(0, 7)} from ${GITHUB_REPO}…`)
    const { buffer } = await fetchWithTimeout(archiveUrl, { timeout: 120000, as: 'buffer' })
    if (!buffer.length) throw new Error('GitHub returned an empty archive.')
    if (buffer.length > 300 * 1024 * 1024) throw new Error('Update archive is larger than 300 MB; refusing to install.')
    logLine(`Downloaded ${(buffer.length / 1024 / 1024).toFixed(1)} MB.`)

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mugen-update-'))
    const archivePath = path.join(tmpDir, 'update.tar.gz')
    fs.writeFileSync(archivePath, buffer)

    status.state = 'extracting'
    logLine('Extracting update…')
    const extractDir = path.join(tmpDir, 'extracted')
    fs.mkdirSync(extractDir, { recursive: true })
    await runCommand('tar', ['-xzf', archivePath, '-C', extractDir], { timeoutMs: 180000 })
    const top = fs.readdirSync(extractDir, { withFileTypes: true }).find((e) => e.isDirectory())
    if (!top) throw new Error('The update archive did not contain a project folder.')
    const sourceDir = path.join(extractDir, top.name)

    logLine('Checking the update…')
    const { name } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    await checkPackage(sourceDir, { name, version: readLocalVersion() })

    logLine('Applying files…')
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    await installPackage({
      source: sourceDir,
      root: ROOT,
      log: logLine,
      prepare: async () => {
        status.state = 'installing'
        logLine('Running npm install…')
        await runCommand(npmCmd, ['install', '--no-audit', '--no-fund'], { shell: process.platform === 'win32', timeoutMs: 10 * 60 * 1000 })
        status.state = 'building'
        logLine('Running npm run build…')
        await runCommand(npmCmd, ['run', 'build'], { shell: process.platform === 'win32', timeoutMs: 10 * 60 * 1000 })
      },
      tryStart: async () => {
        logLine('Starting the new version once to check it…')
        await tryStartServer(ROOT)
      },
    })

    writeStateFile({
      appliedCommit: info.latestCommit,
      appliedVersion: info.latestVersion || readLocalVersion(),
      appliedAt: Date.now(),
    })
    status.restartRequired = true
    status.info = {
      ...status.info,
      updateAvailable: false,
      note: process.env.MUGEN_SUPERVISED === '1' ? 'Update installed. Restart MUGEN to start using it.' : 'Update installed. Close MUGEN and open it again to start using it.',
    }
    status.state = 'done'
    logLine('Update installed. Reload the window; restart the server to load new server code.')
    status.finishedAt = Date.now()
    status.busy = false
  } catch (err) {
    status.error = err?.message || String(err)
    status.state = 'error'
    // Do not download the same bad package again on every start.
    if (err?.badPackage && commit) writeStateFile({ ...readStateFile(), refusedCommit: commit })
    status.finishedAt = Date.now()
    status.busy = false
    if (status.info) status.info = { ...status.info, note: status.error }
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    }
  }
}

export function applyUpdate() {
  if (status.busy) return publicInfo()
  status.busy = true
  status.state = 'checking'
  status.error = ''
  status.log = []
  status.restartRequired = false
  status.startedAt = Date.now()
  status.finishedAt = 0
  void runApply()
  return publicInfo()
}

let autoLoopTimer = null
export function startAutoUpdateLoop() {
  if (autoLoopTimer || process.env.MUGEN_DISABLE_AUTO_UPDATE === '1' || process.env.NODE_ENV === 'test') return
  const tick = async () => {
    try {
      const info = await checkForUpdate()
      const refused = info?.latestCommit && readStateFile().refusedCommit === info.latestCommit
      if (info?.updateAvailable && !info.repoEmpty && !status.busy && !refused) {
        applyUpdate()
      }
    } catch {}
  }
  const initial = setTimeout(() => void tick(), 8000)
  initial.unref?.()
  autoLoopTimer = setInterval(() => void tick(), 6 * 60 * 60 * 1000)
  autoLoopTimer.unref?.()
}

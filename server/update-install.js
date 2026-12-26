/**
 * Puts a checked update in place, makes sure it starts, and restores the
 * previous version when anything goes wrong.
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { badPackage } from './update-check.js'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.freebuff', 'dist', 'target'])
const isPrivate = (name) => name === '.env' || /^\.env\./i.test(name)

function listCopied(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const next = path.join(rel, e.name)
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : listCopied(dir, next)
    if (e.isSymbolicLink() || (!rel && isPrivate(e.name))) return []
    return [next]
  })
}

function copyInto(from, to, rel) {
  fs.mkdirSync(path.dirname(path.join(to, rel)), { recursive: true })
  fs.copyFileSync(path.join(from, rel), path.join(to, rel))
}

/**
 * @param prepare installs dependencies and the UI for whatever is in `root`
 * @param tryStart rejects when the new version does not start
 */
export async function installPackage({ source, root, prepare, tryStart, log = () => {} }) {
  const saved = fs.mkdtempSync(path.join(os.tmpdir(), 'mugen-previous-'))
  const files = listCopied(source)
  const added = files.filter((rel) => !fs.existsSync(path.join(root, rel)))
  const replaced = files.filter((rel) => !added.includes(rel))
  const ui = path.join(root, 'dist')
  const savedUi = path.join(saved, 'dist')
  let restored = true
  try {
    for (const rel of replaced) copyInto(root, saved, rel)
    if (fs.existsSync(ui)) fs.cpSync(ui, savedUi, { recursive: true })
    try {
      for (const rel of files) copyInto(source, root, rel)
      await prepare()
      await tryStart()
    } catch (err) {
      log('The update did not work. Putting the previous version back…')
      restored = false
      for (const rel of added) fs.rmSync(path.join(root, rel), { force: true })
      for (const rel of replaced) copyInto(saved, root, rel)
      restored = true
      try { await prepare() } catch (again) { log(`Could not refresh the previous version: ${again.message}`) }
      if (fs.existsSync(savedUi)) fs.cpSync(savedUi, ui, { recursive: true })
      throw err
    }
  } finally {
    // Keep the copy when restoring failed half way; it is the only one left.
    if (restored) fs.rmSync(saved, { recursive: true, force: true, maxRetries: 3 })
    else log(`The previous version is kept in ${saved}`)
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().once('error', reject)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) })
})

const isHealthy = (port) => new Promise((resolve) => {
  http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200) })
    .on('timeout', function onTimeout() { this.destroy() })
    .on('error', () => resolve(false))
})

/** Start the server in `root` beside the running one, with an empty profile. */
export async function tryStartServer(root, { timeoutMs = 180_000 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mugen-trial-'))
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ provider: 'demo', exitIpRotation: false, discordRpc: false }))
  const port = await freePort()
  const child = spawn(process.execPath, [path.join('server', 'index.js')], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, MUGEN_HOME: home, HOST: '127.0.0.1', PORT: String(port), MUGEN_DISABLE_AUTO_UPDATE: '1' },
  })
  let errors = ''
  child.stderr.on('data', (d) => { errors = (errors + d).slice(-2000) })
  const gone = new Promise((resolve) => { child.once('error', resolve); child.once('exit', resolve) })
  let running = true
  void gone.then(() => { running = false })
  try {
    const until = Date.now() + timeoutMs
    while (running && Date.now() < until) {
      if (await isHealthy(port)) return
      await new Promise((r) => setTimeout(r, 300))
    }
    // A busy or slow computer is not the package's fault: this one may be tried again.
    if (running) throw new Error('The new version did not start in time.')
    const reason = /^\w*Error.*$/m.exec(errors)?.[0] || 'it closed right away'
    throw badPackage(`The new version did not start: ${reason}`)
  } finally {
    child.kill()
    await gone
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

/**
 * Project app detection, one-click run and project move.
 *
 * MUGEN works inside arbitrary folders, so "open the app" cannot be a fixed
 * command. This module reads the manifest of the active folder (and one level
 * of subfolders), picks the dev/preview entry point, starts it in the
 * background, waits until the port actually accepts connections, and returns
 * the URL the browser panel should open. Static sites are served by a tiny
 * built-in HTTP server so they work without npm or Python installed.
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { shellSpec, childEnv, killTree } from './tools/shell.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_ROOT = path.resolve(HERE, '..')

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.output', '.svelte-kit',
  '.mugen', 'venv', '.venv', 'env', '__pycache__', 'coverage', 'target', 'vendor', 'public',
])

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm', '.map': 'application/json; charset=utf-8',
}

const FRAMEWORKS = [
  { dep: 'next', framework: 'Next.js', port: 3000, scripts: ['dev', 'start'] },
  { dep: 'nuxt', framework: 'Nuxt', port: 3000, scripts: ['dev', 'preview', 'start'] },
  { dep: '@sveltejs/kit', framework: 'SvelteKit', port: 5173, scripts: ['dev', 'preview'] },
  { dep: 'astro', framework: 'Astro', port: 4321, scripts: ['dev', 'preview'] },
  { dep: '@remix-run/dev', framework: 'Remix', port: 3000, scripts: ['dev', 'start'] },
  { dep: 'react-scripts', framework: 'Create React App', port: 3000, scripts: ['start'] },
  { dep: '@angular/cli', framework: 'Angular', port: 4200, scripts: ['start'] },
  { dep: 'vue-cli-service', framework: 'Vue CLI', port: 8080, scripts: ['serve'] },
  { dep: '@vue/cli-service', framework: 'Vue CLI', port: 8080, scripts: ['serve'] },
  { dep: 'vite', framework: 'Vite', port: 5173, scripts: ['dev', 'start', 'preview'] },
  { dep: 'parcel', framework: 'Parcel', port: 1234, scripts: ['start', 'dev'] },
  { dep: 'webpack-dev-server', framework: 'Webpack', port: 8080, scripts: ['start', 'dev', 'serve'] },
  { dep: 'gatsby', framework: 'Gatsby', port: 8000, scripts: ['develop', 'start'] },
  { dep: 'expo', framework: 'Expo', port: 8081, scripts: ['start'] },
  { dep: '@nestjs/core', framework: 'NestJS', port: 3000, scripts: ['start:dev', 'start'] },
  { dep: 'express', framework: 'Express', port: 3000, scripts: ['dev', 'start', 'serve'] },
  { dep: 'fastify', framework: 'Fastify', port: 3000, scripts: ['dev', 'start'] },
  { dep: 'hono', framework: 'Hono', port: 3000, scripts: ['dev', 'start'] },
]

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDir(file) {
  try { return fs.statSync(file).isDirectory() } catch { return false }
}

function readText(file, max = 120_000) {
  try { return fs.readFileSync(file, 'utf8').slice(0, max) } catch { return '' }
}

function hasAny(root, names) {
  return names.find((n) => isFile(path.join(root, n))) || null
}

function packageManager(root, pkg) {
  const declared = String(pkg?.packageManager || '').split('@')[0]
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(declared)) return declared
  if (isFile(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if (isFile(path.join(root, 'yarn.lock'))) return 'yarn'
  if (isFile(path.join(root, 'bun.lockb')) || isFile(path.join(root, 'bun.lock'))) return 'bun'
  return 'npm'
}

function scriptCommand(pm, script) {
  if (!script) return ''
  return pm === 'npm' ? `npm run ${script}` : `${pm} run ${script}`
}

function vitePort(root) {
  for (const name of ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts']) {
    const text = readText(path.join(root, name), 60_000)
    if (!text) continue
    const m = text.match(/\bport\s*:\s*(\d{2,5})/)
    if (m) return Number(m[1])
  }
  return null
}

function frameworkFor(deps) {
  return FRAMEWORKS.find((f) => deps[f.dep]) || null
}

function pickScript(scripts, preferred) {
  for (const name of preferred) {
    if (scripts[name]) return name
  }
  for (const name of ['dev', 'start', 'serve', 'preview']) {
    if (scripts[name]) return name
  }
  return ''
}

function nodeApp(root, relDir) {
  const pkgPath = path.join(root, 'package.json')
  const pkg = readJson(pkgPath)
  if (!pkg) return null
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
  const fw = frameworkFor(deps)
  const preferred = fw?.scripts || ['dev', 'start', 'serve', 'preview']
  const script = pickScript(scripts, preferred)
  const staticIndex = isFile(path.join(root, 'index.html'))
  if (!script && !staticIndex) return null
  const pm = packageManager(root, pkg)
  // An explicit port in the framework config beats the framework's default.
  const port = vitePort(root) || fw?.port || 3000
  const name = String(pkg.productName || pkg.name || path.basename(root) || 'App')
  const command = script ? scriptCommand(pm, script) : ''
  return {
    id: `node:${relDir || '.'}`,
    name,
    kind: script ? 'node' : 'static',
    framework: fw?.framework || (script ? 'Node' : 'Static site'),
    dir: relDir || '.',
    command,
    script,
    packageManager: pm,
    port,
    url: `http://localhost:${port}`,
    reason: command
      ? `${command}${fw ? ` · ${fw.framework}` : ''}`
      : 'Open index.html',
    runnable: Boolean(command || staticIndex),
  }
}

function pythonApp(root, relDir) {
  const manage = isFile(path.join(root, 'manage.py'))
  const requirements = readText(path.join(root, 'requirements.txt')).toLowerCase()
  const pyproject = readText(path.join(root, 'pyproject.toml')).toLowerCase()
  const depText = `${requirements}\n${pyproject}`
  const entry = hasAny(root, ['app.py', 'main.py', 'streamlit_app.py', 'server.py'])
  const streamlit = depText.includes('streamlit')
  const flask = depText.includes('flask')
  const fastapi = depText.includes('fastapi') || depText.includes('uvicorn')
  if (!manage && !entry && !streamlit) return null
  const name = path.basename(root) || 'Python app'
  if (streamlit) {
    const file = hasAny(root, ['streamlit_app.py', 'app.py', 'main.py']) || entry
    if (!file) return null
    return {
      id: `python:${relDir || '.'}`,
      name,
      kind: 'python',
      framework: 'Streamlit',
      dir: relDir || '.',
      command: `python -m streamlit run "${file}" --server.port 8501 --server.headless true`,
      script: '',
      packageManager: 'python',
      port: 8501,
      url: 'http://localhost:8501',
      reason: `streamlit run ${file}`,
      runnable: true,
    }
  }
  if (manage) {
    return {
      id: `python:${relDir || '.'}`,
      name,
      kind: 'python',
      framework: 'Django',
      dir: relDir || '.',
      command: 'python manage.py runserver 127.0.0.1:8000',
      script: '',
      packageManager: 'python',
      port: 8000,
      url: 'http://localhost:8000',
      reason: 'manage.py runserver',
      runnable: true,
    }
  }
  if (!entry) return null
  const text = readText(path.join(root, entry), 40_000)
  if (fastapi && /FastAPI\s*\(/.test(text)) {
    const mod = entry.replace(/\.py$/, '')
    const asName = /app\s*=\s*FastAPI\s*\(/.test(text) ? `${mod}:app` : `${mod}:app`
    return {
      id: `python:${relDir || '.'}`,
      name,
      kind: 'python',
      framework: 'FastAPI',
      dir: relDir || '.',
      command: `python -m uvicorn ${asName} --host 127.0.0.1 --port 8000`,
      script: '',
      packageManager: 'python',
      port: 8000,
      url: 'http://localhost:8000',
      reason: `uvicorn ${asName}`,
      runnable: true,
    }
  }
  if (flask || /Flask\s*\(/.test(text)) {
    return {
      id: `python:${relDir || '.'}`,
      name,
      kind: 'python',
      framework: 'Flask',
      dir: relDir || '.',
      command: `python "${entry}"`,
      script: '',
      packageManager: 'python',
      port: 5000,
      url: 'http://localhost:5000',
      reason: `python ${entry}`,
      runnable: true,
    }
  }
  return null
}

function staticApp(root, relDir) {
  if (!isFile(path.join(root, 'index.html'))) return null
  return {
    id: `static:${relDir || '.'}`,
    name: path.basename(root) || 'Static site',
    kind: 'static',
    framework: 'Static site',
    dir: relDir || '.',
    command: '',
    script: '',
    packageManager: '',
    port: 0,
    url: '',
    reason: 'index.html served directly',
    runnable: true,
  }
}

/** Directory scan for app candidates: the workspace root plus one level down. */
function candidateDirs(workspace) {
  const dirs = [{ abs: workspace, rel: '.' }]
  try {
    const entries = fs.readdirSync(workspace, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.'))
      .slice(0, 24)
    for (const e of entries) {
      const abs = path.join(workspace, e.name)
      if (isFile(path.join(abs, 'package.json')) || isFile(path.join(abs, 'index.html'))
        || isFile(path.join(abs, 'manage.py')) || isFile(path.join(abs, 'requirements.txt'))
        || isFile(path.join(abs, 'pyproject.toml'))) {
        dirs.push({ abs, rel: e.name })
        if (dirs.length >= 9) break
      }
    }
  } catch {
    // A missing or unreadable workspace simply yields no apps.
  }
  return dirs
}

/** Detect every runnable website/app in the workspace (root + one level). */
export function detectProjectApps(workspace) {
  const root = path.resolve(String(workspace || '.'))
  const out = []
  const seen = new Set()
  for (const candidate of candidateDirs(root)) {
    const app = nodeApp(candidate.abs, candidate.rel === '.' ? '' : candidate.rel)
      || pythonApp(candidate.abs, candidate.rel === '.' ? '' : candidate.rel)
      || staticApp(candidate.abs, candidate.rel === '.' ? '' : candidate.rel)
    if (!app) continue
    const key = `${app.kind}:${app.command}:${app.dir}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(app)
  }
  // Root first, then package-based apps, then static pages.
  return out.sort((a, b) => {
    const dirRank = (x) => (x.dir === '.' ? 0 : 1)
    return dirRank(a) - dirRank(b) || (a.kind === 'static' ? 1 : 0) - (b.kind === 'static' ? 1 : 0) || a.name.localeCompare(b.name)
  })
}

/* ------------------------------- Static server ----------------------------- */

function serveStatic(root, indexName = 'index.html') {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let pathname = '/'
      try { pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname) } catch {}
      let file = path.join(root, pathname)
      if (!file.startsWith(path.resolve(root))) { res.writeHead(403).end('Forbidden'); return }
      try {
        if (fs.statSync(file).isDirectory()) file = path.join(file, indexName)
      } catch {}
      fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) {
          // Single-page fallback: unknown paths render the entry document.
          const fallback = path.join(root, indexName)
          fs.stat(fallback, (e2, s2) => {
            if (e2 || !s2.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found'); return }
            streamFile(res, fallback, s2.size)
          })
          return
        }
        streamFile(res, file, stat.size)
      })
    })
    function streamFile(res, file, size) {
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': size,
        'Cache-Control': 'no-store',
      })
      fs.createReadStream(file).pipe(res)
    }
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, port: address.port, url: `http://127.0.0.1:${address.port}` })
    })
  })
}

/* -------------------------------- Run manager ------------------------------ */

const RUNS = new Map()
const MAX_LOG = 24_000

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function portOpen(port, host = '127.0.0.1', timeout = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function urlFromLog(log) {
  const matches = [...String(log || '').matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})/gi)]
  if (!matches.length) return null
  const last = matches[matches.length - 1]
  return `http://localhost:${last[1]}`
}

function publicState(entry) {
  if (!entry) return { running: false }
  return {
    running: true,
    app: entry.app,
    url: entry.url,
    pid: entry.child?.pid || null,
    startedAt: entry.startedAt,
    log: entry.log.slice(-6000),
  }
}

export function getProjectAppState(workspace) {
  const key = path.resolve(String(workspace || '.'))
  return publicState(RUNS.get(key))
}

export function stopProjectApp(workspace) {
  const key = path.resolve(String(workspace || '.'))
  const entry = RUNS.get(key)
  if (!entry) return { running: false }
  RUNS.delete(key)
  try { entry.staticServer?.close() } catch {}
  if (entry.child) {
    try { killTree(entry.child) } catch {}
  }
  return { running: false, stopped: true }
}

export function stopAllProjectApps() {
  for (const key of [...RUNS.keys()]) stopProjectApp(key)
}

/** Start the selected app (or the first detected one) and wait until it answers. */
export async function startProjectApp({ workspace, appId }) {
  const key = path.resolve(String(workspace || '.'))
  const apps = detectProjectApps(key)
  if (!apps.length) throw new Error('No runnable website or app detected in this folder yet. Ask MUGEN to build one first.')
  const app = apps.find((a) => a.id === appId) || apps[0]
  stopProjectApp(key)

  const entry = { app, url: app.url, log: '', startedAt: Date.now(), child: null, staticServer: null }
  RUNS.set(key, entry)

  if (app.kind === 'static') {
    const root = path.resolve(key, app.dir === '.' ? '' : app.dir)
    const served = await serveStatic(root)
    entry.staticServer = served.server
    entry.url = served.url
    entry.log = `Serving ${root} at ${served.url}\n`
    return publicState(entry)
  }

  const spec = shellSpec(app.command)
  const cwd = path.resolve(key, app.dir === '.' ? '' : app.dir)
  // If the expected port is already answering before we spawn, it belongs to
  // some other process: probing it would declare our app "ready" on a foreign
  // server. In that case only the app's own logged URL counts as readiness.
  const expectedPort = Number(app.port) || 3000
  const expectedWasOpen = await portOpen(expectedPort)
  const child = spawn(spec.file, spec.args, {
    cwd,
    env: { ...childEnv(), BROWSER: 'none', CI: '1' },
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  entry.child = child
  const append = (buf) => {
    entry.log = (entry.log + buf.toString('utf8').replace(/\r\n/g, '\n')).slice(-MAX_LOG)
    const found = urlFromLog(entry.log)
    if (found) entry.url = found
  }
  child.stdout?.on('data', append)
  child.stderr?.on('data', append)
  child.on('error', (err) => { entry.log = `${entry.log}\nCould not start: ${err.message}`.slice(-MAX_LOG) })

  const expected = Number(app.port) || 3000
  const deadline = Date.now() + 45_000
  let exited = null
  child.on('exit', (code) => { exited = code })
  while (Date.now() < deadline) {
    if (exited !== null) {
      RUNS.delete(key)
      throw new Error(`The app exited with code ${exited} before it started.\n\n${entry.log.slice(-4000)}`)
    }
    const discovered = urlFromLog(entry.log)
    const port = discovered ? Number(new URL(discovered).port) : expected
    // A pre-occupied expected port proves nothing (foreign process): only a
    // URL the app itself logged counts then. Otherwise probe as before.
    const trusted = discovered || !expectedWasOpen
    if (trusted && await portOpen(port)) {
      entry.url = discovered || `http://localhost:${port}`
      // Give the first request a moment so the browser panel does not race the server.
      await sleep(250)
      return publicState(entry)
    }
    await sleep(400)
  }
  stopProjectApp(key)
  throw new Error(`The app did not answer on port ${expected} within 45 seconds.\n\n${entry.log.slice(-4000)}`)
}

/* -------------------------------- Move project ------------------------------ */

function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function dirIsEmpty(dir) {
  try { return fs.readdirSync(dir).length === 0 } catch { return true }
}

/**
 * Move the whole active project folder to a new parent folder.
 * Refuses to move the folder that contains the running MUGEN app, and refuses
 * nested targets (a folder cannot be moved inside itself).
 */
export async function moveProject({ from, to }) {
  const source = path.resolve(String(from || ''))
  const target = path.resolve(String(to || ''))
  if (!from || !to) throw new Error('Both the current folder and the destination are required.')
  if (!isDir(source)) throw new Error(`The project folder no longer exists: ${source}`)
  if (source === target) throw new Error('The destination is the same as the current folder.')
  if (isInside(APP_ROOT, source)) {
    throw new Error('This is the folder MUGEN itself runs from. Create projects in their own folder (No Project or a new folder), then move that.')
  }
  if (isInside(target, source) || isInside(source, target)) {
    throw new Error('The destination cannot be inside the project folder, or contain it.')
  }
  if (fs.existsSync(target) && !(isDir(target) && dirIsEmpty(target))) {
    throw new Error(`The destination already exists and is not empty: ${target}`)
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  stopProjectApp(source)
  let mode = 'rename'
  try {
    fs.renameSync(source, target)
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err
    mode = 'copy'
    await fs.promises.cp(source, target, { recursive: true, force: false, errorOnExist: true })
    await fs.promises.rm(source, { recursive: true, force: true })
  }
  let files = 0
  const count = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) count(path.join(dir, e.name))
      else files++
    }
  }
  try { count(target) } catch {}
  return { from: source, to: target, files, mode }
}

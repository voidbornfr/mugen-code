/**
 * Start MUGEN.
 *
 * Default surface: the Rust desktop window (`rust/target/release/mugen-desktop`),
 * a native window around the workbench served by the local MUGEN server. A
 * server is started when none is answering, the window opens once the server is
 * healthy, and closing the window stops a server this script started.
 *
 * `MUGEN_SURFACE=agent` (or `npm run start:agent`) runs the terminal agent in
 * this terminal instead. `MUGEN_SURFACE=web` keeps the server-and-browser
 * behaviour: serve the built UI and open the default browser.
 *
 * The build steps are lazy: `dist` is built only when missing (or
 * `MUGEN_BUILD=1`), and a Rust binary only when its sources changed.
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IS_WIN = process.platform === 'win32'
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html')
const RUST_ROOT = path.join(ROOT, 'rust')
const RUST_TARGET = path.join(RUST_ROOT, 'target', 'release')
const AGENT_BIN = path.join(RUST_TARGET, IS_WIN ? 'mugen-agent.exe' : 'mugen-agent')
const DESKTOP_BIN = path.join(RUST_TARGET, IS_WIN ? 'mugen-desktop.exe' : 'mugen-desktop')
const FORCE_BUILD = process.env.MUGEN_BUILD === '1'

const AGENT_INPUTS = [
  path.join(RUST_ROOT, 'src'),
  path.join(RUST_ROOT, 'Cargo.toml'),
  path.join(RUST_ROOT, 'Cargo.lock'),
]
const DESKTOP_INPUTS = [
  path.join(RUST_ROOT, 'desktop', 'src'),
  path.join(RUST_ROOT, 'desktop', 'Cargo.toml'),
  path.join(RUST_ROOT, 'Cargo.toml'),
  path.join(RUST_ROOT, 'Cargo.lock'),
]

const PORT = Number(process.env.PORT || 4317)
const HOST = process.env.HOST || '127.0.0.1'
const SHOWN_HOST = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST
const BASE = `http://${SHOWN_HOST}:${PORT}`

const SURFACES = {
  desktop: 'desktop',
  app: 'desktop',
  window: 'desktop',
  agent: 'agent',
  rust: 'agent',
  terminal: 'agent',
  web: 'web',
  browser: 'web',
}
const REQUESTED = String(process.env.MUGEN_SURFACE || process.argv[2] || 'desktop').trim().toLowerCase()
const SURFACE = Object.hasOwn(SURFACES, REQUESTED) ? SURFACES[REQUESTED] : null
const TTY = Boolean(process.stdout.isTTY) && !process.env.CI
const OPEN_WEB = process.env.MUGEN_OPEN === '1' || (process.env.MUGEN_OPEN !== '0' && TTY)
const OPEN_AGENT = process.env.MUGEN_OPEN === '1'

if (!SURFACE) {
  console.error(`[mugen] unknown surface "${REQUESTED}". Use "desktop" (default), "agent", or "web".`)
  process.exit(2)
}

/** A short-tempered health probe: connection refused is the normal cold path. */
async function health(timeoutMs = 700) {
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    const body = await res.json().catch(() => null)
    return body && body.name === 'mugen' ? body : null
  } catch {
    return null
  }
}

function openApp(url) {
  // MUGEN_OPEN_CMD lets a launcher pick a specific browser/profile; the URL is
  // appended as the single argument. It is also the seam the start check uses
  // to exercise the open path without spawning a real browser.
  const custom = String(process.env.MUGEN_OPEN_CMD || '').trim()
  const [cmd, args, opts] = custom
    ? [custom, [url], { detached: true, stdio: 'ignore' }]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }]
      : process.platform === 'darwin'
        ? ['open', [url], { detached: true, stdio: 'ignore' }]
        : ['xdg-open', [url], { detached: true, stdio: 'ignore' }]
  try {
    const child = spawn(cmd, args, opts)
    child.on('error', () => {})
    child.unref()
  } catch {
    // No browser integration; the printed URL is still usable.
  }
}

function buildDist() {
  if (!FORCE_BUILD && fs.existsSync(DIST_INDEX)) return
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!fs.existsSync(viteBin)) {
    console.error('[mugen] vite is not installed. Run `npm install` first.')
    process.exit(1)
  }
  console.log(FORCE_BUILD ? '[mugen] building the web UI (MUGEN_BUILD=1)…' : '[mugen] no built UI found — building it once…')
  const build = spawnSync(process.execPath, [viteBin, 'build'], { cwd: ROOT, stdio: 'inherit' })
  if (build.status !== 0) {
    console.error('[mugen] the UI build failed; fix the errors above and run `npm start` again.')
    process.exit(build.status ?? 1)
  }
}

/* ------------------------------- Rust build ------------------------------ */

/** True when the binary is missing or any input file is newer than it. */
function isStale(binary, inputs) {
  if (!fs.existsSync(binary)) return true
  const built = fs.statSync(binary).mtimeMs
  const stack = [...inputs]
  while (stack.length) {
    const current = stack.pop()
    let stat
    try {
      stat = fs.statSync(current)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(current)) stack.push(path.join(current, name))
    } else if (stat.mtimeMs > built) {
      return true
    }
  }
  return false
}

function ensureRust(kind) {
  const desktop = kind === 'desktop'
  const binary = desktop ? DESKTOP_BIN : AGENT_BIN
  const inputs = desktop ? DESKTOP_INPUTS : AGENT_INPUTS
  if (!FORCE_BUILD && !isStale(binary, inputs)) return binary

  if (desktop) {
    if (!fs.existsSync(binary)) {
      console.log('[mugen] building the desktop window once (downloads the window/webview crates; a few minutes)…')
    } else {
      console.log('[mugen] the desktop window changed — rebuilding it…')
    }
  } else {
    console.log('[mugen] building the Rust agent once…')
  }

  const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-rust.mjs'), desktop ? 'desktop' : 'agent'], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (build.status !== 0 || !fs.existsSync(binary)) {
    if (desktop) {
      console.error('[mugen] the desktop window could not be built.')
      console.error('[mugen] It needs Rust (https://rustup.rs) and the MSVC C++ build tools.')
      console.error('[mugen] Run `npm run desktop:build` for the full error, or `npm run start:web` for the browser workbench.')
    } else {
      console.error('[mugen] the Rust agent could not be built.')
      console.error('[mugen] Install Rust from https://rustup.rs, then run `npm run rust:build`.')
      console.error('[mugen] Or run `npm run start:web` for the browser workbench.')
    }
    process.exit(build.status || 1)
  }
  return binary
}

/* -------------------------------- server --------------------------------- */

/** Exit code the server uses to ask for a restart (after installing an update). */
const RESTART_CODE = 75

/**
 * The server, its captured output, and whether this script owns its lifetime.
 * When the server exits with RESTART_CODE (an update was installed), it is
 * started again right away so the new code loads without closing the window.
 */
function launchServer() {
  let log = ''
  const collect = (chunk) => { log = (log + chunk.toString()).slice(-12_000) }
  const state = { child: null, stopped: false, log: () => log.trim() }
  const spawnChild = () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT,
      env: { ...process.env, MUGEN_SUPERVISED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', (err) => { log += `\n${err.message}` })
    child.on('exit', (code) => {
      if (code === RESTART_CODE && !state.stopped && state.child === child) {
        console.log('[mugen] restarting the server to load the update…')
        state.child = spawnChild()
      }
    })
    return child
  }
  state.child = spawnChild()
  return state
}

function stopServer(server) {
  if (!server || server.stopped) return
  server.stopped = true
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(server.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } else {
    try { server.child.kill('SIGTERM') } catch {}
  }
}

async function waitForHealth(ms, server) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (server && server.child.exitCode !== null) return null
    const up = await health(700)
    if (up) return up
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return null
}

/** Reuse a server that is already answering, or start and wait for one. */
async function ensureServer() {
  const running = await health()
  if (running) {
    console.log(`[mugen] using the server already running at ${BASE} (home ${running.home})`)
    return null
  }
  console.log(`[mugen] starting the server at ${BASE}…`)
  const server = launchServer()
  const up = await waitForHealth(30_000, server)
  if (!up) {
    console.error('[mugen] the server did not become healthy.')
    if (server.log()) console.error(server.log())
    stopServer(server)
    process.exit(1)
  }
  console.log('[mugen] server ready')
  return server
}

/* --------------------------------- surfaces ------------------------------ */

function runAgent(exe) {
  return new Promise((resolve) => {
    const child = spawn(exe, ['--spawn', '--server', BASE], { cwd: ROOT, stdio: 'inherit', env: process.env })
    const done = (code) => resolve(typeof code === 'number' ? code : 0)
    child.on('error', (err) => {
      console.error(`[mugen] could not start the Rust agent: ${err.message}`)
      resolve(1)
    })
    child.on('close', done)
  })
}

function runDesktop(exe) {
  const child = spawn(exe, ['--server', BASE], {
    cwd: ROOT,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  })
  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      console.error(`[mugen] could not open the desktop window: ${err.message}`)
      resolve(1)
    })
    child.on('close', (code) => resolve(typeof code === 'number' ? code : 0))
  })
  return { child, done }
}

if (SURFACE === 'web') {
  const running = await health()
  if (running) {
    console.log(`[mugen] already running at ${BASE} (v${running.version}, home ${running.home})`)
    if (OPEN_WEB) openApp(BASE)
    process.exit(0)
  }

  buildDist()
  await import('../server/index.js')

  if (OPEN_WEB) {
    const up = await waitForHealth(6000, null)
    if (up) {
      console.log(`[mugen] opening ${BASE}`)
      openApp(BASE)
    } else {
      console.log(`[mugen] server did not answer yet — open ${BASE} manually.`)
    }
  }
}

if (SURFACE === 'agent') {
  buildDist()
  const exe = ensureRust('agent')
  const server = await ensureServer()

  if (OPEN_AGENT) {
    console.log(`[mugen] opening ${BASE}`)
    openApp(BASE)
  }
  console.log(`[mugen] Rust agent — web workbench at ${BASE} (type /help, /exit to leave)`)

  // Ctrl+C reaches the agent too; clean up the server this script started.
  const onSignal = () => {
    stopServer(server)
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  const code = await runAgent(exe)
  stopServer(server)
  process.exit(code)
}

if (SURFACE === 'desktop') {
  buildDist()
  const exe = ensureRust('desktop')
  const server = await ensureServer()

  console.log(`[mugen] MUGEN desktop — ${BASE} (close the window to quit)`)
  const app = runDesktop(exe)

  const onSignal = () => {
    try { app.child.kill() } catch {}
    stopServer(server)
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  const code = await app.done
  stopServer(server)
  if (code === 3) {
    console.error('[mugen] the desktop window needs the Microsoft Edge WebView2 Runtime.')
    console.error('[mugen] Install it from https://developer.microsoft.com/microsoft-edge/webview2/ and run `npm start` again.')
  } else if (code !== 0) {
    console.error(`[mugen] the desktop window exited with code ${code}.`)
    console.error('[mugen] Details: %LOCALAPPDATA%\\mugen\\desktop.log')
  }
  process.exit(code)
}

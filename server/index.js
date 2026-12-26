import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { shellSpec, killTree, childEnv } from './tools/shell.js'
import {
  loadConfig, saveConfig, publicConfig, PROVIDERS, isConfigured, DEFAULT_CONFIG,
  saveCustomProvider, activateCustomProvider, deleteCustomProvider,
} from './config.js'
import { listSessions, getSession, createSession, deleteSession, saveSession } from './sessions.js'
import { BrowserManager } from './browser-manager.js'
import { createAgentRuntime } from './agent.js'
import { fetchModels } from './provider.js'
import { detectLocalEngines } from './local-engines.js'
import { fetchFreeModels } from './free-online.js'
import {
  openCodeCliStatus, probeOpenCodeCli, openCodeCooldown, clearOpenCodeCooldown,
} from './opencode-cli.js'
import { buildMugenCatalog, resetMugenCatalogCache, resolveMugenEntry } from './mugen-models.js'
import {
  CF_RELAY_PREFIX, handleCloudflareRelay, cloudflareStatus, probeCloudflareRelay,
  normalizeRelayUrls, localRelayBaseUrl,
} from './cloudflare-relay.js'
import { buildRoutePlan } from './provider.js'
import { restoreWarpClientMode } from './exit-ip.js'
import { stopExitGate } from './exit-gate.js'
import { listTreeLevel, resolveInWorkspace, relPath, isSensitiveRead } from './tools/fs.js'
import { getCachedIndex, invalidateIndex } from './tools/project.js'
import { gitInfo, gitMutate } from './git.js'
import { pickFolder } from './folder-picker.js'
import { ARTIFACTS_DIR, MUGEN_HOME, REAL_HOME, saveArtifact, isScratchWorkspace, threadScratchDir } from './paths.js'
import {
  loadMegHistory, clearMegHistory, deleteMegMessage, loadMegMemory, addMegMemory, deleteMegMemory, clearMegMemory, runMegTurn,
} from './meg.js'
import { generateImage, getImageQuota, ImageGenError } from './image-gen.js'
import { formatBytes, truncate } from './util.js'
import { publicModes, DEFAULT_MODE } from './modes.js'
import { listSkills, saveSkill, deleteSkill, importMarkdownSkills } from './skills.js'
import { listMcpServers, saveMcpServer, importMcpJson, deleteMcpServer, testMcpServer } from './mcp.js'
import { discordRpc } from './discord-rpc.js'
import { publicAgents, isBuiltinAgent } from './agents.js'
import { buildIntake, buildSmartIntake, composeIntakeMessage } from './intake.js'
import {
  listIntegrations, connectIntegration, disconnectIntegration, testIntegration,
  beginOAuth, completeOAuth, runIntegrationAction,
  addCustomIntegration, deleteCustomIntegration,
} from './integrations.js'
import {
  listAutomations, getAutomation, createAutomation, updateAutomation, deleteAutomation,
  runAutomation, abortAutomation, subscribeAutomationEvents, startAutomationScheduler,
  stopAutomationScheduler, configureAutomations,
} from './automations.js'
import {
  detectProjectApps, startProjectApp, stopProjectApp, getProjectAppState, stopAllProjectApps, moveProject,
} from './project-apps.js'
import { getUpdateStatus, checkForUpdate, applyUpdate, startAutoUpdateLoop } from './updater.js'
import { sendDesktopNotification } from './notify.js'
import { localGuard } from './local-guard.js'
import { createLink, createLinkActions } from './link.js'
import { synthesizeSpeech, transcribeSpeech, listSpeechVoices } from './speech.js'
import { streamNeural, detectTextLang } from './edge-tts.js'
import { loadVoiceSettings, saveVoiceSettings, publicVoiceSettings, listElevenVoices, streamEleven } from './eleven-tts.js'
import {
  searchMusic, musicTrending, musicSuggestions, proxyAudio, searchTmdb, tmdbSuggestions, tmdbTvDetails, tmdbTvSeason, searchAnime, vidriftEmbedUrl,
  vidriftEmbedPage, vidriftProxyFetch,
} from './media.js'
import {
  listExtensions, installExtension, uninstallExtension, setExtensionEnabled,
  listPrebuiltExtensions, installPrebuiltExtension, searchMarketplaceExtensions, installExtensionFromUrl,
} from './extensions.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DIST = path.join(ROOT, 'dist')
const APPEARANCE_DIR = path.join(MUGEN_HOME, 'appearance')
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

const PORT = Number(process.env.PORT || 4317)
const HOST = process.env.HOST || '127.0.0.1'

const app = express()
app.disable('x-powered-by')
// Raw streaming relay for OpenCode CLI inference traffic. Mounted before the
// JSON body parser so request bodies and SSE responses pass through untouched.
app.use(CF_RELAY_PREFIX, (req, res) => handleCloudflareRelay(req, res, { config: loadConfig() }))

// Only MUGEN's own window and local programs may use everything below.
app.use(localGuard({ boundHost: HOST, allowedHosts: String(process.env.MUGEN_ALLOWED_HOSTS || '').split(',') }))

// Appearance background media upload. Mounted before the global JSON parser so
// image/video data URLs can be larger than a normal API request.
const MEDIA_TYPES = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', bmp: 'image',
  mp4: 'video', webm: 'video', ogg: 'video', mov: 'video', m4v: 'video',
}
app.post('/api/appearance/media', express.json({ limit: '96mb' }), (req, res) => {
  const dataUrl = String(req.body?.dataUrl || '')
  const m = dataUrl.match(/^data:(image|video)\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i)
  if (!m) { res.status(400).json({ error: 'Choose an image or video file.' }); return }
  const kind = m[1].toLowerCase()
  let ext = m[2].toLowerCase().replace('jpeg', 'jpg')
  if (ext === 'svg+xml' || ext === 'quicktime') ext = ext === 'quicktime' ? 'mov' : ''
  if (!ext || MEDIA_TYPES[ext] !== kind) {
    res.status(400).json({ error: `Unsupported ${kind} format (${m[2]}).` }); return
  }
  const buf = Buffer.from(m[3].replace(/\s+/g, ''), 'base64')
  if (!buf.length) { res.status(400).json({ error: 'The file is empty.' }); return }
  if (buf.length > 60 * 1024 * 1024) { res.status(400).json({ error: 'Background media must be under 60 MB.' }); return }
  try {
    fs.mkdirSync(APPEARANCE_DIR, { recursive: true })
    const filename = `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.${ext}`
    fs.writeFileSync(path.join(APPEARANCE_DIR, filename), buf)
    res.json({ ok: true, kind, ext, bytes: buf.length, url: `/api/appearance/media/${filename}` })
  } catch (err) {
    res.status(500).json({ error: err?.message || 'Could not save the background file.' })
  }
})

// VSIX installs carry a base64 archive and need a larger body than normal API
// calls. Mounted before the global JSON parser; the manager enforces its own
// 24 MB decoded cap and ZIP validation.
app.post('/api/extensions/install', express.json({ limit: '92mb' }), (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const result = installExtension({ filename: body.filename, dataBase64: body.dataBase64 })
    res.json(result)
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Could not install the extension.' })
  }
})

app.use(express.json({ limit: '6mb' }))

const browserManager = new BrowserManager({ getConfig: loadConfig })
const runtime = createAgentRuntime({
  getConfig: loadConfig,
  setApprovalMode: (mode) => saveConfig({ approvalMode: mode }),
  browserManager,
})
const stateClients = new Set()
browserManager.setOnState((state) => {
  runtime.broadcast('browser_state', { state })
  for (const client of stateClients) {
    try { client.write(`data: ${JSON.stringify({ type: 'browser_state', state })}\n\n`) } catch {}
  }
})

// Automations read the same config the window uses but carry their own saved
// workspace/model per run. The scheduler is process-wide and unref'd, so it
// never keeps a shutting-down server alive.
configureAutomations({ runtime, getConfig: loadConfig })
startAutomationScheduler()

// Phone and web access: off until the person turns it on in Settings.
const link = createLink({
  actions: createLinkActions({
    runtime, getConfig: loadConfig, listSessions, getSession, createSession, saveSession, version: VERSION,
    isScratch: isScratchWorkspace, scratchDir: threadScratchDir,
    onChange: (sessionId) => {
      for (const client of stateClients) {
        try { client.write(`data: ${JSON.stringify({ type: 'sessions_changed', sessionId })}\n\n`) } catch {}
      }
    },
  }),
  onLinked: (name) => sendDesktopNotification({ title: 'New device linked', body: `${name} can now use MUGEN on this computer. Remove it in Settings, Phone & web.` }),
})

app.get('/api/link', (req, res) => { res.json(link.status()) })
app.post('/api/link', (req, res) => { res.json(link.setOn(req.body?.on === true)) })
app.post('/api/link/pair', asyncRoute(async (req, res) => { res.json(await link.pair()) }))
app.delete('/api/link/pair', (req, res) => { res.json(link.cancelPair()) })
app.delete('/api/link/devices/:id', (req, res) => { res.json(link.remove(req.params.id)) })

app.get('/api/state/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  res.write(`data: ${JSON.stringify({ type: 'browser_state', state: browserManager.getState() })}\n\n`)
  stateClients.add(res)
  const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 15000)
  res.on('close', () => {
    clearInterval(ping)
    stateClients.delete(res)
  })
})

/* ------------------------- Workspace file watching ------------------------- */

const fsClients = new Set()
let fsWatcher = null
let fsWatchedDir = ''
let fsPending = new Set()
let fsTimer = null
const FS_IGNORE = /(^|[\\/])(node_modules|\.git|\.mugen|dist|build|\.next|\.venv|venv|__pycache__|target)([\\/]|$)/i

function broadcastFs(paths) {
  if (!paths.length) return
  const payload = `data: ${JSON.stringify({ type: 'fs_changed', paths, at: Date.now() })}\n\n`
  for (const client of fsClients) {
    try { client.write(payload) } catch {}
  }
}

function watchWorkspace(dir) {
  const abs = path.resolve(String(dir || '.'))
  if (fsWatcher && fsWatchedDir === abs) return
  try { fsWatcher?.close() } catch {}
  fsWatcher = null
  fsWatchedDir = abs
  const onChange = (_event, filename) => {
    const rel = String(filename || '').replace(/\\/g, '/')
    if (rel && FS_IGNORE.test(rel)) return
    fsPending.add(rel || '.')
    if (fsTimer) return
    fsTimer = setTimeout(() => {
      const paths = [...fsPending]
      fsPending = new Set()
      fsTimer = null
      broadcastFs(paths)
    }, 280)
    fsTimer.unref?.()
  }
  try {
    fsWatcher = fs.watch(abs, { recursive: true, persistent: false }, onChange)
    fsWatcher.on('error', () => { try { fsWatcher?.close() } catch {} ; fsWatcher = null })
  } catch {
    // Recursive watch is unavailable on some platforms; the manual refresh and
    // post-run event still keep the tree current there.
    fsWatcher = null
  }
}

app.get('/api/fs/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  fsClients.add(res)
  const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 20000)
  res.on('close', () => {
    clearInterval(ping)
    fsClients.delete(res)
  })
})

watchWorkspace(loadConfig().workspace)

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
}

/** Public origin of this server, used to build OAuth redirect URIs. */
function requestOrigin(req) {
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
  const host = forwardedHost || req.headers.host || `${HOST}:${PORT}`
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
  const proto = forwardedProto || (req.secure ? 'https' : 'http')
  return `${proto}://${host}`
}

/** Open a URL in the user's default browser. Never via a shell string. */
function openExternalUrl(url) {
  try {
    const spec = process.platform === 'win32'
      ? { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] }
      : process.platform === 'darwin'
        ? { cmd: 'open', args: [url] }
        : { cmd: 'xdg-open', args: [url] }
    const child = spawn(spec.cmd, spec.args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function oauthResultPage(ok, title, message) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · MUGEN</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#000; color:#fff;
    font-family: 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif; }
  main { width:min(440px, calc(100vw - 48px)); border:1px solid #222; border-radius:16px; padding:28px 28px 24px; background:#080808; }
  .mark { width:34px; height:34px; border-radius:9px; border:1px solid #333; display:grid; place-items:center; font-weight:700; letter-spacing:-0.04em; }
  h1 { font-size:18px; margin:18px 0 8px; font-weight:600; letter-spacing:-0.01em; }
  p { margin:0; color:#a8a8a8; font-size:13px; line-height:1.6; overflow-wrap:anywhere; }
  .state { margin-top:18px; font-family: ui-monospace, Consolas, monospace; font-size:11px; color:#6e6e6e; }
  button { margin-top:20px; height:34px; padding:0 14px; border-radius:9px; border:1px solid #333; background:#111; color:#fff; font:inherit; font-size:12.5px; cursor:pointer; }
  button:hover { background:#191919; }
</style></head>
<body><main>
  <div class="mark">M</div>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  <div class="state">${ok ? 'connected' : 'not connected'} · MUGEN</div>
  <button onclick="window.close()">Close this tab</button>
</main></body></html>`
}

/* ------------------------------ Integrations ------------------------------ */

/**
 * Open an http(s) URL in the system browser. The desktop shell has no JS
 * bridge, and a target=_blank anchor inside a WebView is not guaranteed to
 * reach the navigation handler, so the server does the launch.
 */
app.post('/api/open-url', (req, res) => {
  const raw = String(req.body?.url || '').trim()
  let url
  try {
    url = new URL(raw)
  } catch {
    res.status(400).json({ error: 'A valid http(s) URL is required.' })
    return
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    res.status(400).json({ error: 'Only http and https URLs can be opened.' })
    return
  }
  const opened = openExternalUrl(url.toString())
  res.json({ ok: opened, opened, url: url.toString() })
})

app.get('/api/integrations', (req, res) => {
  res.json(listIntegrations({ connectedOnly: req.query.connected === '1' }))
})

app.post('/api/integrations/custom', (req, res) => {
  res.json(addCustomIntegration(req.body || {}))
})

app.delete('/api/integrations/custom/:id', (req, res) => {
  res.json(deleteCustomIntegration(req.params.id))
})

app.post('/api/integrations/:id/connect', asyncRoute(async (req, res) => {
  const integration = await connectIntegration(req.params.id, req.body && typeof req.body === 'object' ? req.body : {})
  res.json({ integration })
}))

app.post('/api/integrations/:id/test', asyncRoute(async (req, res) => {
  res.json(await testIntegration(req.params.id))
}))

app.delete('/api/integrations/:id', (req, res) => {
  res.json(disconnectIntegration(req.params.id))
})

app.post('/api/integrations/:id/actions/:actionId', asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const params = body.params && typeof body.params === 'object' ? body.params : body
  res.json(await runIntegrationAction(req.params.id, req.params.actionId, params))
}))

app.post('/api/integrations/:id/oauth/start', asyncRoute(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const started = beginOAuth(req.params.id, {
    clientId: body.clientId,
    clientSecret: body.clientSecret,
    origin: String(body.origin || requestOrigin(req)),
  })
  const opened = body.open === true ? openExternalUrl(started.url) : false
  res.json({ ...started, opened })
}))

app.get('/api/integrations/:id/oauth/callback', asyncRoute(async (req, res) => {
  const id = req.params.id
  try {
    const result = await completeOAuth(id, {
      code: req.query.code,
      state: req.query.state,
      origin: requestOrigin(req),
    })
    for (const client of stateClients) {
      try { client.write(`data: ${JSON.stringify({ type: 'integration', integrationId: id, connected: true })}\n\n`) } catch {}
    }
    const name = result.integration?.name || id
    const account = result.integration?.account?.name || result.integration?.account?.email || ''
    const warning = result.warning ? ` The provider accepted the token but the identity check failed: ${result.warning}` : ''
    res.type('html').send(oauthResultPage(true, `${name} connected`, `${account ? `Connected as ${account}. ` : ''}Return to MUGEN; the integration is ready to use.${warning}`))
  } catch (err) {
    res.status(err.status && err.status < 500 ? err.status : 400)
      .type('html')
      .send(oauthResultPage(false, 'Connection failed', err.message || String(err)))
  }
}))

/* ------------------------------- Automations ------------------------------ */

app.get('/api/automations', (req, res) => {
  res.json(listAutomations())
})

app.get('/api/automations/stream', (req, res) => {
  subscribeAutomationEvents(req, res)
})

app.post('/api/automations', (req, res) => {
  const automation = createAutomation(req.body && typeof req.body === 'object' ? req.body : {})
  res.status(201).json({ automation })
})

app.get('/api/automations/:id', (req, res) => {
  res.json({ automation: getAutomation(req.params.id) })
})

app.patch('/api/automations/:id', (req, res) => {
  const automation = updateAutomation(req.params.id, req.body && typeof req.body === 'object' ? req.body : {})
  res.json({ automation })
})

app.delete('/api/automations/:id', (req, res) => {
  res.json(deleteAutomation(req.params.id))
})

app.post('/api/automations/:id/run', (req, res) => {
  const trigger = req.body?.trigger === 'schedule' ? 'schedule' : 'manual'
  const result = runAutomation(req.params.id, { trigger })
  res.status(202).json(result)
})

app.post('/api/automations/:id/abort', (req, res) => {
  res.json(abortAutomation(req.params.id))
})

/* --------------------------------- Files ---------------------------------- */

function providerCatalog() {
  return Object.values(PROVIDERS).map((p) => ({
    id: p.id, label: p.label, tagline: p.tagline, baseUrl: p.baseUrl, defaultModel: p.defaultModel,
    needsKey: p.needsKey, unlimited: p.unlimited, hint: p.hint,
    free: Boolean(p.free), online: Boolean(p.online), freeTier: Boolean(p.freeTier), cli: Boolean(p.cli),
  }))
}

// Lightweight view of the provider itself, without burning a real completion:
// is the base URL reachable and what models does it advertise?
async function probeProvider(baseUrl, apiKey, timeoutMs = 3500) {
  if (!baseUrl) return { reachable: false, models: 0, latencyMs: null, error: 'No base URL configured.' }
  const url = `${String(baseUrl).replace(/\/+$/, '')}${String(baseUrl).endsWith('/chat/completions') ? '' : '/models'}`
  const started = Date.now()
  try {
    const headers = { Accept: 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    const latencyMs = Date.now() - started
    if (!res.ok) return { reachable: res.status < 500, models: 0, latencyMs, status: res.status, error: res.status === 401 ? 'Key rejected (401)' : res.status === 429 ? 'Rate limited (429)' : `HTTP ${res.status}` }
    let models = 0
    try { const j = await res.json(); models = Array.isArray(j?.data) ? j.data.length : Array.isArray(j?.models) ? j.models.length : 0 } catch {}
    return { reachable: true, models, latencyMs }
  } catch (err) {
    return { reachable: false, models: 0, latencyMs: Date.now() - started, error: err?.name === 'TimeoutError' ? 'Timed out' : (err?.cause?.code || 'Unreachable') }
  }
}

/* ------------------------------- Core state ------------------------------- */

app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'mugen', version: VERSION, home: MUGEN_HOME, platform: process.platform })
})

/* -------------------------------- Sidebar media --------------------------- */

app.get('/api/media/music/search', asyncRoute(async (req, res) => {
  const songs = await searchMusic(req.query.q)
  res.json({ songs })
}))

app.get('/api/media/music/trending', asyncRoute(async (req, res) => {
  const songs = await musicTrending()
  res.json({ songs })
}))

app.get('/api/media/music/suggestions', asyncRoute(async (req, res) => {
  const songs = await musicSuggestions(req.query.id)
  res.json({ songs })
}))

app.get('/api/media/audio', (req, res) => proxyAudio(req.query.url, req, res))

app.get('/api/media/tmdb/search', asyncRoute(async (req, res) => {
  const results = await searchTmdb(req.query.q)
  res.json({ results })
}))

app.get('/api/media/tmdb/suggestions', asyncRoute(async (req, res) => {
  const results = await tmdbSuggestions(req.query.filter)
  res.json({ results })
}))

app.get('/api/media/tmdb/tv/:id', asyncRoute(async (req, res) => {
  const tv = await tmdbTvDetails(req.params.id)
  res.json({ tv })
}))

app.get('/api/media/tmdb/tv/:id/season/:season', asyncRoute(async (req, res) => {
  const season = await tmdbTvSeason(req.params.id, req.params.season)
  res.json({ season })
}))

app.get('/api/media/anime/search', asyncRoute(async (req, res) => {
  const results = await searchAnime(req.query.q)
  res.json({ results })
}))

app.get('/api/media/embed', (req, res) => {
  const url = vidriftEmbedUrl({
    kind: String(req.query.kind || ''),
    tmdbId: req.query.tmdbId,
    anilistId: req.query.anilistId,
    season: req.query.season,
    episode: req.query.episode,
  })
  if (!url) { res.status(400).json({ error: 'Unknown media kind.' }); return }
  res.json({ url })
})

/* ---- Vidrift embed proxy (first-party ad-free player, local media proxy) --- */

for (const shell of ['embed', 'embed2']) {
  const base = `/api/media/vidrift/${shell}`
  const sendEmbed = (subpath) => asyncRoute(async (req, res) => {
    const html = await vidriftEmbedPage(subpath(req))
    // The player runs third-party code from this address: it may reach the
    // media proxy and the internet, never the rest of MUGEN's API.
    res.setHeader('Content-Security-Policy', [
      `connect-src ${requestOrigin(req)}/api/media/vidrift/ https: data: blob:`,
      'frame-src https: data: blob:', 'worker-src blob: data:', "form-action 'none'",
    ].join('; '))
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.send(html)
  })
  app.get(`${base}/movie/:id`, sendEmbed((req) => `${shell}/movie/${req.params.id}`))
  app.get(`${base}/tv/:id/:season/:episode`, sendEmbed((req) => `${shell}/tv/${req.params.id}/${req.params.season}/${req.params.episode}`))
  app.get(`${base}/anilist/:id/:episode`, sendEmbed((req) => `${shell}/anilist/${req.params.id}/${req.params.episode}`))
}

app.all('/api/media/vidrift/fetch', asyncRoute(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.status(204).end(); return }
  const result = await vidriftProxyFetch(req.query.url, req.headers.range)
  res.status(result.status || 200)
  for (const [name, value] of Object.entries(result.headers || {})) res.setHeader(name, value)
  // Proxied content is data for the player and must never run as a page here.
  res.setHeader('Content-Security-Policy', 'sandbox')
  if (result.text !== undefined) { res.send(result.text); return }
  if (result.body) {
    const stream = Readable.fromWeb(result.body)
    stream.on('error', () => { try { res.end() } catch { /* ignore */ } })
    res.on('close', () => { try { stream.destroy() } catch { /* ignore */ } })
    stream.pipe(res)
    return
  }
  res.end()
}))

/* ------------------------------ GitHub updater ----------------------------- */

app.get('/api/update/status', (req, res) => {
  res.json(getUpdateStatus())
})

app.post('/api/update/check', asyncRoute(async (req, res) => {
  res.json(await checkForUpdate())
}))

// Restart into an installed update: exit code 75 tells the launcher to start the server again.
app.post('/api/update/restart', (req, res) => {
  if (process.env.MUGEN_SUPERVISED !== '1') {
    res.json({ ok: false, reason: 'This server was not started by the MUGEN launcher; close MUGEN and open it again.' })
    return
  }
  res.json({ ok: true })
  setTimeout(() => process.exit(75), 300)
})

app.post('/api/update/apply', (req, res) => {
  res.json(applyUpdate())
})

app.get('/api/state', (req, res) => {
  const cfg = loadConfig()
  res.json({
    config: publicConfig(cfg),
    configured: isConfigured(cfg),
    providers: providerCatalog(),
    sessions: listSessions(),
    browser: browserManager.getState(),
    version: VERSION,
    platform: process.platform,
    arch: process.arch,
    home: MUGEN_HOME,
  })
})

/* ----------------------------- Agent meta ----------------------------- */

const THINKING_LEVELS = [
  { id: 'off', label: 'Default', blurb: 'Act immediately; no visible deliberation' },
  { id: 'low', label: 'Low', blurb: 'Take the obvious path and check the result' },
  { id: 'medium', label: 'Medium', blurb: 'Balanced: one step ahead, verify assumptions' },
  { id: 'high', label: 'High', blurb: 'Weigh alternatives and edge cases before acting' },
  { id: 'max', label: 'Max', blurb: 'Map options, failure modes and blast radius first' },
]

/** Everything the composer and settings panels need to render agent controls. */
app.get('/api/agent/meta', (req, res) => {
  const cfg = loadConfig()
  res.json({
    modes: publicModes(),
    thinking: THINKING_LEVELS,
    skills: listSkills(cfg.workspace),
    agents: publicAgents(cfg.customAgents),
    defaults: {
      agentMode: cfg.agentMode || DEFAULT_MODE,
      agent: cfg.agent || 'default',
      thinkingLevel: cfg.thinkingLevel || 'medium',
      skills: Array.isArray(cfg.skills) ? cfg.skills : [],
    },
  })
})

/**
 * Prompt intake: rewrite the request into a testable brief, draft a plan and
 * pick the questions that actually change the result. Local and deterministic,
 * so it is instant and works on every lane.
 */
app.post('/api/intake', asyncRoute(async (req, res) => {
  const text = String(req.body?.text || '')
  const mode = String(req.body?.mode || loadConfig().agentMode || DEFAULT_MODE)
  res.json(await buildSmartIntake({ text, mode, config: loadConfig() }))
}))

app.post('/api/intake/compose', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  res.json({
    message: composeIntakeMessage({
      brief: body.brief,
      plan: body.plan,
      questions: body.questions,
      answers: body.answers,
      original: body.original,
    }),
  })
})

/* -------------------------------- Skills -------------------------------- */

app.get('/api/skills', (req, res) => {
  res.json({ skills: listSkills(loadConfig().workspace) })
})

app.post('/api/skills', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const skill = saveSkill({ id: body.id, name: body.name, blurb: body.blurb, instructions: body.instructions })
    res.status(201).json({ skill, skills: listSkills(loadConfig().workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/skills/import', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const imported = importMarkdownSkills(body.files)
    res.status(201).json({ imported, skills: listSkills(loadConfig().workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.delete('/api/skills/:id', (req, res) => {
  try {
    deleteSkill(req.params.id)
    const cfg = loadConfig()
    if (Array.isArray(cfg.skills) && cfg.skills.includes(req.params.id)) {
      saveConfig({ skills: cfg.skills.filter((id) => id !== req.params.id) })
    }
    res.json({ ok: true, skills: listSkills(cfg.workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

/* ---------------------------------- MCP --------------------------------- */

app.get('/api/mcp', (req, res) => {
  res.json({ servers: listMcpServers(loadConfig().workspace) })
})

app.post('/api/mcp', (req, res) => {
  try {
    const server = saveMcpServer(req.body || {})
    res.status(201).json({ server, servers: listMcpServers(loadConfig().workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/mcp/import', (req, res) => {
  try {
    const imported = importMcpJson(req.body?.json)
    res.status(201).json({ imported, servers: listMcpServers(loadConfig().workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/mcp/:id/test', async (req, res) => {
  try {
    const result = await testMcpServer(req.params.id, loadConfig().workspace)
    res.json({ ...result, servers: listMcpServers(loadConfig().workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.delete('/api/mcp/:id', (req, res) => {
  try {
    deleteMcpServer(req.params.id)
    res.json({ ok: true, servers: listMcpServers(loadConfig().workspace) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

/* -------------------------------- Agents -------------------------------- */

function slugId(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

app.get('/api/agents', (req, res) => {
  const cfg = loadConfig()
  res.json({ agents: publicAgents(cfg.customAgents), custom: cfg.customAgents || [] })
})

app.post('/api/agents', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const name = String(body.name || '').trim().slice(0, 60)
  const instructions = String(body.instructions || '').trim().slice(0, 6000)
  if (!name) { res.status(400).json({ error: 'An agent needs a name.' }); return }
  if (instructions.length < 20) { res.status(400).json({ error: 'An agent needs instructions (at least 20 characters).' }); return }
  const id = slugId(body.id || name)
  if (!id) { res.status(400).json({ error: 'That name has no usable letters or digits. Pick another.' }); return }
  if (isBuiltinAgent(id)) { res.status(400).json({ error: `"${id}" is a built-in agent id. Pick another name.` }); return }
  const cfg = loadConfig()
  const entry = {
    id,
    name,
    role: String(body.role || 'Specialist').trim().slice(0, 60) || 'Specialist',
    blurb: String(body.blurb || '').trim().slice(0, 160) || 'Custom specialist',
    instructions,
  }
  const customAgents = [...(cfg.customAgents || []).filter((a) => a.id !== id), entry].slice(-20)
  const next = saveConfig({ customAgents })
  res.status(201).json({ agent: entry, agents: publicAgents(next.customAgents), config: publicConfig(next) })
})

app.delete('/api/agents/:id', (req, res) => {
  const cfg = loadConfig()
  const id = req.params.id
  if (isBuiltinAgent(id)) { res.status(400).json({ error: 'Built-in agents cannot be deleted.' }); return }
  const customAgents = (cfg.customAgents || []).filter((a) => a.id !== id)
  if (customAgents.length === (cfg.customAgents || []).length) { res.status(404).json({ error: 'Agent not found.' }); return }
  const patch = { customAgents }
  if (cfg.agent === id) patch.agent = 'default'
  const next = saveConfig(patch)
  res.json({ ok: true, agents: publicAgents(next.customAgents), config: publicConfig(next) })
})

app.post('/api/providers/custom', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const { entry, config } = saveCustomProvider(body)
    res.status(201).json({ provider: entry, config: publicConfig(config), configured: isConfigured(config) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/providers/custom/:id/use', (req, res) => {
  try {
    const config = activateCustomProvider(req.params.id)
    res.json({ config: publicConfig(config), configured: isConfigured(config) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.delete('/api/providers/custom/:id', (req, res) => {
  try {
    const config = deleteCustomProvider(req.params.id)
    res.json({ config: publicConfig(config), configured: isConfigured(config) })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/settings', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? { ...req.body } : {}
  const current = loadConfig()
  if (body.workspace !== undefined) {
    const ws = path.resolve(String(body.workspace || '').trim() || current.workspace)
    if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) {
      res.status(400).json({ error: `Workspace folder does not exist: ${ws}` })
      return
    }
    body.workspace = ws
  }
  if (body.provider !== undefined && body.provider !== 'custom' && !PROVIDERS[body.provider]) {
    res.status(400).json({ error: `Unknown provider: ${body.provider}` })
    return
  }
  const next = saveConfig(body)
  // An explicit model/lane/relay choice should retry immediately even if the
  // OpenCode free lane was cooling down from an earlier 429.
  const laneChange = ['provider', 'model', 'mugenModel', 'cfRelayEnabled', 'cfRelayUrls', 'cfRelayKey', 'cfRelayDirectFallback']
    .some((k) => body[k] !== undefined)
  if (laneChange) {
    clearOpenCodeCooldown()
    resetMugenCatalogCache()
    providerStatusCache = { at: 0, value: null }
  }
  if (body.discordRpc !== undefined || body.discordClientId !== undefined) {
    discordRpc.configure({ enabled: next.discordRpc !== false, clientId: next.discordClientId })
  }
  if (body.model !== undefined || body.provider !== undefined || body.instantReply !== undefined) {
    updateDiscordPresence(next)
  }
  res.json({ config: publicConfig(next), configured: isConfigured(next) })
})

/* --------------------------- Desktop notifications ----------------------- */

app.post('/api/notify', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const result = sendDesktopNotification({
    title: body.title,
    body: body.body,
    kind: body.kind === 'error' ? 'error' : 'done',
  })
  res.json(result)
})

/* --------------------------------- Speech -------------------------------- */

app.post('/api/speech/tts', async (req, res) => {
  try {
    const out = await synthesizeSpeech({ text: req.body?.text, lang: req.body?.lang })
    res.json(out)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not create speech.' })
  }
})

// Live voice: streams MP3 as it is synthesized so Meg starts talking instantly.
app.get('/api/speech/stream', async (req, res) => {
  const text = String(req.query?.text || '').replace(/\s+/g, ' ').trim().slice(0, 1200)
  if (!text) { res.status(400).end(); return }
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
  const lang = String(req.query?.lang || '') || detectTextLang(text)
  const settings = loadVoiceSettings()
  let done = false
  if (settings.apiKey) {
    // Real human voice first; on any refusal fall back to the free Edge voice.
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    try { done = (await streamEleven({ text, out: res, lang, settings, signal: ac.signal })) > 0 } catch (err) {
      if (!ac.signal.aborted) console.warn('[meg voice] ElevenLabs failed, using Edge:', String(err?.message || err).slice(0, 160))
    }
  }
  if (!done) {
    try { await streamNeural({ text, lang, out: res }) } catch {}
  }
  try { res.end() } catch {}
})

app.get('/api/meg/voice', (req, res) => { res.json(publicVoiceSettings()) })
app.post('/api/meg/voice', async (req, res) => {
  try {
    const patch = req.body || {}
    if (typeof patch.apiKey === 'string' && patch.apiKey.trim() && !patch.apiKey.includes('•')) {
      await listElevenVoices(patch.apiKey.trim()) // validate before saving
    }
    res.json(publicVoiceSettings(saveVoiceSettings(patch)))
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not save the voice settings.' })
  }
})
app.get('/api/meg/voice/voices', async (req, res) => {
  try { res.json({ voices: await listElevenVoices() }) } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not load voices.' })
  }
})

app.post('/api/speech/transcribe', async (req, res) => {
  try {
    const out = await transcribeSpeech({ wavBase64: req.body?.wavBase64, lang: req.body?.lang })
    res.json(out)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not transcribe speech.' })
  }
})

app.get('/api/speech/voices', async (req, res) => {
  try {
    res.json({ voices: await listSpeechVoices() })
  } catch {
    res.json({ voices: [] })
  }
})

/* ------------------------------ Extensions ------------------------------ */

app.get('/api/extensions', (req, res) => {
  try {
    res.json({ extensions: listExtensions(), prebuilt: listPrebuiltExtensions() })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not list extensions.' })
  }
})

app.post('/api/extensions/prebuilt/:id/install', (req, res) => {
  try {
    const result = installPrebuiltExtension(req.params.id)
    res.json({ ...result, prebuilt: listPrebuiltExtensions() })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not install prebuilt extension.' })
  }
})

app.get('/api/extensions/search', async (req, res) => {
  try {
    const items = await searchMarketplaceExtensions(String(req.query.q || ''))
    res.json({ results: items })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Marketplace search failed.' })
  }
})

app.post('/api/extensions/install-url', async (req, res) => {
  try {
    const result = await installExtensionFromUrl(req.body?.url, req.body?.id)
    res.json({ ...result, prebuilt: listPrebuiltExtensions() })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not install extension from marketplace.' })
  }
})

// Rebuilds the rich metadata list from installed extension folders.
app.post('/api/extensions/:id/activate', (req, res) => {
  try {
    const extensions = listExtensions()
    const found = extensions.find((e) => e.id === req.params.id)
    if (!found) { res.status(404).json({ error: 'Extension is not installed.' }); return }
    res.json({ extension: found, extensions })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not load the extension.' })
  }
})

app.post('/api/extensions/:id/enabled', (req, res) => {
  try {
    const enabled = Boolean(req.body?.enabled)
    res.json(setExtensionEnabled(req.params.id, enabled))
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not update the extension.' })
  }
})

app.delete('/api/extensions/:id', (req, res) => {
  try {
    res.json(uninstallExtension(req.params.id))
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Could not remove the extension.' })
  }
})

app.post('/api/models', asyncRoute(async (req, res) => {
  const current = loadConfig()
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const cfg = {
    ...current,
    provider: body.provider ?? current.provider,
    baseUrl: body.baseUrl ?? current.baseUrl,
    model: body.model ?? current.model,
  }
  // An empty or masked key means "use the stored key for this provider"; only
  // an explicit new key replaces it, and switching provider clears it unless
  // a new key is supplied in the same request.
  if (typeof body.apiKey === 'string' && body.apiKey.trim() && !body.apiKey.includes('•')) cfg.apiKey = body.apiKey.trim()
  else if (cfg.provider !== current.provider) cfg.apiKey = ''
  if (cfg.provider === 'demo') {
    res.json({ models: [{ id: 'mugen-demo', label: 'mugen-demo', contextLength: null, free: true }] })
    return
  }
  try {
    const models = await fetchModels(cfg)
    res.json({ models })
  } catch (err) {
    res.status(502).json({ error: err.message || String(err) })
  }
}))

app.get('/api/local/engines', asyncRoute(async (req, res) => {
  res.json({ engines: await detectLocalEngines() })
}))

/** Official OpenCode CLI bridge: availability + its keyless free model list. */
app.get('/api/opencode/models', asyncRoute(async (req, res) => {
  res.json(await openCodeCliStatus({ refresh: req.query.refresh === '1' }))
}))

/** Unified MUGEN catalog: OpenCode CLI + Kilo Code free models merged into one list. */
app.get('/api/mugen/models', asyncRoute(async (req, res) => {
  res.json(await buildMugenCatalog({ refresh: req.query.refresh === '1' }))
}))

/** Cloudflare relay for OpenCode CLI inference: runtime status + Worker health probe. */
app.get('/api/cloudflare/status', (req, res) => {
  const cfg = loadConfig()
  res.json(cloudflareStatus(cfg, { port: PORT }))
})

app.post('/api/cloudflare/test', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const urls = body.urls !== undefined ? normalizeRelayUrls(body.urls) : normalizeRelayUrls(cfg.cfRelayUrls)
  // A new plaintext key in the request overrides the stored key for this probe;
  // omitted, empty or masked values fall back to the stored key.
  const key = typeof body.key === 'string' && body.key.trim() && !body.key.includes('•')
    ? body.key.trim()
    : String(cfg.cfRelayKey || '')
  const probe = await probeCloudflareRelay({ urls, key, timeoutMs: 8000 })
  res.json({ ...probe, enabled: Boolean(cfg.cfRelayEnabled), localRelayUrl: localRelayBaseUrl(PORT) })
}))

app.get('/api/free/models', asyncRoute(async (req, res) => {
  res.json(await fetchFreeModels({ refresh: req.query.refresh === '1' }))
}))

/** The exact ordered route chain the next request will use (keys stripped). */
app.get('/api/route', (req, res) => {
  const cfg = loadConfig()
  const entry = resolveMugenEntry(cfg)
  const plan = buildRoutePlan(cfg).map((r, i) => ({
    index: i,
    provider: r.provider,
    label: r.label || PROVIDERS[r.provider]?.label || r.provider,
    model: r.model,
    mugenModel: r.mugenModel || '',
    baseUrl: r.provider === 'mugen-free' ? undefined : r.baseUrl,
    fallback: r.fallback,
    isPrimary: i === 0,
  }))
  const cooldown = openCodeCooldown()
  res.json({
    autoFallback: cfg.autoFallback !== false,
    active: { provider: cfg.provider, model: cfg.model, mugenModel: entry?.id || cfg.mugenModel || '' },
    opencode: {
      cooling: cooldown.active,
      cooldownUntil: cooldown.until,
      cooldownRemainingMs: cooldown.remainingMs,
      cooldownMinutes: cooldown.remainingMinutes,
    },
    chain: plan,
  })
})

let providerStatusCache = { at: 0, value: null }
const PROVIDER_STATUS_TTL_MS = 12_000

/** Live availability of the active provider, backup providers and local engines. */
app.get('/api/providers/status', asyncRoute(async (req, res) => {
  if (req.query.refresh !== '1' && providerStatusCache.value && Date.now() - providerStatusCache.at < PROVIDER_STATUS_TTL_MS) {
    res.json(providerStatusCache.value)
    return
  }
  const cfg = loadConfig()
  const primaryPromise = cfg.provider === 'demo'
    ? Promise.resolve({ reachable: true, models: 1, latencyMs: 0, demo: true })
    : cfg.provider === 'opencode-cli'
      ? probeOpenCodeCli()
      : cfg.provider === 'mugen-free'
        ? probeProvider(cfg.baseUrl || PROVIDERS['mugen-free'].baseUrl, '')
        : probeProvider(cfg.baseUrl, cfg.apiKey)
  const backups = Object.entries(cfg.providerKeys || {})
    .filter(([pid, key]) => key && PROVIDERS[pid])
    .map(async ([pid, key]) => {
      const preset = PROVIDERS[pid]
      const probe = await probeProvider(preset.baseUrl, key)
      return { id: pid, provider: pid, label: preset.label, model: preset.defaultModel, role: 'backup', ...probe }
    })
  const localPromise = detectLocalEngines()
  const [primaryProbe, backupRows, engines] = await Promise.all([primaryPromise, Promise.all(backups), localPromise])
  const preset = PROVIDERS[cfg.provider] || PROVIDERS.custom
  const value = {
    at: Date.now(),
    primary: {
      id: 'primary', provider: cfg.provider, label: preset.label || cfg.provider, model: cfg.model, role: 'primary',
      ...primaryProbe,
    },
    backup: backupRows,
    local: engines.map((e) => ({
      id: e.id, provider: e.provider, label: e.label, baseUrl: e.baseUrl, reachable: true,
      models: e.models.length, localModels: e.models.slice(0, 6).map((m) => m.id), latencyMs: null, role: 'local',
    })),
  }
  providerStatusCache = { at: Date.now(), value }
  res.json(value)
}))

/* -------------------------------- Sessions -------------------------------- */

app.get('/api/sessions', (req, res) => {
  res.json({ sessions: listSessions() })
})

/**
 * Point the app at another no-project folder (one thread's scratch folder).
 * Lighter than a project switch: the browser and project apps stay as they are.
 */
function switchScratchWorkspace(dir) {
  const cfg = loadConfig()
  if (path.resolve(cfg.workspace || '') === path.resolve(dir)) return cfg
  fs.mkdirSync(dir, { recursive: true })
  const next = saveConfig({ workspace: dir })
  invalidateIndex(cfg.workspace)
  invalidateIndex(dir)
  watchWorkspace(dir)
  return next
}

app.post('/api/sessions', (req, res) => {
  const cfg = loadConfig()
  const session = createSession({ workspace: cfg.workspace, title: (req.body?.title || 'New thread').slice(0, 80) })
  // No project open: the new thread starts in its own empty folder.
  let config = null
  if (isScratchWorkspace(cfg.workspace)) {
    session.workspace = threadScratchDir(session.id)
    saveSession(session)
    config = publicConfig(switchScratchWorkspace(session.workspace))
  }
  res.status(201).json({ session: { ...session, activeRun: null }, config })
})

app.get('/api/sessions/:id', (req, res) => {
  const session = getSession(req.params.id)
  if (!session) { res.status(404).json({ error: 'Thread not found.' }); return }
  // In no-project mode, opening a thread opens that thread's own folder.
  const cur = loadConfig()
  if (isScratchWorkspace(cur.workspace) && isScratchWorkspace(session.workspace)) {
    try { switchScratchWorkspace(session.workspace) } catch {}
  }
  res.json({
    ...session,
    activeRun: runtime.getActiveRunForSession(session.id),
    config: publicConfig(loadConfig()),
  })
})

app.patch('/api/sessions/:id', (req, res) => {
  const session = getSession(req.params.id)
  if (!session) { res.status(404).json({ error: 'Thread not found.' }); return }
  const title = String(req.body?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  let changed = false
  if (title) { session.title = title; changed = true }
  if (typeof req.body?.pinned === 'boolean') { session.pinned = req.body.pinned; changed = true }
  if (changed) saveSession(session)
  res.json({ ok: true, title: session.title, pinned: Boolean(session.pinned) })
})

app.delete('/api/sessions/:id', (req, res) => {
  const active = runtime.getActiveRunForSession(req.params.id)
  if (active) runtime.abortRun(active.id)
  const removed = deleteSession(req.params.id)
  res.json({ ok: true, removed })
})

app.post('/api/sessions/:id/messages', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    const result = runtime.startRun(req.params.id, body.text, {
      agentMode: body.agentMode,
      agent: body.agent,
      thinkingLevel: body.thinkingLevel,
      skills: body.skills,
      approvalMode: body.approvalMode,
      narration: body.narration,
      instantReply: body.instantReply,
      directive: body.directive,
    })
    res.status(202).json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/sessions/:id/todos', (req, res) => {
  const session = getSession(req.params.id)
  if (!session) { res.status(404).json({ error: 'Thread not found.' }); return }
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  if (body.action === 'clear') {
    session.todos = []
  } else if (Array.isArray(body.todos)) {
    session.todos = body.todos
      .slice(0, 40)
      .map((t) => ({
        content: String(t?.content || '').slice(0, 300) || 'Task',
        status: ['pending', 'in_progress', 'completed'].includes(t?.status) ? t.status : 'pending',
      }))
  } else {
    res.status(400).json({ error: 'Send { action: "clear" } or { todos: [...] }.' })
    return
  }
  saveSession(session)
  res.json({ ok: true, todos: session.todos })
})

app.post('/api/sessions/:id/undo', (req, res) => {
  try {
    const restored = runtime.undoLastTurn(req.params.id)
    res.json({ ok: true, restored })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/sessions/:id/rewind', (req, res) => {
  try {
    const session = runtime.rewindSession(req.params.id, req.body?.beforeIndex)
    res.json({ session })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/sessions/:id/regenerate', (req, res) => {
  try {
    const result = runtime.regenerateRun(req.params.id, { beforeIndex: req.body?.beforeIndex })
    res.status(202).json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/sessions/:id/resume', (req, res) => {
  try {
    const result = runtime.resumeInterrupted(req.params.id)
    res.status(202).json(result)
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

app.post('/api/sessions/:id/edits', (req, res) => {
  try {
    const { action, ids } = req.body || {}
    const result = runtime.reviewEdits(req.params.id, { action, ids })
    res.json({ ok: true, ...result })
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || String(err) })
  }
})

/* ---------------------------------- Runs ---------------------------------- */

app.get('/api/runs/:id/stream', (req, res) => {
  const after = req.query.after ?? req.headers['last-event-id'] ?? 0
  runtime.subscribe(req.params.id, after, req, res)
})

app.get('/api/runs/:id', (req, res) => {
  const run = runtime.getRun(req.params.id)
  if (!run) { res.status(404).json({ error: 'Run not found or expired.' }); return }
  res.json({
    id: run.id, sessionId: run.sessionId, status: run.status, baseMessageCount: run.baseMessageCount,
    events: run.events, finished: Boolean(run.finishedAt),
  })
})

app.post('/api/runs/:id/abort', (req, res) => {
  res.json({ ok: runtime.abortRun(req.params.id) })
})

app.post('/api/runs/:id/approve', (req, res) => {
  const { approvalId, approved, always } = req.body || {}
  const ok = runtime.approve(req.params.id, approvalId, Boolean(approved), { always: Boolean(always) })
  if (!ok) { res.status(409).json({ error: 'This approval request is no longer pending.' }); return }
  res.json({ ok: true })
})

/* --------------------------------- Files ---------------------------------- */

app.get('/api/fs/tree', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const rel = String(req.query.path || '.')
  const entries = await listTreeLevel(cfg.workspace, rel, 1)
  res.json({ workspace: cfg.workspace, path: relPath(cfg.workspace, resolveInWorkspace(cfg.workspace, rel)), entries })
}))

app.get('/api/fs/file', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const abs = resolveInWorkspace(cfg.workspace, String(req.query.path || ''), { mustExist: true })
  const rel = relPath(cfg.workspace, abs)
  if (isSensitiveRead(abs)) { res.status(403).json({ error: 'Reading secrets such as .env and key files is blocked.' }); return }
  const stat = fs.statSync(abs)
  if (stat.isDirectory()) { res.status(400).json({ error: 'That is a directory.' }); return }
  if (stat.size > 600_000) { res.status(413).json({ error: `File is too large to open here (${formatBytes(stat.size)}).` }); return }
  const buf = fs.readFileSync(abs)
  if (buf.includes(0)) { res.status(415).json({ error: 'Binary files cannot be shown in the text viewer.' }); return }
  res.json({ path: rel, content: buf.toString('utf8'), size: stat.size, mtimeMs: stat.mtimeMs, lines: buf.toString('utf8').split(/\r?\n/).length })
}))

/**
 * Serve a generated image for the chat's image card. Only image files inside
 * the configured workspace or MUGEN's own home (scratch threads, artifacts).
 */
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
app.get('/api/images/file', (req, res) => {
  const raw = String(req.query.path || '')
  if (!raw) { res.status(400).json({ error: 'path is required' }); return }
  const abs = path.resolve(raw)
  const mime = IMAGE_MIME[path.extname(abs).toLowerCase()]
  if (!mime) { res.status(415).json({ error: 'Not an image file.' }); return }
  const inside = (root) => {
    if (!root) return false
    const r = path.resolve(root)
    const rel = path.relative(r, abs)
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
  }
  const cfg = loadConfig()
  if (!inside(cfg.workspace) && !inside(MUGEN_HOME)) { res.status(403).json({ error: 'That file is outside the workspace.' }); return }
  let real
  try { real = fs.realpathSync(abs) } catch { res.status(404).json({ error: 'Image not found.' }); return }
  if (real !== abs && !inside(cfg.workspace) && !inside(MUGEN_HOME)) { res.status(403).json({ error: 'That file is outside the workspace.' }); return }
  const stat = fs.statSync(real)
  if (!stat.isFile() || stat.size > 25_000_000) { res.status(404).json({ error: 'Image not found.' }); return }
  res.setHeader('Content-Type', mime)
  res.setHeader('Cache-Control', 'private, max-age=3600')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  fs.createReadStream(real).pipe(res)
})

app.put('/api/fs/file', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const abs = resolveInWorkspace(cfg.workspace, String(req.body?.path || ''))
  const rel = relPath(cfg.workspace, abs)
  if (rel === '.') { res.status(400).json({ error: 'Invalid file path.' }); return }
  if (isSensitiveRead(abs)) { res.status(403).json({ error: 'Editing secret files (.env, keys, credentials) is blocked in the editor.' }); return }
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) { res.status(400).json({ error: 'That is a directory.' }); return }
  const content = String(req.body?.content ?? '')
  if (content.length > 3_000_000) { res.status(413).json({ error: 'File is too large to save here.' }); return }
  // Optimistic concurrency: if the editor sends the mtime it loaded and the file
  // changed on disk since (for example the agent edited it), refuse instead of
  // silently overwriting someone else's change.
  const forceWrite = req.body?.force === true
  if (!forceWrite && req.body?.baseMtimeMs !== undefined && req.body?.baseMtimeMs !== null && fs.existsSync(abs)) {
    const diskMtime = fs.statSync(abs).mtimeMs
    if (Math.abs(diskMtime - Number(req.body.baseMtimeMs)) > 1) {
      const current = fs.readFileSync(abs, 'utf8')
      res.status(409).json({ error: 'This file changed on disk since you opened it.', conflict: true, current, mtimeMs: diskMtime })
      return
    }
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  const back = fs.readFileSync(abs, 'utf8')
  if (back !== content) { res.status(500).json({ error: 'Save verification failed: the file on disk does not match.' }); return }
  invalidateIndex(cfg.workspace)
  res.json({ ok: true, path: rel, size: Buffer.byteLength(content), mtimeMs: fs.statSync(abs).mtimeMs, verified: true })
}))

app.post('/api/fs/mkdir', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const abs = resolveInWorkspace(cfg.workspace, String(req.body?.path || ''))
  const rel = relPath(cfg.workspace, abs)
  if (rel === '.' || !rel) { res.status(400).json({ error: 'Invalid folder path.' }); return }
  fs.mkdirSync(abs, { recursive: true })
  invalidateIndex(cfg.workspace)
  res.json({ ok: true, path: rel })
}))

app.post('/api/fs/move', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const fromAbs = resolveInWorkspace(cfg.workspace, String(req.body?.from || ''), { mustExist: true })
  const toAbs = resolveInWorkspace(cfg.workspace, String(req.body?.to || ''))
  const fromRel = relPath(cfg.workspace, fromAbs)
  const toRel = relPath(cfg.workspace, toAbs)
  if (fromRel === '.' || toRel === '.') { res.status(400).json({ error: 'Cannot move the workspace root.' }); return }
  if (/^(\.git|node_modules)([\\/]|$)/.test(fromRel) || /^(\.git|node_modules)([\\/]|$)/.test(toRel)) { res.status(403).json({ error: 'Refusing to move .git or node_modules.' }); return }
  if (fs.existsSync(toAbs)) { res.status(409).json({ error: `Destination already exists: ${toRel}` }); return }
  fs.mkdirSync(path.dirname(toAbs), { recursive: true })
  fs.renameSync(fromAbs, toAbs)
  if (!fs.existsSync(toAbs) || fs.existsSync(fromAbs)) { res.status(500).json({ error: 'Move verification failed.' }); return }
  invalidateIndex(cfg.workspace)
  res.json({ ok: true, from: fromRel, to: toRel })
}))

app.delete('/api/fs/file', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const abs = resolveInWorkspace(cfg.workspace, String(req.query.path || ''), { mustExist: true })
  const rel = relPath(cfg.workspace, abs)
  if (rel === '.' || /^(\.git|node_modules)([\\/]|$)/.test(rel)) { res.status(403).json({ error: 'That path cannot be deleted here.' }); return }
  const stat = fs.lstatSync(abs)
  if (stat.isDirectory()) {
    const recursive = req.query.recursive === '1'
    if (!recursive) { res.status(400).json({ error: 'Set recursive=1 to delete a folder.' }); return }
    // Recursive delete is needed for a VS Code-style explorer delete. The path
    // has already been resolved inside the workspace; also make sure no symlink
    // inside the tree points outside before removing it.
    const rootReal = fs.realpathSync(cfg.workspace)
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) {
          let targetReal = ''
          try { targetReal = fs.realpathSync(full) } catch { continue }
          const relReal = path.relative(rootReal, targetReal)
          if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
            throw new Error(`Refusing to delete ${rel}: it contains a link that points outside the workspace.`)
          }
        } else if (entry.isDirectory()) {
          walk(full)
        }
      }
    }
    walk(abs)
    await fs.promises.rm(abs, { recursive: true, force: false })
  } else {
    await fs.promises.unlink(abs)
  }
  if (fs.existsSync(abs)) { res.status(500).json({ error: 'Delete verification failed.' }); return }
  invalidateIndex(cfg.workspace)
  res.json({ ok: true, path: rel })
}))

/** Reveal a workspace file or folder in the operating system's file manager. */
app.post('/api/fs/reveal', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const abs = resolveInWorkspace(cfg.workspace, String(req.body?.path || '.'), { mustExist: true })
  const stat = fs.statSync(abs)
  let cmd = ''
  let args = []
  if (process.platform === 'win32') {
    cmd = 'explorer.exe'
    args = stat.isDirectory() ? [abs] : ['/select,', abs]
  } else if (process.platform === 'darwin') {
    cmd = 'open'
    args = ['-R', abs]
  } else {
    cmd = 'xdg-open'
    args = [stat.isDirectory() ? abs : path.dirname(abs)]
  }
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false })
  child.on('error', () => {})
  child.unref()
  res.json({ ok: true, path: relPath(cfg.workspace, abs) })
}))

/** Open the OS folder picker on the user's desktop (MUGEN is local-first). */
app.post('/api/fs/pick-folder', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const startDir = req.body?.start ? String(req.body.start) : cfg.workspace
  const result = await pickFolder({ startDir })
  if (result.error) { res.status(400).json({ error: result.error }); return }
  res.json({ path: result.path || null, cancelled: Boolean(result.cancelled) })
}))

/** Pure-black UI folder browser: list subdirectories & shortcuts without OS dialog. */
app.get('/api/fs/browse', (req, res) => {
  const cfg = loadConfig()
  const rawHome = os.homedir()
  const winProfileMatch = process.platform === 'win32'
    ? rawHome.match(/^([A-Za-z]:\\Users\\[^\\]+)/i)
    : null
  const envProfile = process.platform === 'win32' ? (process.env.USERPROFILE || '') : ''
  const userHome = [winProfileMatch?.[1], envProfile, os.userInfo?.()?.homedir, rawHome]
    .find((p) => p && !/[\\/]AppData[\\/]/i.test(p) && fs.existsSync(p)) || rawHome
  const defaultDir = cfg.workspace && !isScratchWorkspace(cfg.workspace) ? cfg.workspace : userHome
  const raw = req.query.path ? String(req.query.path) : defaultDir
  let current = path.resolve(raw)
  if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) {
    current = fs.existsSync(userHome) ? userHome : process.cwd()
  }
  let entries = []
  try {
    entries = fs.readdirSync(current, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('$'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      .slice(0, 200)
      .map((d) => ({ name: d.name, path: path.join(current, d.name) }))
  } catch {}
  const parent = path.dirname(current)
  const drives = []
  if (process.platform === 'win32') {
    for (const ch of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const p = `${ch}:\\`
      try { if (fs.existsSync(p)) drives.push(p) } catch {}
    }
  }
  const shortcuts = [
    { label: 'Home', path: userHome },
    { label: 'Desktop', path: path.join(userHome, 'Desktop') },
    { label: 'Documents', path: path.join(userHome, 'Documents') },
    { label: 'Downloads', path: path.join(userHome, 'Downloads') },
    { label: 'Projects', path: path.join(userHome, 'Projects') },
  ].filter((s) => fs.existsSync(s.path))
  res.json({ current, parent: parent !== current ? parent : null, entries, drives, shortcuts })
})

app.post('/api/fs/browse/mkdir', (req, res) => {
  const parent = String(req.body?.parent || '').trim()
  const name = String(req.body?.name || '').trim()
  if (!parent || !name || /[\\/:*?"<>|]/.test(name)) {
    res.status(400).json({ error: 'Invalid folder name.' })
    return
  }
  const target = path.join(path.resolve(parent), name)
  fs.mkdirSync(target, { recursive: true })
  res.status(201).json({ path: target })
})

app.get('/api/discord/status', (req, res) => {
  res.json(discordRpc.status())
})

/* ------------------------------- Project + Git ------------------------------ */

app.get('/api/project/index', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const idx = await getCachedIndex(cfg.workspace, { refresh: req.query.refresh === '1' })
  res.json({
    workspace: idx.workspace,
    indexedAt: idx.indexedAt,
    durationMs: idx.durationMs,
    truncated: idx.truncated,
    stats: idx.stats,
    manifests: idx.manifests,
    entryPoints: idx.entryPoints,
    externalPackages: idx.externalPackages,
    errors: idx.errors.slice(0, 10),
    files: idx.files.map((f) => ({ path: f.path, name: f.name, size: f.size, language: f.language, lines: f.lines || null, symbols: f.symbols || [] })),
  })
}))

/* --------------------------- Project apps + move --------------------------- */

app.get('/api/project/apps', (req, res) => {
  const cfg = loadConfig()
  res.json({
    workspace: cfg.workspace,
    apps: detectProjectApps(cfg.workspace),
    state: getProjectAppState(cfg.workspace),
  })
})

app.get('/api/project/app', (req, res) => {
  const cfg = loadConfig()
  res.json({ workspace: cfg.workspace, state: getProjectAppState(cfg.workspace) })
})

app.post('/api/project/app', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const action = String(req.body?.action || 'start')
  if (action === 'stop') {
    res.json({ workspace: cfg.workspace, state: stopProjectApp(cfg.workspace) })
    return
  }
  const state = await startProjectApp({ workspace: cfg.workspace, appId: req.body?.appId ? String(req.body.appId) : undefined })
  res.json({ workspace: cfg.workspace, state })
}))

app.post('/api/project/move', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  // Windows cannot rename a directory that still has an open watch handle.
  try { fsWatcher?.close() } catch {}
  fsWatcher = null
  fsWatchedDir = ''
  if (fsTimer) { clearTimeout(fsTimer); fsTimer = null }
  let moved
  try {
    moved = await moveProject({ from: cfg.workspace, to: req.body?.to })
  } catch (err) {
    watchWorkspace(cfg.workspace)
    throw err
  }
  try { await browserManager.close() } catch {}
  stopProjectApp(moved.from)
  const prevRecent = Array.isArray(cfg.recentWorkspaces) ? cfg.recentWorkspaces : []
  const recent = [moved.to, ...prevRecent.filter((w) => path.resolve(w) !== moved.to)].slice(0, 6)
  const next = saveConfig({ workspace: moved.to, recentWorkspaces: recent })
  invalidateIndex(moved.from)
  invalidateIndex(moved.to)
  providerStatusCache = { at: 0, value: null }
  watchWorkspace(moved.to)
  updateDiscordPresence(next)
  res.json({ ...moved, workspace: next.workspace, config: publicConfig(next) })
}))

/** Switch the active workspace. Validates the folder and closes the old browser context. */
app.post('/api/workspace', asyncRoute(async (req, res) => {
  const raw = String(req.body?.path || '').trim().replace(/^"|"$/g, '')
  if (!raw) { res.status(400).json({ error: 'Folder path is required.' }); return }
  const abs = path.resolve(raw)
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) { res.status(400).json({ error: `Folder does not exist: ${abs}` }); return }
  const cfg = loadConfig()
  const changed = path.resolve(cfg.workspace) !== abs
  if (changed) {
    try { await browserManager.close() } catch {}
    stopProjectApp(cfg.workspace)
  }
  const prevRecent = Array.isArray(cfg.recentWorkspaces) ? cfg.recentWorkspaces : []
  const recent = [abs, ...prevRecent.filter((w) => path.resolve(w) !== abs)].slice(0, 6)
  const next = saveConfig({ workspace: abs, recentWorkspaces: recent })
  updateDiscordPresence(next)
  invalidateIndex(cfg.workspace)
  invalidateIndex(abs)
  providerStatusCache = { at: 0, value: null }
  watchWorkspace(abs)
  res.json({ workspace: next.workspace, changed, config: publicConfig(next) })
}))

app.post('/api/workspace/quick', asyncRoute(async (req, res) => {
  // The current thread's own no-project folder (shared legacy folder without one).
  const session = req.body?.sessionId ? getSession(String(req.body.sessionId)) : null
  const scratchDir = session ? threadScratchDir(session.id) : path.join(MUGEN_HOME, 'scratch')
  fs.mkdirSync(scratchDir, { recursive: true })
  if (session && session.workspace !== scratchDir) { session.workspace = scratchDir; saveSession(session) }
  const cfg = loadConfig()
  const changed = path.resolve(cfg.workspace) !== path.resolve(scratchDir)
  if (changed) {
    try { await browserManager.close() } catch {}
    stopProjectApp(cfg.workspace)
  }
  const next = saveConfig({ workspace: scratchDir })
  updateDiscordPresence(next)
  invalidateIndex(cfg.workspace)
  invalidateIndex(scratchDir)
  providerStatusCache = { at: 0, value: null }
  watchWorkspace(scratchDir)
  res.json({ workspace: next.workspace, changed, quick: true, config: publicConfig(next) })
}))

app.post('/api/workspace/clone', asyncRoute(async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim()
  if (!rawUrl) { res.status(400).json({ error: 'GitHub repository URL or owner/repo is required.' }); return }
  let cloneUrl = rawUrl
  if (/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(rawUrl)) {
    cloneUrl = `https://github.com/${rawUrl}.git`
  } else {
    let parsed
    try { parsed = new URL(rawUrl) } catch { res.status(400).json({ error: 'Enter a valid GitHub URL or owner/repo.' }); return }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      res.status(400).json({ error: 'Only http(s) GitHub URLs are supported.' }); return
    }
    if (!cloneUrl.endsWith('.git')) cloneUrl = cloneUrl.replace(/\/+$/, '') + '.git'
  }
  const repoSeg = cloneUrl.split('/').filter(Boolean).pop()?.replace(/\.git$/i, '').replace(/[^a-z0-9._-]/gi, '-') || 'repo'
  const baseParent = String(req.body?.parentDir || '').trim() || path.join(REAL_HOME, 'Projects')
  const resolvedParent = path.resolve(baseParent)
  fs.mkdirSync(resolvedParent, { recursive: true })
  let target = path.join(resolvedParent, repoSeg)
  if (fs.existsSync(target)) {
    let n = 2
    while (fs.existsSync(path.join(resolvedParent, `${repoSeg}-${n}`))) n++
    target = path.join(resolvedParent, `${repoSeg}-${n}`)
  }
  const { execFile } = await import('node:child_process')
  await new Promise((resolve, reject) => {
    execFile('git', ['clone', '--depth', '1', cloneUrl, target], { timeout: 120_000, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || 'git clone failed').trim().slice(0, 400)))
      else resolve()
    })
  })
  const cfg = loadConfig()
  const changed = path.resolve(cfg.workspace) !== path.resolve(target)
  if (changed) {
    try { await browserManager.close() } catch {}
    stopProjectApp(cfg.workspace)
  }
  const prevRecent = Array.isArray(cfg.recentWorkspaces) ? cfg.recentWorkspaces : []
  const recent = [target, ...prevRecent.filter((w) => path.resolve(w) !== target)].slice(0, 6)
  const next = saveConfig({ workspace: target, recentWorkspaces: recent })
  updateDiscordPresence(next)
  invalidateIndex(cfg.workspace)
  invalidateIndex(target)
  providerStatusCache = { at: 0, value: null }
  watchWorkspace(target)
  res.json({ ok: true, workspace: next.workspace, changed, config: publicConfig(next) })
}))

app.get('/api/git/status', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const info = await gitInfo(cfg.workspace, { action: 'status' })
  res.json(info)
}))

app.post('/api/git', asyncRoute(async (req, res) => {
  const cfg = loadConfig()
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const action = String(body.action || 'status')
  if (['status', 'diff', 'log', 'branches', 'remotes'].includes(action)) {
    const info = await gitInfo(cfg.workspace, { action, maxLines: body.max_lines, staged: Boolean(body.staged), ref: body.ref, path: body.path })
    res.json(info)
    return
  }
  if (['init', 'stage', 'unstage', 'commit', 'branch'].includes(action)) {
    const result = await gitMutate(cfg.workspace, { action, message: body.message, files: body.files, name: body.name, email: body.email })
    if (!result.ok) { res.status(400).json({ error: result.output }); return }
    res.json(result)
    return
  }
  res.status(400).json({ error: `Unknown git action "${action}".` })
}))

/* --------------------------------- Browser -------------------------------- */

app.get('/api/browser/state', (req, res) => {
  res.json({ state: browserManager.getState() })
})

app.post('/api/browser/action', asyncRoute(async (req, res) => {
  const { action, ...args } = req.body || {}
  try {
    const out = await browserManager.act(String(action || 'state'), args)
    res.json(out)
  } catch (err) {
    res.status(400).json({ error: err.message || String(err), state: browserManager.getState() })
  }
}))

/* -------------------------------- Terminal -------------------------------- */

let terminalChild = null

app.post('/api/terminal/stream', (req, res) => {
  const command = String(req.body?.command || '').trim()
  if (!command) { res.status(400).json({ error: 'No command provided.' }); return }
  if (command.length > 20_000) { res.status(400).json({ error: 'Command is too long.' }); return }
  const cfg = loadConfig()
  const spec = shellSpec(command)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const send = (ev) => { try { res.write(`data: ${JSON.stringify(ev)}\n\n`) } catch {} }

  // One foreground command at a time in the workbench terminal.
  if (terminalChild) {
    try { killTree(terminalChild) } catch {}
    terminalChild = null
  }
  const child = spawn(spec.file, spec.args, {
    cwd: cfg.workspace,
    env: childEnv(),
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  terminalChild = child
  const started = Date.now()
  let closed = false
  let timedOut = false
  const onData = (buf) => send({ type: 'output', chunk: buf.toString('utf8').replace(/\r\n/g, '\n') })
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const hardTimeout = setTimeout(() => {
    timedOut = true
    try { killTree(child) } catch {}
  }, 10 * 60 * 1000)
  child.on('error', (err) => {
    if (closed) return
    closed = true
    clearTimeout(hardTimeout)
    send({ type: 'error', message: `Could not start the shell: ${err.message}` })
    res.end()
  })
  child.on('close', (code) => {
    if (closed) return
    closed = true
    clearTimeout(hardTimeout)
    if (terminalChild === child) terminalChild = null
    send({ type: 'exit', code, durationMs: Date.now() - started, timedOut })
    res.end()
  })
  // Use res 'close' (not req 'close'): for POST requests with an already-read
  // body, req emits 'close' immediately and would kill the command.
  res.on('close', () => {
    if (closed) return
    closed = true
    clearTimeout(hardTimeout)
    if (terminalChild === child) {
      try { killTree(child) } catch {}
      terminalChild = null
    }
  })
})

app.post('/api/terminal/abort', (req, res) => {
  if (terminalChild) {
    try { killTree(terminalChild) } catch {}
    terminalChild = null
    res.json({ ok: true })
  } else {
    res.json({ ok: false })
  }
})

/* -------------------------------- Artifacts ------------------------------- */

/* ----------------------------------- Meg ---------------------------------- */

/** Stable per-user id for the daily image quota (body → header → cookie → local). */
function imageUserIdFrom(req) {
  const candidates = [req.body?.userId, req.get('x-mugen-user'), req.query?.userId]
  const cookie = String(req.headers.cookie || '').match(/(?:^|;\s*)mugen_uid=([^;]+)/)
  if (cookie) {
    try { candidates.push(decodeURIComponent(cookie[1])) } catch {}
  }
  for (const raw of candidates) {
    const id = String(raw || '').trim()
    if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return id
  }
  return 'local'
}

app.get('/api/meg/image/quota', (req, res) => {
  res.json({ ok: true, quota: getImageQuota({ userId: imageUserIdFrom(req) }) })
})

app.post('/api/meg/image', async (req, res) => {
  const userId = imageUserIdFrom(req)
  const prompt = String(req.body?.prompt || req.body?.message || '').trim()
  try {
    const artifact = await generateImage({ prompt, userId, config: loadConfig() })
    res.json({ ok: true, artifact, quota: getImageQuota({ userId }) })
  } catch (err) {
    const status = err instanceof ImageGenError ? err.status : 500
    if (status >= 500 && !(err instanceof ImageGenError)) console.error('[mugen image]', err)
    res.status(status).json({
      ok: false,
      error: err?.message || String(err),
      code: err?.code || 'IMAGE_GEN_FAILED',
      quota: getImageQuota({ userId }),
    })
  }
})

app.get('/api/meg/state', (req, res) => {
  res.json({ history: loadMegHistory(), memories: loadMegMemory() })
})

app.delete('/api/meg/history', (req, res) => {
  res.json({ history: clearMegHistory() })
})

app.delete('/api/meg/history/:id', (req, res) => {
  res.json({ history: deleteMegMessage(req.params.id) })
})

app.post('/api/meg/memory', (req, res) => {
  const text = String(req.body?.text || '').trim()
  if (!text) { res.status(400).json({ error: 'Memory text is required.' }); return }
  res.json({ memories: addMegMemory(text, 'manual') })
})

app.delete('/api/meg/memory/:id', (req, res) => {
  res.json({ memories: deleteMegMemory(req.params.id) })
})

app.delete('/api/meg/memory', (req, res) => {
  res.json({ memories: clearMegMemory() })
})

app.post('/api/meg/chat', async (req, res) => {
  const message = String(req.body?.message || '').trim()
  if (!message) { res.status(400).json({ error: 'Message is empty.' }); return }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const send = (ev) => {
    try { res.write(`data: ${JSON.stringify(ev)}\n\n`) } catch {}
  }
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableEnded) ac.abort() })
  try {
    const out = await runMegTurn({
      message,
      config: loadConfig(),
      signal: ac.signal,
      editMessageId: req.body?.editMessageId || undefined,
      mode: req.body?.mode || 'chat',
      think: Boolean(req.body?.think),
      voice: Boolean(req.body?.voice),
      userId: imageUserIdFrom(req),
      attachments: Array.isArray(req.body?.attachments) ? req.body.attachments : [],
      onDelta: (text) => send({ type: 'delta', text }),
      onGenerating: (gen) => send({ type: 'generating', ...gen }),
      onArtifact: (artifact) => send({ type: 'artifact', artifact }),
      onAction: (action) => send({ type: 'action', action }),
      onMemory: (text) => send({ type: 'memory', text }),
    })
    send({ type: 'done', ...out })
  } catch (err) {
    send({ type: 'error', message: err?.message || String(err) })
  } finally {
    try { res.end() } catch {}
  }
})

app.post('/api/artifacts/upload', (req, res) => {
  const dataUrl = String(req.body?.dataUrl || '')
  const name = String(req.body?.name || 'image.png').trim()
  const m = dataUrl.match(/^data:image\/([a-z0-9+.-]+);base64,([A-Za-z0-9+/=]+)$/i)
  if (!m) { res.status(400).json({ error: 'Invalid image data.' }); return }
  const ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png'
  const buf = Buffer.from(m[2], 'base64')
  if (!buf.length || buf.length > 10 * 1024 * 1024) {
    res.status(400).json({ error: 'Image must be under 10 MB.' }); return
  }
  const saved = saveArtifact(buf, ext, 'img')
  res.json({ ok: true, name, url: saved.url, path: saved.path })
})

app.use('/api/artifacts', express.static(ARTIFACTS_DIR, {
  fallthrough: false,
  immutable: true,
  maxAge: '1d',
  setHeaders(res, filePath) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (/\.(log|txt)$/i.test(filePath)) res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  },
}))

try { fs.mkdirSync(APPEARANCE_DIR, { recursive: true }) } catch {}
app.use('/api/appearance/media', express.static(APPEARANCE_DIR, {
  fallthrough: false,
  immutable: true,
  maxAge: '30d',
  setHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Accept-Ranges', 'bytes')
  },
}))

/* ------------------------------- Static app ------------------------------- */

app.use('/api', (req, res) => {
  res.status(404).json({ error: `No such API endpoint: ${req.method} ${req.originalUrl}` })
})

if (fs.existsSync(path.join(DIST, 'index.html'))) {
  const INDEX_FILE = path.join(DIST, 'index.html')
  const LANDING_FILE = path.join(DIST, 'landing.html')
  const SITE_ROOT = /^(1|true|yes|on)$/i.test(String(process.env.MUGEN_SITE_ROOT || '').trim())
  app.use(express.static(DIST, { index: false, maxAge: '1h' }))
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const route = req.path.replace(/\/+$/, '') || '/'
    const wantsLanding = fs.existsSync(LANDING_FILE)
      && (route === '/landing' || route === '/landing.html' || (SITE_ROOT && route === '/'))
    res.sendFile(wantsLanding ? LANDING_FILE : INDEX_FILE)
  })
} else {
  app.get('/', (req, res) => {
    res.type('text/plain').send('MUGEN API is running. The web UI has not been built yet — run "npm run build" (or use "npm run dev" and open http://localhost:5173).')
  })
}

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err)
  const raw = String(err.message || err)
  // Workspace-jail and missing-file errors are client mistakes, not server faults.
  const clientError = /outside the workspace|is not found|does not exist|ENOENT|not a directory|is a directory/i.test(raw)
  const status = err.status || (err.type === 'entity.too.large' ? 413 : clientError ? 400 : 500)
  const message = status === 500 ? `Internal error: ${truncate(raw, 500)}` : raw
  if (status >= 500) console.error('[mugen]', err)
  res.status(status).json({ error: message })
})

function updateDiscordPresence(cfg = loadConfig()) {
  const isScratch = isScratchWorkspace(cfg.workspace || '')
  const folder = isScratch ? 'No Project' : (path.basename(cfg.workspace || '') || 'Workspace')
  const modelName = String(cfg.model || 'MUGEN').replace(/^(?:opencode|kilo-auto|kilo|mugen)\//i, '').replace(/(?::free|-free)$/i, '')
  discordRpc.setActivity({
    details: isScratch ? 'Idle · No Project' : `Working in ${folder}`,
    state: `${modelName}${cfg.instantReply ? ' · Instant' : ''}`,
  })
}

const server = app.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST
  const initCfg = loadConfig()
  discordRpc.configure({ enabled: initCfg.discordRpc !== false, clientId: initCfg.discordClientId })
  updateDiscordPresence(initCfg)
  startAutoUpdateLoop()
  link.start()
  console.log(`\n  MUGEN · unbounded coding agent`)
  console.log(`  ─────────────────────────────────────────────`)
  console.log(`  Local:    http://${shown}:${PORT}`)
  console.log(`  Home:     ${MUGEN_HOME}`)
  console.log(`  Provider: ${loadConfig().provider}${loadConfig().model ? ` · ${loadConfig().model}` : ''}`)
  if (!isConfigured(loadConfig())) console.log(`  Setup:    open the app to connect a model (or try Demo mode)`)
  console.log('')
})

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    const url = `http://${HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST}:${PORT}`
    console.error(`\n  [mugen] port ${PORT} is already in use (${url}).`)
    console.error('  Another MUGEN may be running; open that one, or choose a free port: PORT=4320 npm start\n')
    process.exit(1)
  }
  console.error('[mugen]', err)
  process.exit(1)
})

async function shutdown() {
  link.stop()
  stopAutomationScheduler()
  stopAllProjectApps()
  try { fsWatcher?.close() } catch {}
  discordRpc.disconnect()
  try { await stopExitGate() } catch {}
  try { await restoreWarpClientMode() } catch {}
  try { await browserManager.close() } catch {}
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('uncaughtException', (err) => {
  console.error('[mugen] uncaughtException (kept alive):', err)
  try { fs.appendFileSync(path.join(MUGEN_HOME, 'server-errors.log'), `[${new Date().toISOString()}] uncaughtException: ${err?.stack || err}\n`) } catch {}
})
process.on('unhandledRejection', (reason) => {
  console.error('[mugen] unhandledRejection (kept alive):', reason)
  try { fs.appendFileSync(path.join(MUGEN_HOME, 'server-errors.log'), `[${new Date().toISOString()}] unhandledRejection: ${(reason && (reason.stack || reason)) || reason}\n`) } catch {}
})

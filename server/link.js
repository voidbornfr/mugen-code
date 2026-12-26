/**
 * Use this computer's MUGEN from a phone or another browser (Settings, Phone & web).
 *
 * Off until the person turns it on. MUGEN then keeps one outgoing connection to
 * mugenai.me, which passes locked messages to linked devices and cannot read
 * them (see link-crypto.js). A device is linked with a one-time link that ends
 * after ten minutes. A linked device can only do what `createLinkActions`
 * lists: read and continue chats, stop, and answer approvals. It has no access
 * to settings, keys or the rest of the local API.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MUGEN_HOME } from './paths.js'
import { importSecret, openChannel, randomText, roomOf } from './link-crypto.js'

const SITE = (process.env.MUGEN_LINK_SITE || 'https://mugenai.me').replace(/\/+$/, '')
// The .key ending puts it among the files the agent may not read (secret-files.js).
const FILE = path.join(MUGEN_HOME, 'link.key')
const PAIR_MS = 10 * 60_000
const PING_MS = 50_000
const MAX_DEVICES = 10
const LINE = /^([0-9a-f]{8}) ([\s\S]*)$/

function load() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    if (typeof s.token === 'string' && Array.isArray(s.devices)) return s
  } catch { /* first use */ }
  return { on: false, token: '', devices: [] }
}

function save(state) {
  fs.mkdirSync(MUGEN_HOME, { recursive: true })
  const tmp = `${FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, FILE)
}

export function createLink({ actions, onLinked = () => {} }) {
  const state = load()
  const guests = new Map() // connection id -> { device, channel, watching }
  let pairing = null // { secret, key, until }
  let socket = null
  let online = false
  let tries = 0
  let retry = null
  let beat = null
  let lastHeard = 0

  const raw = (id, line) => { if (socket?.readyState === 1) socket.send(`${id} ${line}`) }

  function drop(id) {
    const g = guests.get(id)
    if (!g) return
    guests.delete(id)
    g.stopWatching?.()
    raw(id, 'close')
  }

  /** Messages must leave in the order they were locked. */
  function send(id, value) {
    const g = guests.get(id)
    if (!g?.channel) return
    g.out = g.out.then(async () => { for (const line of await g.channel.seal(value)) if (guests.get(id) === g) raw(id, line) }).catch(() => drop(id))
  }

  async function hello(id, line) {
    const { device: deviceId, nonce } = JSON.parse(line)
    if (typeof nonce !== 'string' || nonce.length > 64) throw new Error('bad hello')
    const pair = deviceId === 'new'
    if (pair && pairing && pairing.until < Date.now()) pairing = null
    const device = pair ? null : state.devices.find((d) => d.id === deviceId)
    if (pair ? !pairing : !device) { raw(id, JSON.stringify({ refused: true })); drop(id); return }
    const g = guests.get(id)
    // Set before anything waits, so removing the device now also ends this connection.
    g.device = device
    const mine = randomText(16)
    g.channel = await openChannel(pair ? pairing.key : await importSecret(device.key), 'pc', nonce, mine)
    g.pairing = pair ? pairing : null
    raw(id, JSON.stringify({ nonce: mine }))
  }

  async function answer(id, g, msg) {
    if (g.pairing) {
      // The one-time link works once: whoever proves the key first gets the only place.
      if (pairing !== g.pairing || pairing.until < Date.now() || state.devices.length >= MAX_DEVICES) { drop(id); return }
      pairing = null
      const device = { id: randomText(9), key: randomText(), name: String(msg?.name || 'Device').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Device', addedAt: Date.now(), seenAt: Date.now() }
      state.devices.push(device)
      save(state)
      send(id, { linked: { id: device.id, key: device.key, pc: os.hostname() } })
      onLinked(device.name)
      return
    }
    if (!g.greeted) {
      g.greeted = true
      g.device.seenAt = Date.now()
      save(state)
    }
    const { id: ask, do: name, with: args } = msg || {}
    const action = Object.hasOwn(actions, name) ? actions[name] : null
    try {
      if (!action) throw new Error('This version of MUGEN on your computer cannot do that. Update the app.')
      const value = await action(args && typeof args === 'object' ? args : {}, {
        watch: (start) => { g.stopWatching?.(); g.stopWatching = guests.get(id) === g ? start((events) => send(id, { events })) : null },
        unwatch: () => { g.stopWatching?.(); g.stopWatching = null },
      })
      send(id, { id: ask, value: value ?? null })
    } catch (err) {
      send(id, { id: ask, error: String(err?.message || err).slice(0, 400) })
    }
  }

  function receive(data) {
    lastHeard = Date.now()
    const m = LINE.exec(data)
    if (!m) return
    const [, id, line] = m
    if (line === 'open') { drop(id); guests.set(id, { out: Promise.resolve(), in: Promise.resolve() }); return }
    if (line === 'gone') { const g = guests.get(id); guests.delete(id); g?.stopWatching?.(); return }
    const g = guests.get(id)
    if (!g) return
    // One at a time, because each message's counter must match its place.
    g.in = g.in.then(async () => {
      if (guests.get(id) !== g) return
      if (!g.channel) { await hello(id, line); return }
      const msg = await g.channel.open(line, 1_000_000)
      if (msg !== undefined) void answer(id, g, msg)
    }).catch(() => drop(id))
  }

  function hangUp() {
    clearTimeout(retry)
    clearInterval(beat)
    const old = socket
    socket = null
    online = false
    for (const g of guests.values()) g.stopWatching?.()
    guests.clear()
    try { old?.close() } catch { /* already closed */ }
  }

  function connect() {
    hangUp()
    if (!state.on) return
    let ws
    try { ws = new WebSocket(`${SITE.replace(/^http/, 'ws')}/api/link`, ['mugen-pc', state.token]) } catch { again(); return }
    socket = ws
    ws.onopen = () => { if (socket !== ws) return; online = true; tries = 0; lastHeard = Date.now() }
    ws.onmessage = (e) => { if (socket === ws && typeof e.data === 'string') receive(e.data) }
    ws.onerror = () => {}
    ws.onclose = () => { if (socket === ws) { hangUp(); again() } }
    beat = setInterval(() => {
      // A laptop that slept can hold a dead connection without noticing.
      if (Date.now() - lastHeard > PING_MS * 2 + 5_000 && online) { hangUp(); again(); return }
      if (ws.readyState === 1) ws.send('ping')
    }, PING_MS)
    beat.unref?.()
  }

  function again() {
    const wait = Math.min(120_000, 1_500 * 2 ** tries++) * (0.75 + Math.random() / 2)
    retry = setTimeout(connect, wait)
    retry.unref?.()
  }

  const status = () => {
    if (pairing && pairing.until < Date.now()) pairing = null
    const here = new Set([...guests.values()].filter((g) => g.greeted).map((g) => g.device?.id))
    return {
      on: state.on, online, site: SITE, pc: os.hostname(),
      devices: state.devices.map(({ id, name, addedAt, seenAt }) => ({ id, name, addedAt, seenAt, here: here.has(id) })),
      pairing: pairing && { url: pairing.url, until: pairing.until },
    }
  }

  return {
    status,
    start: () => { if (state.on) connect() },
    stop: hangUp,
    setOn(on) {
      if (on && !state.token) state.token = randomText()
      const changed = state.on !== on
      state.on = on
      pairing = null
      save(state)
      if (changed) { tries = 0; if (on) connect(); else hangUp() }
      return status()
    },
    async pair() {
      if (!state.on) throw new Error('Turn on phone and web access first.')
      if (state.devices.length >= MAX_DEVICES) throw new Error(`Up to ${MAX_DEVICES} devices can be linked. Remove one first.`)
      const secret = randomText()
      const [key, room] = await Promise.all([importSecret(secret), roomOf(state.token)])
      pairing = { key, until: Date.now() + PAIR_MS, url: `${SITE}/app#link=${room}.${secret}` }
      return status()
    },
    cancelPair() { pairing = null; return status() },
    remove(deviceId) {
      state.devices = state.devices.filter((d) => d.id !== deviceId)
      save(state)
      for (const [id, g] of guests) if (g.device?.id === deviceId) drop(id)
      return status()
    },
  }
}

/* ---------------------- What a linked device may do ---------------------- */

const cut = (s, n) => { const t = typeof s === 'string' ? s : ''; return t.length > n ? `${t.slice(0, n)}\n…` : t }
const bad = (message) => { throw new Error(message) }

function smallArgs(args) {
  const out = {}
  for (const [k, v] of Object.entries(args || {}).slice(0, 12)) out[k] = cut(typeof v === 'string' ? v : JSON.stringify(v) ?? '', 600)
  return out
}
const smallTool = (t = {}) => ({
  name: t.name, args: smallArgs(t.args), ok: t.ok, preview: cut(t.preview, 2_000), diff: cut(t.diff, 12_000) || undefined, diffStat: t.diffStat, denied: t.denied,
})

/** Keeps what a phone shows and joins the many small pieces of an answer into one. */
export function smallEvents(events) {
  const out = []
  for (const e of events) {
    const last = out[out.length - 1]
    if (e.type === 'assistant_delta') {
      if (last?.type === 'assistant_delta') { last.delta += e.delta || ''; last.seq = e.seq } else out.push({ seq: e.seq, type: e.type, delta: e.delta || '' })
    } else if (e.type === 'thinking_delta') {
      if (last?.type !== 'thinking') out.push({ seq: e.seq, type: 'thinking' })
    } else if (e.type === 'assistant_message') {
      out.push({ seq: e.seq, type: e.type, content: cut(e.content, 60_000), tools: (e.tool_calls || []).map((t) => ({ id: t.id, name: t.function?.name })) })
    } else if (e.type === 'tool_start') out.push({ seq: e.seq, type: e.type, id: e.id, name: e.name, args: smallArgs(e.args) })
    else if (e.type === 'tool_end') out.push({ seq: e.seq, type: e.type, id: e.id, tool: smallTool({ name: e.name, args: e.meta?.args, ok: e.ok, preview: e.preview, ...e.meta }) })
    else if (e.type === 'approval_request') out.push({ seq: e.seq, type: e.type, id: e.id, name: e.name, args: smallArgs(e.args), risk: e.risk, description: cut(e.description, 300) })
    else if (e.type === 'approval_resolved') out.push({ seq: e.seq, type: e.type, id: e.id })
    else if (e.type === 'todos') out.push({ seq: e.seq, type: e.type, todos: e.todos })
    else if (e.type === 'notice' || e.type === 'error') out.push({ seq: e.seq, type: e.type, message: cut(e.message, 600) })
    else if (e.type === 'run_end') out.push({ seq: e.seq, type: e.type, status: e.status })
  }
  return out
}

/** Every value a device sends is checked here: ids must exist, and folders must already be used by a chat. */
export function createLinkActions({ runtime, getConfig, listSessions, getSession, createSession, saveSession, isScratch, scratchDir, version, onChange = () => {} }) {
  const projectOf = (dir) => (!dir || isScratch(dir) ? '' : path.basename(dir))
  const find = (id) => (typeof id === 'string' && /^[\w-]{1,64}$/.test(id) && getSession(id)) || bad('That chat is no longer on your computer.')
  const active = (id) => { const run = runtime.getActiveRunForSession(id); return run && { id: run.id, waiting: run.status === 'waiting_approval', base: run.baseMessageCount } }
  const folders = (sessions) => {
    const cfg = getConfig()
    const all = [cfg.workspace, ...(cfg.recentWorkspaces || []), ...sessions.map((s) => s.workspace)].filter((d) => d && !isScratch(d)).map((d) => path.resolve(d))
    return [...new Set(all)].slice(0, 12)
  }

  return {
    home() {
      const cfg = getConfig()
      const sessions = listSessions()
      return {
        pc: os.hostname(), version, access: cfg.approvalMode,
        projects: folders(sessions).map((dir) => ({ dir, name: path.basename(dir) })),
        current: isScratch(cfg.workspace) ? '' : path.resolve(cfg.workspace),
        chats: sessions.filter((s) => s.turns > 0).slice(0, 200).map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, project: projectOf(s.workspace), run: active(s.id) })),
      }
    },
    chat({ id, take }) {
      const s = find(id)
      const run = active(s.id)
      // While a reply runs, its own events tell the rest of the story.
      const until = run ? run.base + (s.messages[run.base]?.role === 'user' ? 1 : 0) : s.messages.length
      const from = Math.max(0, until - Math.min(2_000, Math.max(20, Number(take) || 60)))
      return {
        id: s.id, title: s.title, project: projectOf(s.workspace), run, earlier: from, todos: s.todos,
        messages: s.messages.slice(from, until).filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({
          role: m.role, text: cut(m.content, 60_000), stopped: m.interrupted || m.aborted || undefined,
          parts: m.parts?.map((p) => (p.type === 'text' ? { text: cut(p.text, 60_000) } : { tool: p.id })),
          tools: m.tool_calls?.map((t) => ({ id: t.id, ...smallTool(s.meta[t.id] || { name: t.function?.name }) })),
        })),
      }
    },
    send({ id, text, dir }) {
      if (typeof text !== 'string' || !text.trim()) bad('The message is empty.')
      let s
      if (id) s = find(id)
      else {
        const known = dir ? folders(listSessions()).find((d) => d === dir) || bad('That project is not in use on your computer.') : ''
        s = createSession({ workspace: known || getConfig().workspace })
        if (!known) { s.workspace = scratchDir(s.id); saveSession(s) }
      }
      if (!s.workspace || !fs.existsSync(s.workspace)) bad("This chat's project folder is not on your computer any more.")
      const run = runtime.startRun(s.id, text, { workspace: s.workspace })
      onChange(s.id)
      return { id: s.id, run: run.runId }
    },
    stop: ({ run }) => ({ ok: runtime.abortRun(String(run)) }),
    approve({ run, id, yes }) {
      if (!runtime.approve(String(run), String(id), yes === true)) bad('That question was already answered.')
      return { ok: true }
    },
    watch({ run: runId, after }, { watch }) {
      const run = runtime.getRun(String(runId)) || bad('That reply is no longer running.')
      watch((send) => {
        let waiting = run.events.filter((e) => e.seq > (Number(after) || 0))
        let timer = null
        const flush = () => { clearTimeout(timer); timer = null; const list = smallEvents(waiting); waiting = []; if (list.length) send(list) }
        const listener = (e) => {
          waiting.push(e)
          if (e.type === 'run_end') { run.listeners.delete(listener); flush() } else timer ??= setTimeout(flush, 250)
        }
        run.listeners.add(listener)
        timer = setTimeout(flush, 0)
        return () => { clearTimeout(timer); run.listeners.delete(listener) }
      })
      return { ok: true }
    },
    unwatch: (_args, { unwatch }) => { unwatch(); return { ok: true } },
  }
}

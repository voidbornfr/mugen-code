/**
 * MCP (Model Context Protocol) client & server registry.
 *
 * Supports Stdio MCP servers (spawned child processes speaking newline-delimited
 * JSON-RPC 2.0) and Streamable HTTP MCP servers. Server definitions live in
 * $MUGEN_HOME/mcp.json, and workspace .mcp.json files are also discovered.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { MUGEN_HOME } from './paths.js'

const MCP_FILE = path.join(MUGEN_HOME, 'mcp.json')
const DEFAULT_TIMEOUT_MS = 15_000

function slugify(value, fallback = 'mcp') {
  const s = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32)
  return s || fallback
}

function readStored() {
  try {
    const raw = JSON.parse(fs.readFileSync(MCP_FILE, 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw.filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
  } catch {
    return []
  }
}

function writeStored(list) {
  fs.mkdirSync(MUGEN_HOME, { recursive: true })
  const tmp = `${MCP_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8')
  fs.renameSync(tmp, MCP_FILE)
}

function readWorkspaceMcp(workspace) {
  if (!workspace) return []
  try {
    const p = path.join(workspace, '.mcp.json')
    if (!fs.existsSync(p)) return []
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
    const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}
    return Object.entries(servers).map(([name, def]) => ({
      id: `ws_${slugify(name)}`,
      name,
      transport: def.url ? 'http' : 'stdio',
      command: def.command || '',
      args: Array.isArray(def.args) ? def.args.map(String) : [],
      env: def.env && typeof def.env === 'object' ? def.env : {},
      url: def.url || '',
      headers: def.headers && typeof def.headers === 'object' ? def.headers : {},
      enabled: def.disabled !== true,
      source: 'workspace',
    }))
  } catch {
    return []
  }
}

export function listMcpServers(workspace = '') {
  const stored = readStored().map((s) => ({ ...s, source: 'user' }))
  const storedIds = new Set(stored.map((s) => s.id))
  const ws = readWorkspaceMcp(workspace).filter((s) => !storedIds.has(s.id))
  return [...stored, ...ws]
}

export function saveMcpServer(input) {
  const name = String(input?.name || '').trim().slice(0, 64)
  if (!name) throw badRequest('MCP server needs a name.')
  const transport = input?.transport === 'http' || (!input?.command && input?.url) ? 'http' : 'stdio'
  const command = String(input?.command || '').trim()
  const url = String(input?.url || '').trim()
  if (transport === 'stdio' && !command) throw badRequest('Stdio MCP server needs a command (e.g. npx).')
  if (transport === 'http' && !url) throw badRequest('HTTP MCP server needs a URL.')

  const args = Array.isArray(input?.args)
    ? input.args.map(String).filter(Boolean)
    : typeof input?.args === 'string'
      ? input.args.trim().split(/\s+/).filter(Boolean)
      : []

  const stored = readStored()
  const id = input?.id && stored.some((s) => s.id === input.id) ? input.id : slugify(input?.id || name)
  const existing = stored.find((s) => s.id === id)
  const entry = {
    id,
    name,
    transport,
    command,
    args,
    env: input?.env && typeof input.env === 'object' ? input.env : existing?.env || {},
    url,
    headers: input?.headers && typeof input.headers === 'object' ? input.headers : existing?.headers || {},
    enabled: input?.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true,
    tools: Array.isArray(input?.tools) ? input.tools : existing?.tools || [],
  }
  const next = [...stored.filter((s) => s.id !== id), entry]
  writeStored(next)
  return entry
}

export function importMcpJson(rawJson) {
  let parsed
  try {
    parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
  } catch {
    throw badRequest('Invalid JSON.')
  }
  const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object'
    ? parsed.mcpServers
    : parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null
  if (!servers) throw badRequest('Expected a JSON object with "mcpServers".')

  const imported = []
  for (const [name, def] of Object.entries(servers)) {
    if (!def || typeof def !== 'object') continue
    imported.push(saveMcpServer({
      name,
      transport: def.url ? 'http' : 'stdio',
      command: def.command || '',
      args: Array.isArray(def.args) ? def.args : [],
      env: def.env || {},
      url: def.url || '',
      headers: def.headers || {},
      enabled: def.disabled !== true,
    }))
  }
  if (!imported.length) throw badRequest('No valid MCP server entries found.')
  return imported
}

export function deleteMcpServer(id) {
  const stored = readStored()
  const next = stored.filter((s) => s.id !== id)
  if (next.length === stored.length) throw notFound('MCP server not found.')
  writeStored(next)
  return { ok: true, id }
}

async function rpcHttp(server, method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(server.headers || {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    const text = await res.text()
    const ctype = res.headers.get('content-type') || ''
    if (ctype.includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
      const dataLines = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())
      for (let i = dataLines.length - 1; i >= 0; i--) {
        try {
          const msg = JSON.parse(dataLines[i])
          if (msg.error) throw new Error(msg.error.message || 'MCP error')
          if ('result' in msg) return msg.result
        } catch {}
      }
      throw new Error('No JSON-RPC result in SSE stream')
    }
    const msg = JSON.parse(text)
    if (msg.error) throw new Error(msg.error.message || 'MCP error')
    return msg.result
  } finally {
    clearTimeout(timer)
  }
}

function rpcStdioSession(server, fn, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args || [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(server.env || {}) },
      shell: process.platform === 'win32',
      windowsHide: true,
    })

    let buf = ''
    let errBuf = ''
    let nextId = 1
    const pending = new Map()
    let settled = false

    const cleanup = () => {
      try { child.kill() } catch {}
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        cleanup()
        reject(new Error(`MCP server "${server.name}" timed out${errBuf ? `: ${errBuf.slice(0, 200)}` : ''}`))
      }
    }, timeoutMs)

    const send = (method, params) => {
      const id = nextId++
      return new Promise((res, rej) => {
        pending.set(id, { res, rej })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    }

    const notify = (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    }

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const msg = JSON.parse(trimmed)
          if (msg.id && pending.has(msg.id)) {
            const { res, rej } = pending.get(msg.id)
            pending.delete(msg.id)
            if (msg.error) rej(new Error(msg.error.message || 'MCP error'))
            else res(msg.result)
          }
        } catch {}
      }
    })

    child.stderr.on('data', (d) => { errBuf += d.toString('utf8') })
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    })
    child.on('exit', (code) => {
      if (!settled && pending.size > 0) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`MCP server exited (${code})${errBuf ? `: ${errBuf.slice(0, 200)}` : ''}`))
      }
    })

    ;(async () => {
      await send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mugen-code', version: '2.0.0' },
      })
      notify('notifications/initialized', {})
      const result = await fn(send)
      settled = true
      clearTimeout(timer)
      cleanup()
      resolve(result)
    })().catch((err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        cleanup()
        reject(err)
      }
    })
  })
}

export async function testMcpServer(id, workspace = '') {
  const server = listMcpServers(workspace).find((s) => s.id === id)
  if (!server) throw notFound('MCP server not found.')
  const started = Date.now()
  const result = server.transport === 'http'
    ? await (async () => {
        await rpcHttp(server, 'initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mugen-code', version: '2.0.0' },
        })
        return rpcHttp(server, 'tools/list', {})
      })()
    : await rpcStdioSession(server, (send) => send('tools/list', {}))

  const tools = Array.isArray(result?.tools)
    ? result.tools.map((t) => ({
        name: String(t.name),
        description: String(t.description || ''),
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      }))
    : []

  if (server.source === 'user') {
    const stored = readStored()
    const next = stored.map((s) => (s.id === id ? { ...s, tools } : s))
    writeStored(next)
  }

  return { ok: true, id, ms: Date.now() - started, tools }
}

export async function callMcpTool(server, toolName, args) {
  const params = { name: toolName, arguments: args && typeof args === 'object' ? args : {} }
  const result = server.transport === 'http'
    ? await rpcHttp(server, 'tools/call', params, 30_000)
    : await rpcStdioSession(server, (send) => send('tools/call', params), 30_000)

  const content = Array.isArray(result?.content) ? result.content : []
  const text = content
    .map((c) => (c.type === 'text' ? c.text : JSON.stringify(c)))
    .filter(Boolean)
    .join('\n')
  return text || JSON.stringify(result || {})
}

export function buildMcpToolsMap(workspace = '') {
  const map = new Map()
  for (const server of listMcpServers(workspace)) {
    if (!server.enabled || !Array.isArray(server.tools)) continue
    for (const t of server.tools) {
      const fullName = `mcp__${slugify(server.id)}__${slugify(t.name)}`
      map.set(fullName, {
        name: fullName,
        description: `[MCP: ${server.name}] ${t.description || t.name}`,
        parameters: t.inputSchema || { type: 'object', properties: {} },
        needsApproval: true,
        execute: (args) => callMcpTool(server, t.name, args),
      })
    }
  }
  return map
}

function badRequest(message) {
  const err = new Error(message)
  err.status = 400
  return err
}

function notFound(message) {
  const err = new Error(message)
  err.status = 404
  return err
}

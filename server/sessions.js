import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { SESSIONS_DIR, ensureHome } from './paths.js'

function sessionFile(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid session id')
  return path.join(SESSIONS_DIR, `${id}.json`)
}

export function newId(prefix = 's') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
}

export function createSession({ workspace, title = 'New thread' } = {}) {
  ensureHome()
  const now = Date.now()
  const session = {
    id: newId('s'),
    title,
    createdAt: now,
    updatedAt: now,
    workspace,
    messages: [], // OpenAI chat format only
    meta: {}, // tool_call_id -> UI metadata (args, preview, images, diff, …)
    todos: [],
    backups: [], // files changed in the most recent turn, for undo
    moves: [], // files renamed in the most recent turn, for undo
    pendingEdits: [], // agent edits awaiting review: { id, path, before, after, kind, tool, toolCallId, at }
    reviewedEdits: [], // recent accepted/rejected edit summaries (capped)
    stats: { turns: 0, toolCalls: 0 },
  }
  saveSession(session)
  return session
}

export function getSession(id) {
  try {
    const raw = fs.readFileSync(sessionFile(id), 'utf8')
    const session = JSON.parse(raw)
    session.meta ||= {}
    session.todos ||= []
    session.backups ||= []
    session.stats ||= { turns: 0, toolCalls: 0 }
    repairSession(session)
    return session
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

export function saveSession(session) {
  ensureHome()
  session.updatedAt = Date.now()
  const file = sessionFile(session.id)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

export function deleteSession(id) {
  try {
    fs.unlinkSync(sessionFile(id))
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
}

export function listSessions() {
  ensureHome()
  const out = []
  for (const name of fs.readdirSync(SESSIONS_DIR)) {
    if (!name.endsWith('.json')) continue
    try {
      const session = getSession(name.slice(0, -5))
      if (!session) continue
      const firstUser = session.messages.find((m) => m.role === 'user')
      out.push({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        workspace: session.workspace,
        pinned: Boolean(session.pinned),
        turns: session.stats?.turns || 0,
        preview: typeof firstUser?.content === 'string' ? firstUser.content.slice(0, 120) : '',
      })
    } catch {
      // Ignore corrupt session files.
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Make sure every assistant tool_call has a matching tool result. This keeps
 * conversations valid for the model even if a run crashed or the server was
 * restarted mid-tool.
 */
export function repairSession(session) {
  const repaired = []
  const msgs = session.messages
  // A live draft still marked `streaming` was cut off by a crash or server
  // restart: keep its partial text/tools and mark it interrupted so the turn
  // can be resumed instead of vanishing from history.
  for (const m of msgs) {
    if (m && m.role === 'assistant' && m.streaming) {
      m.streaming = false
      m.interrupted = true
      m.crashed = true
    }
  }
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    repaired.push(m)
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const pending = new Map(m.tool_calls.map((tc) => [tc.id, tc]))
      let j = i + 1
      while (j < msgs.length && msgs[j].role === 'tool') {
        pending.delete(msgs[j].tool_call_id)
        repaired.push(msgs[j])
        j++
      }
      for (const [id, tc] of pending) {
        const interrupted = {
          role: 'tool',
          tool_call_id: id,
          name: tc.function?.name,
          content: 'Error: the tool execution was interrupted before it produced a result.',
        }
        repaired.push(interrupted)
        if (!session.meta[id]) {
          session.meta[id] = {
            name: tc.function?.name || 'tool',
            args: safeArgs(tc.function?.arguments),
            ok: false,
            preview: 'Interrupted before completion.',
            interrupted: true,
          }
        }
      }
      i = j - 1
    }
  }
  if (repaired.length !== msgs.length) session.messages = repaired
  // Drop meta entries that no longer belong to any tool call.
  const ids = new Set()
  for (const m of session.messages) {
    if (Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) ids.add(tc.id)
  }
  for (const key of Object.keys(session.meta)) {
    if (!ids.has(key)) delete session.meta[key]
  }
}

function safeArgs(raw) {
  try { return JSON.parse(raw || '{}') } catch { return {} }
}

/** Convert persisted session messages to clean OpenAI API messages. */
export function toModelMessages(session) {
  return session.messages.map((m) => {
    const out = { role: m.role, content: m.content ?? '' }
    if (m.role === 'assistant' && m.tool_calls?.length) out.tool_calls = m.tool_calls
    if (m.role === 'tool') {
      out.tool_call_id = m.tool_call_id
      if (m.name) out.name = m.name
    }
    return out
  })
}

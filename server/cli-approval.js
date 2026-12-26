/**
 * Ask mode for the bundled CLI.
 *
 * The CLI runs non-interactively, so it cannot ask the user anything itself.
 * For one run, MUGEN opens a loopback endpoint with a one-time secret and loads
 * a small plugin (server/cli-plugin) into the CLI. The plugin holds each shell
 * command or MCP tool call, asks this endpoint, and MUGEN shows its popup.
 *
 * The endpoint can only raise a popup, never approve anything. If the plugin
 * does not load, the "ask" rule below makes the CLI reject the command itself.
 */
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli-plugin')
const MAX_BODY = 2 * 1024 * 1024

/** Copy of `env` with one more CLI plugin. Existing CLI config is kept. */
export function addCliPlugin(env, plugin, extra = () => ({})) {
  let existing = {}
  try {
    const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed
  } catch { /* unreadable config: start clean */ }
  const plugins = [...(Array.isArray(existing.plugins) ? existing.plugins : []), plugin]
  return { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...existing, ...extra(existing), plugins }) }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (err) { reject(err) } })
    req.on('error', reject)
  })
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * @param ask ({ name, args }) => Promise<{ allowed, reason? }>
 * @param holdMs how long one HTTP call waits before the plugin has to poll again
 */
export async function startCliApprovals({ ask, holdMs = 20_000 }) {
  const secret = crypto.randomBytes(24).toString('hex')
  const pending = new Map()

  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || !sameSecret(req.headers['x-mugen-approval'], secret)) { reply(403, { error: 'Forbidden' }); return }
    try {
      const body = await readJson(req)
      let id = String(body.id || '')
      if (!id) {
        id = crypto.randomUUID()
        const args = body.args && typeof body.args === 'object' ? body.args : {}
        pending.set(id, Promise.resolve()
          .then(() => ask({ name: String(body.name || 'tool'), args }))
          .catch((err) => ({ allowed: false, reason: `Could not ask for approval: ${err?.message || err}` })))
      }
      const decision = pending.get(id)
      if (!decision) { reply(404, { allowed: false }); return }
      let timer
      const answer = await Promise.race([decision, new Promise((r) => { timer = setTimeout(() => r(null), holdMs) })])
      clearTimeout(timer)
      if (!answer) { reply(200, { pending: true, id }); return }
      pending.delete(id)
      reply(200, { allowed: answer.allowed === true, reason: answer.reason || '' })
    } catch {
      reply(400, { allowed: false })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const url = `http://127.0.0.1:${server.address().port}/`

  return {
    /** Copy of `env` whose CLI config asks before commands. Existing config is kept. */
    applyTo(env) {
      return addCliPlugin(env, { package: PLUGIN_DIR, options: { url, secret } }, (existing) => ({
        // First, so the user's own deny rules still win (the last match counts).
        permissions: [
          { action: 'shell', resource: '*', effect: 'ask' },
          ...(Array.isArray(existing.permissions) ? existing.permissions : []),
        ],
      }))
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}

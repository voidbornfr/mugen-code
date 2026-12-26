/**
 * Decides who may talk to the local MUGEN server.
 *
 * The API can run commands on this computer, so only MUGEN's own window and
 * local programs (terminal client, launcher, CLI) may use it. Other websites,
 * project previews on other ports, domains pointed at this computer and the
 * agent's own browser are refused.
 */
import os from 'node:os'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])
const WILDCARD = new Set(['0.0.0.0', '::', '[::]'])
// Suffix used by the agent's browser and fetch tool.
const AGENT_BROWSER = /\sMUGEN\/\d/
// These are opened from outside the page on purpose: the sign-in provider
// redirects to the callback, and the video player lives in a separate frame.
const OPEN_FROM_OUTSIDE = /^\/api\/(?:integrations\/[^/]+\/oauth\/callback|media\/vidrift\/embed2?\/.+)$/

function parseHost(value) {
  try {
    const url = new URL(`http://${value}`)
    return { name: url.hostname.toLowerCase(), host: url.host.toLowerCase() }
  } catch {
    return null
  }
}

const isIpLiteral = (name) => /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.startsWith('[')

/** Returns null when the request is fine, otherwise the reason to refuse it. */
export function refuseReason({ method, path, headers }, { boundHost = '127.0.0.1', allowedHosts = [] } = {}) {
  const allowed = new Set(allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean))
  const target = parseHost(headers.host)
  if (!target) return 'The request has no valid host.'
  const shared = WILDCARD.has(boundHost)
  const hostOk = LOOPBACK.has(target.name)
    || allowed.has(target.name)
    || target.name === boundHost.toLowerCase()
    || (shared && (isIpLiteral(target.name) || target.name === os.hostname().toLowerCase()))
  if (!hostOk) return `MUGEN does not answer for "${target.name}". Add it to MUGEN_ALLOWED_HOSTS if this is your own address.`

  if (!/^\/api(\/|$)/i.test(path)) return null
  if (AGENT_BROWSER.test(headers['user-agent'] || '')) return "The agent's browser cannot use MUGEN's own API."
  if (method === 'GET' && OPEN_FROM_OUTSIDE.test(path)) return null

  const { origin } = headers
  if (origin) {
    const from = parseHost(origin.replace(/^https?:\/\//i, ''))
    if (!from || (from.host !== target.host && !allowed.has(from.name))) return 'Only the MUGEN app can use this API.'
    return null
  }
  const site = headers['sec-fetch-site']
  if (site && site !== 'same-origin' && site !== 'none') return 'Only the MUGEN app can use this API.'
  return null
}

export function localGuard(options) {
  return (req, res, next) => {
    const reason = refuseReason({ method: req.method, path: req.path, headers: req.headers }, options)
    if (reason) { res.status(403).json({ error: reason }); return }
    // The video player is the only page that is framed (from the sibling
    // loopback address); everything else may only be framed by itself.
    if (!OPEN_FROM_OUTSIDE.test(req.path)) res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    next()
  }
}

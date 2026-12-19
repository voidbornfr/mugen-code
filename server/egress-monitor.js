/**
 * Egress block monitor for MUGEN's free lanes.
 *
 * Tracks egress IP blocks (/32 for IPv4, /64 for IPv6) per UTC day, mirroring
 * how the free tier meters usage. Records 429 refusals so the run can rotate
 * to a fresh exit before hitting the wall, and clears spent blocks at midnight
 * UTC. Local file under the MUGEN config dir; nothing is sent anywhere.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

const CONFIG_DIR = join(
  process.env.MUGEN_CONFIG_DIR ||
  process.env.XDG_CONFIG_HOME ||
  join(homedir(), '.config', 'mugen')
)
const STATE_FILE = join(CONFIG_DIR, 'egress-blocks.json')
const DAY_MS = 86400000

function utcDay(ms) {
  return new Date(Number(ms) || Date.now()).toISOString().slice(0, 10)
}

function nextMidnightUtc(ms) {
  const now = new Date(Number(ms) || Date.now())
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
}

function expandIpv6(ip) {
  const withoutZone = String(ip || '').split('%')[0].trim().toLowerCase()
  const parts = withoutZone.split('::')
  if (parts.length > 2) return null
  const parseSide = (side) => {
    if (!side) return []
    const tokens = side.split(':')
    const out = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.') && i === tokens.length - 1) {
        const octets = tok.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
        out.push(((octets[0] << 8) | octets[1]).toString(16))
        out.push(((octets[2] << 8) | octets[3]).toString(16))
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(parseInt(tok, 16).toString(16))
      }
    }
    return out
  }
  if (parts.length === 1) {
    const groups = parseSide(parts[0])
    if (!groups || groups.length !== 8) return null
    return groups
  }
  const left = parseSide(parts[0])
  const right = parseSide(parts[1])
  if (!left || !right || left.length + right.length > 8) return null
  const missing = 8 - (left.length + right.length)
  return [...left, ...Array(missing).fill('0'), ...right]
}

/** Block key: ipv4/32, ipv6/64 (first 4 groups). */
export function blockKey(ip) {
  const text = String(ip || '').trim()
  if (!text || text === 'unavailable') return ''
  if (text.includes(':')) {
    const groups = expandIpv6(text)
    if (groups) return groups.slice(0, 4).join(':') + '::/64'
    const parts = text.split(':').filter(Boolean)
    return parts.slice(0, 4).join(':') + '::/64'
  }
  return text + '/32'
}

function load() {
  if (!existsSync(STATE_FILE)) return { day: utcDay(), addresses: {} }
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    if (!raw || raw.day !== utcDay()) return { day: utcDay(), addresses: {} }
    return { day: raw.day, addresses: raw.addresses || {} }
  } catch {
    return { day: utcDay(), addresses: {} }
  }
}

function save(state) {
  const p = dirname(STATE_FILE)
  if (!existsSync(p)) mkdirSync(p, { recursive: true })
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8')
  return state
}

/** Record an outcome for an egress block. status 429 marks the block spent. */
export function recordBlock(options) {
  const state = load()
  const key = blockKey(options.ip)
  if (!key) throw new Error('recordBlock needs an ip')
  const entry = state.addresses[key] || {
    ip: String(options.ip || ''),
    firstSeen: new Date().toISOString(),
    seen: 0,
    open: 0,
    refused: 0,
  }
  entry.seen += 1
  entry.lastSeen = new Date().toISOString()
  entry.lastStatus = Number(options.status || 0)
  if (Number(options.status || 0) === 429) {
    entry.refused += 1
    entry.spent = true
    entry.retryAfter = Number(options.retryAfter || 0)
    entry.resetAt = new Date(nextMidnightUtc()).toISOString()
  } else if (Number(options.status || 0) === 200) {
    entry.open += 1
    entry.spent = false
  }
  if (options.note) entry.note = String(options.note).slice(0, 120)
  state.addresses[key] = entry
  save(state)
  return { key, entry }
}

/** Check whether a block is spent today. */
export function checkBlock(ip) {
  const state = load()
  const key = blockKey(ip)
  const entry = state.addresses[key] || null
  return {
    block: key,
    spent: Boolean(entry && entry.spent),
    known: Boolean(entry),
    resetAt: new Date(nextMidnightUtc()).toISOString(),
  }
}

/** Clear today's ledger. */
export function clearBlocks() {
  save({ day: utcDay(), addresses: {} })
  return { cleared: true, day: utcDay() }
}

/** Summary of all blocks seen today. */
export function showBlocks() {
  const state = load()
  const midnight = nextMidnightUtc()
  const rows = Object.entries(state.addresses).map(([key, entry]) => ({
    block: key,
    ip: entry.ip,
    spent: Boolean(entry.spent),
    open: Number(entry.open || 0),
    refused: Number(entry.refused || 0),
    lastStatus: Number(entry.lastStatus || 0),
    resetAt: entry.resetAt || new Date(midnight).toISOString(),
    lastSeen: entry.lastSeen || '',
  }))
  rows.sort((a, b) => Number(b.spent) - Number(a.spent) || b.refused - a.refused)
  return {
    day: state.day,
    nextResetUtc: new Date(midnight).toISOString(),
    secondsToReset: Math.max(0, Math.round((midnight - Date.now()) / 1000)),
    total: rows.length,
    spent: rows.filter((row) => row.spent).length,
    blocks: rows,
  }
}

export { STATE_FILE }

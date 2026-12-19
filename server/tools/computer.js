import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ARTIFACTS_DIR, ensureHome } from '../paths.js'
import { truncate } from '../util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PC_SCRIPT = path.resolve(HERE, '..', 'scripts', 'pc.ps1')
const SENTINEL = -2147483648

const KEY_MAP = {
  enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', esc: '{ESC}', escape: '{ESC}', space: ' ', spacebar: ' ',
  backspace: '{BACKSPACE}', delete: '{DELETE}', del: '{DELETE}', insert: '{INSERT}', ins: '{INSERT}',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}', home: '{HOME}', end: '{END}',
  pageup: '{PGUP}', pagedown: '{PGDN}', printscreen: '{PRTSC}', pause: '{PAUSE}', caps_lock: '{CAPSLOCK}',
  minus: '-', plus: '+', comma: ',', period: '.', slash: '/', backslash: '\\', semicolon: ';', quote: "'",
  leftbracket: '[', rightbracket: ']', tilde: '~', equals: '=',
}

export function toSendKeys(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('A key is required.')
  const lower = raw.toLowerCase()
  if (KEY_MAP[lower] !== undefined) return KEY_MAP[lower]
  if (/^f([1-9]|1[0-2])$/.test(lower)) return `{${lower.toUpperCase()}}`
  if (raw.includes('+')) {
    const parts = raw.split('+').map((p) => p.trim()).filter(Boolean)
    let mods = ''
    let key = ''
    for (const part of parts) {
      const lp = part.toLowerCase()
      if (lp === 'ctrl' || lp === 'control') mods += '^'
      else if (lp === 'alt' || lp === 'option') mods += '%'
      else if (lp === 'shift') mods += '+'
      else if (lp === 'win' || lp === 'meta' || lp === 'cmd') throw new Error('The Windows key is not supported by SendKeys; use "launch" with the app name instead.')
      else key = part
    }
    if (!key) return mods
    const kl = key.toLowerCase()
    let mapped
    if (KEY_MAP[kl] !== undefined) mapped = KEY_MAP[kl]
    else if (key.length === 1) mapped = key
    else mapped = `{${key.toUpperCase()}}`
    return mods + mapped
  }
  // Already SendKeys syntax (e.g. "^c", "{ENTER}", "%{F4}").
  return raw
}

function runPc(args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('The computer tool currently supports Windows desktops only.'))
      return
    }
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PC_SCRIPT, ...args],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error('The desktop action timed out.'))
    }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const line = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse().find((l) => l.startsWith('{'))
      if (code !== 0 || !line) {
        const detail = (stderr || stdout || `powershell exited with ${code}`).split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('{')).slice(0, 6).join(' ')
        reject(new Error(`Desktop action failed: ${detail.slice(0, 800)}`))
        return
      }
      try { resolve(JSON.parse(line)) } catch (err) { reject(new Error(`Could not parse desktop response: ${err.message}`)) }
    })
  })
}

function newArtifact(prefix, ext) {
  ensureHome()
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`
  return { name, fullPath: path.join(ARTIFACTS_DIR, name), url: `/api/artifacts/${name}` }
}

export const computerTools = [
  {
    name: 'computer',
    risk: 'exec',
    description:
      'Control the Windows desktop: take a screenshot, move/click the mouse, scroll, type text, press keys, read/write the clipboard, list/focus windows, and launch apps or URLs. Coordinates are screen pixels from the top-left of the primary display. Use screenshot first to see the screen (screenshots are shown to the user; the desktop size is returned).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['screenshot', 'click', 'double_click', 'move', 'scroll', 'type', 'key', 'clipboard_get', 'clipboard_set', 'list_windows', 'focus_window', 'launch'],
          description: 'The desktop action to perform.',
        },
        x: { type: 'integer', description: 'Screen X coordinate in pixels (click, double_click, move, scroll).' },
        y: { type: 'integer', description: 'Screen Y coordinate in pixels.' },
        count: { type: 'integer', description: 'Number of clicks for click (default 1).' },
        direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction (default down).' },
        amount: { type: 'integer', description: 'Scroll amount in pixels (default 600).' },
        text: { type: 'string', description: 'Text to type or copy to the clipboard.' },
        key: { type: 'string', description: 'Key or chord: "enter", "esc", "tab", "ctrl+s", "alt+f4", "ctrl+shift+t", or SendKeys syntax.' },
        target: { type: 'string', description: 'Window title fragment (focus_window) or app/URL to launch (launch), e.g. "notepad" or "https://example.com".' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args.action || '').toLowerCase()
      const psArgs = ['-Action', action]
      let textFile = null
      let shot = null
      const wantsShot = action !== 'clipboard_get' && action !== 'list_windows' && action !== 'move'
      if (wantsShot) {
        shot = newArtifact('computer', 'png')
        psArgs.push('-OutFile', shot.fullPath)
      }

      const x = Number.isInteger(args.x) ? args.x : SENTINEL
      const y = Number.isInteger(args.y) ? args.y : SENTINEL

      try {
        if (['click', 'double_click', 'move', 'scroll'].includes(action)) {
          if (args.x !== undefined) psArgs.push('-X', String(x))
          if (args.y !== undefined) psArgs.push('-Y', String(y))
        }
        if (action === 'click' && args.count) psArgs.push('-Count', String(Math.min(5, Math.max(1, Number(args.count) || 1))))
        if (action === 'scroll') {
          const px = Math.max(120, Number(args.amount) || 600)
          const notches = Math.max(1, Math.round(px / 120))
          const delta = (args.direction === 'up' ? 1 : -1) * notches * 120
          psArgs.push('-Amount', String(delta))
        }
        if (action === 'key') {
          if (!args.key) throw new Error('computer key requires "key".')
          psArgs.push('-KeySeq', toSendKeys(args.key))
        }
        if (action === 'type' || action === 'clipboard_set') {
          if (typeof args.text !== 'string') throw new Error(`computer ${action} requires "text".`)
          ensureHome()
          const name = `pc-input-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.txt`
          textFile = path.join(ARTIFACTS_DIR, name)
          await fsp.writeFile(textFile, args.text, 'utf8')
          psArgs.push('-TextFile', textFile)
        }
        if (action === 'focus_window' || action === 'launch') {
          if (!args.target) throw new Error(`computer ${action} requires "target".`)
          psArgs.push('-Target', String(args.target))
        }

        const res = await runPc(psArgs, { timeoutMs: action === 'launch' ? 45000 : 30000 })
        const lines = [res.message || `${action} completed.`]

        if (action === 'clipboard_get') {
          const text = String(res.text ?? '')
          lines.push('', truncate(text || '(clipboard is empty)', 12000))
        }
        if (action === 'list_windows' && Array.isArray(res.windows)) {
          lines.push('')
          for (const w of res.windows.slice(0, 80)) lines.push(`${w.pid} · ${w.process} · "${w.title}"`)
        }
        if (res.screenshot) {
          lines.push('', `Desktop: ${res.width}×${res.height} px. Screenshot: ${shot.url}`)
        }
        const images = shot && res.screenshot ? [shot.url] : []
        return {
          output: lines.join('\n'),
          meta: { images, desktop: res.width && res.height ? { width: res.width, height: res.height } : undefined },
        }
      } finally {
        if (textFile) {
          try { await fsp.unlink(textFile) } catch {}
        }
      }
    },
  },
]

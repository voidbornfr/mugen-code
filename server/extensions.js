/**
 * VS Code extension support (VSIX packages).
 *
 * Installs `.vsix` archives locally under MUGEN_HOME/extensions after strict
 * validation (ZIP structure, size limits, path-traversal and symlink guards,
 * package.json manifest). Declarative contributions are parsed for the IDE:
 * color themes, languages, grammars, snippets, commands and configuration
 * properties. Imperative `extension.js` code is intentionally NOT executed:
 * MUGEN is a browser-based workbench, not Electron, and running untrusted
 * Node code inside the server would be a remote-code-execution hole.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { MUGEN_HOME } from './paths.js'

const EXT_ROOT = path.join(MUGEN_HOME, 'extensions')
const STATE_FILE = path.join(MUGEN_HOME, 'extensions-state.json')
const MAX_VSIX_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 1500
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 40 * 1024 * 1024
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i

function err(status, message) {
  return Object.assign(new Error(message), { status })
}

function cleanText(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanStringArray(value, maxItems = 40, maxLen = 80) {
  if (!Array.isArray(value)) return []
  return value.slice(0, maxItems).map((v) => cleanText(v, maxLen)).filter(Boolean)
}

function sanitizeId(publisher, name) {
  const raw = `${publisher || ''}.${name || ''}`.toLowerCase()
  const id = raw.replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/[.-]+$/g, '').slice(0, 80)
  if (!ID_RE.test(id) || id.includes('..')) {
    throw err(400, 'The extension manifest needs a valid publisher and name.')
  }
  return id
}

/* --------------------------------- State ---------------------------------- */

function ensureDir() {
  try { fs.mkdirSync(EXT_ROOT, { recursive: true }) } catch {}
}

function readState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

function writeState(state) {
  try {
    const tmp = `${STATE_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, STATE_FILE)
  } catch {
    // Non-fatal: defaults apply on next start.
  }
}

/* ------------------------------ ZIP parsing ------------------------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function readZipEntries(buf) {
  if (buf.length < 22) throw err(400, 'That file is not a valid VSIX/ZIP archive.')
  const min = Math.max(0, buf.length - 65557)
  let eocd = -1
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw err(400, 'That file is not a valid VSIX/ZIP archive.')
  const disk = buf.readUInt16LE(eocd + 4)
  const cdDisk = buf.readUInt16LE(eocd + 6)
  const entriesDisk = buf.readUInt16LE(eocd + 8)
  const entriesTotal = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (disk !== 0 || cdDisk !== 0 || entriesDisk !== entriesTotal) throw err(400, 'Multi-disk ZIP archives are not supported.')
  if (entriesTotal > MAX_ENTRIES) throw err(413, 'The extension package contains too many files.')
  if (cdOffset + cdSize > buf.length) throw err(400, 'Corrupt ZIP central directory.')

  const files = new Map()
  let cursor = cdOffset
  let total = 0
  for (let i = 0; i < entriesTotal; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) throw err(400, 'Corrupt ZIP central directory entry.')
    const flags = buf.readUInt16LE(cursor + 8)
    const method = buf.readUInt16LE(cursor + 10)
    const crc = buf.readUInt32LE(cursor + 16)
    const compSize = buf.readUInt32LE(cursor + 20)
    const uncompSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const extAttr = buf.readUInt32LE(cursor + 38)
    const localOffset = buf.readUInt32LE(cursor + 42)
    if (cursor + 46 + nameLen + extraLen + commentLen > buf.length) throw err(400, 'Corrupt ZIP entry name.')
    if (flags & 0x0001) throw err(400, 'Encrypted ZIP entries are not supported.')
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue
    // Reject symlinks encoded in the unix mode bits.
    if (((extAttr >>> 16) & 0xf000) === 0xa000) throw err(400, 'Extension packages may not contain symbolic links.')
    // Only the VSIX payload folder (extension/) is used; ignore everything else.
    let rel = name.replace(/\\/g, '/')
    if (rel === 'extension.vsixmanifest') continue
    if (!rel.startsWith('extension/')) continue
    rel = rel.slice('extension/'.length)
    if (!rel || rel.startsWith('/') || rel.includes('\0') || rel.includes(':') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      throw err(400, 'The extension package contains an unsafe path.')
    }
    if (method !== 0 && method !== 8) throw err(400, `Unsupported ZIP compression method (${method}).`)
    if (uncompSize > MAX_FILE_BYTES) throw err(413, `Extension file "${rel}" is too large.`)
    total += uncompSize
    if (total > MAX_TOTAL_BYTES) throw err(413, 'The extension package expands to too much data.')
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw err(400, 'Corrupt ZIP local header.')
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > buf.length) throw err(400, 'Corrupt ZIP entry data.')
    const compressed = buf.subarray(dataStart, dataStart + compSize)
    let data
    try {
      data = method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed, { maxOutputLength: MAX_FILE_BYTES })
    } catch {
      throw err(400, `Could not decompress "${rel}".`)
    }
    if (data.length > MAX_FILE_BYTES || data.length > MAX_TOTAL_BYTES) throw err(413, 'The extension package expands to too much data.')
    if (data.length !== uncompSize) throw err(400, `Corrupt ZIP entry size for "${rel}".`)
    if (crc32(data) !== crc) throw err(400, `Checksum mismatch for "${rel}".`)
    files.set(rel, data)
  }
  return files
}

/* --------------------------- Contribution parsing -------------------------- */

function resolveInside(root, rel) {
  const abs = path.resolve(root, String(rel || ''))
  const base = path.resolve(root)
  if (abs !== base && !abs.startsWith(base + path.sep)) return null
  return abs
}

function loadJsonAsset(extDir, rel, maxBytes = 1024 * 1024) {
  const abs = resolveInside(extDir, rel)
  if (!abs) return null
  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile() || stat.size > maxBytes) return null
    return JSON.parse(fs.readFileSync(abs, 'utf8'))
  } catch {
    return null
  }
}

function cleanColor(value) {
  const s = String(value || '').trim()
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s.toLowerCase() : ''
}

function parseThemes(contributes, extDir) {
  const list = Array.isArray(contributes.themes) ? contributes.themes.slice(0, 30) : []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rel = typeof item.path === 'string' ? item.path : ''
    const theme = rel ? loadJsonAsset(extDir, rel, 2 * 1024 * 1024) : null
    const colors = {}
    if (theme && theme.colors && typeof theme.colors === 'object' && !Array.isArray(theme.colors)) {
      for (const [k, v] of Object.entries(theme.colors).slice(0, 600)) {
        if (!/^[A-Za-z0-9._-]{1,80}$/.test(k)) continue
        const c = cleanColor(v)
        if (c) colors[k] = c
      }
    }
    const uiTheme = cleanText(item.uiTheme, 40)
    const type = theme?.type === 'light' || theme?.type === 'dark'
      ? theme.type
      : uiTheme === 'vs' ? 'light' : uiTheme === 'hc-light' ? 'light' : uiTheme.startsWith('hc') ? 'high-contrast' : 'dark'
    out.push({
      id: `${cleanText(item.label, 60) || rel || 'theme'}`,
      label: cleanText(item.label, 80) || cleanText(rel, 80) || 'Extension theme',
      uiTheme,
      type,
      path: cleanText(rel, 240),
      colors,
      hasTokens: Array.isArray(theme?.tokenColors) && theme.tokenColors.length > 0,
    })
  }
  return out
}

function parseLanguages(contributes) {
  const list = Array.isArray(contributes.languages) ? contributes.languages.slice(0, 60) : []
  return list.filter((l) => l && typeof l === 'object').map((l) => ({
    id: cleanText(l.id, 60).toLowerCase().replace(/[^a-z0-9_+#.-]/g, ''),
    aliases: cleanStringArray(l.aliases, 12, 40),
    extensions: cleanStringArray(l.extensions, 40, 20).map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)),
    filenames: cleanStringArray(l.filenames, 20, 80),
  })).filter((l) => l.id)
}

function parseCommands(contributes) {
  const list = Array.isArray(contributes.commands) ? contributes.commands.slice(0, 200) : []
  return list.filter((c) => c && typeof c === 'object').map((c) => ({
    command: cleanText(c.command, 120),
    title: cleanText(c.title, 100) || cleanText(c.command, 100),
    category: cleanText(c.category, 60),
  })).filter((c) => /^[A-Za-z0-9._-]{1,120}$/.test(c.command))
}

function cleanBody(value, max = 2000) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, max)
}

function parseSnippets(contributes, extDir) {
  const list = Array.isArray(contributes.snippets) ? contributes.snippets.slice(0, 60) : []
  const out = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string') continue
    const data = loadJsonAsset(extDir, item.path, 512 * 1024)
    const names = []
    const items = []
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [name, def] of Object.entries(data).slice(0, 120)) {
        names.push(cleanText(name, 60))
        if (!def || typeof def !== 'object' || Array.isArray(def)) continue
        const prefixes = (Array.isArray(def.prefix) ? def.prefix : [def.prefix])
          .filter((p) => typeof p === 'string' && p.trim())
          .map((p) => cleanText(p, 40).replace(/\s+/g, ''))
          .filter(Boolean)
        const prefix = prefixes[0]
        if (!prefix) continue
        let body = def.body
        if (Array.isArray(body)) body = body.map((line) => (typeof line === 'string' ? line : '')).join('\n')
        if (typeof body !== 'string' || !body.trim()) continue
        items.push({ prefix, body: cleanBody(body), description: cleanText(def.description || name, 120) })
        if (items.length >= 80) break
      }
    }
    out.push({ language: cleanText(item.language, 40) || 'plaintext', names, items })
  }
  return out
}

function parseConfiguration(contributes) {
  const conf = contributes.configuration
  const blocks = Array.isArray(conf) ? conf : conf && typeof conf === 'object' ? [conf] : []
  const props = []
  for (const block of blocks.slice(0, 20)) {
    const p = block && typeof block === 'object' ? block.properties : null
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue
    for (const [key, def] of Object.entries(p).slice(0, 120)) {
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(key) || !def || typeof def !== 'object') continue
      const type = ['string', 'number', 'boolean', 'array', 'object'].includes(def.type) ? def.type : 'string'
      let defVal = def.default
      if (defVal !== undefined && typeof defVal !== 'object') {
        defVal = typeof defVal === 'string' ? cleanText(defVal, 200) : Boolean(defVal)
      } else defVal = undefined
      props.push({
        key,
        type,
        title: cleanText(def.markdownDescription || def.description || key, 160),
        description: cleanText(def.description || '', 400),
        default: defVal,
        enum: cleanStringArray(def.enum, 20, 60),
      })
    }
  }
  return props.slice(0, 200)
}

function parseManifest(extDir) {
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
  if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string' || typeof pkg.version !== 'string') return null
  let id
  try { id = sanitizeId(pkg.publisher, pkg.name) } catch { return null }
  const contributes = pkg.contributes && typeof pkg.contributes === 'object' && !Array.isArray(pkg.contributes) ? pkg.contributes : {}
  const repository = typeof pkg.repository === 'string' ? pkg.repository : typeof pkg.repository?.url === 'string' ? pkg.repository.url : ''
  const keybindings = Array.isArray(contributes.keybindings) ? contributes.keybindings.slice(0, 200) : []
  const grammars = Array.isArray(contributes.grammars) ? contributes.grammars.slice(0, 60) : []
  const themes = parseThemes(contributes, extDir)
  const languages = parseLanguages(contributes)
  const commands = parseCommands(contributes)
  const snippets = parseSnippets(contributes, extDir)
  const configuration = parseConfiguration(contributes)
  let readme = ''
  try {
    const rd = path.join(extDir, 'README.md')
    if (fs.existsSync(rd) && fs.statSync(rd).isFile() && fs.statSync(rd).size < 60_000) {
      readme = fs.readFileSync(rd, 'utf8').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, 20_000)
    }
  } catch {}
  return {
    id,
    name: cleanText(pkg.name, 80),
    displayName: cleanText(pkg.displayName || pkg.name, 80),
    version: cleanText(pkg.version, 40),
    publisher: cleanText(pkg.publisher || '', 60),
    description: cleanText(pkg.description, 400),
    icon: typeof pkg.icon === 'string' ? cleanText(pkg.icon, 200) : '',
    categories: cleanStringArray(pkg.categories, 12, 40),
    keywords: cleanStringArray(pkg.keywords, 12, 40),
    license: cleanText(typeof pkg.license === 'string' ? pkg.license : pkg.license?.type || '', 40),
    repository: cleanText(repository, 240),
    engines: pkg.engines && typeof pkg.engines === 'object' ? { vscode: cleanText(pkg.engines.vscode, 40) } : undefined,
    readme,
    contributes: {
      themes,
      languages,
      grammars: grammars.filter((g) => g && typeof g === 'object').map((g) => ({
        language: cleanText(g.language, 40), scopeName: cleanText(g.scopeName, 120), path: cleanText(g.path, 240),
      })),
      snippets,
      commands,
      configuration,
      keybindings: keybindings.filter((k) => k && typeof k === 'object').map((k) => ({
        key: cleanText(k.key, 60), command: cleanText(k.command, 120), when: cleanText(k.when, 120),
      })),
    },
  }
}

/* --------------------------------- Public --------------------------------- */

export function listExtensions() {
  ensureDir()
  const state = readState()
  const out = []
  let names = []
  try { names = fs.readdirSync(EXT_ROOT, { withFileTypes: true }) } catch {}
  for (const entry of names) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || !ID_RE.test(entry.name)) continue
    const dir = path.join(EXT_ROOT, entry.name)
    const manifest = parseManifest(dir)
    if (!manifest || manifest.id !== entry.name) continue
    let installedAt = 0
    try { installedAt = fs.statSync(path.join(dir, 'package.json')).mtimeMs } catch {}
    out.push({ ...manifest, enabled: state[entry.name] !== false, installedAt })
  }
  out.sort((a, b) => a.displayName.localeCompare(b.displayName))
  return out
}

export function installExtension({ filename, dataBase64 } = {}) {
  const fname = cleanText(filename || 'extension.vsix', 160)
  if (!/\.vsix$/i.test(fname)) throw err(400, 'Choose a .vsix extension package.')
  const b64 = String(dataBase64 || '').replace(/\s+/g, '')
  if (!b64 || b64.length > Math.ceil(MAX_VSIX_BYTES / 3) * 4 + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw err(400, b64.length ? 'The extension package is too large (max 24 MB).' : 'The extension package is empty.')
  }
  const buf = Buffer.from(b64, 'base64')
  if (!buf.length) throw err(400, 'The extension package is empty.')
  if (buf.length > MAX_VSIX_BYTES) throw err(413, 'The extension package is too large (max 24 MB).')

  const files = readZipEntries(buf)
  if (!files.has('package.json')) throw err(400, 'This VSIX does not contain an extension/package.json manifest.')
  let pkg
  try {
    if (files.get('package.json').length > 256 * 1024) throw new Error('too large')
    pkg = JSON.parse(files.get('package.json').toString('utf8'))
  } catch {
    throw err(400, 'The extension package.json manifest is not valid JSON.')
  }
  if (!pkg || typeof pkg !== 'object' || !pkg.name || typeof pkg.name !== 'string' || !pkg.version || typeof pkg.version !== 'string') {
    throw err(400, 'The extension manifest must include name and version.')
  }
  if (typeof pkg.publisher !== 'string' || !pkg.publisher.trim()) {
    throw err(400, 'The extension manifest must include a publisher.')
  }
  const id = sanitizeId(pkg.publisher, pkg.name)

  ensureDir()
  const stage = fs.mkdtempSync(path.join(EXT_ROOT, '.stage-'))
  const old = path.join(EXT_ROOT, `.old-${id}-${Date.now().toString(36)}`)
  const dest = path.join(EXT_ROOT, id)
  try {
    const stageReal = path.resolve(stage)
    for (const [rel, data] of files) {
      const abs = path.resolve(stage, ...rel.split('/'))
      if (!abs.startsWith(stageReal + path.sep)) throw err(400, 'The extension package contains an unsafe path.')
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, data)
    }
    // Verify the staged manifest parses to the same identity before swapping in.
    const staged = parseManifest(stage)
    if (!staged || staged.id !== id) throw err(400, 'The extension manifest could not be validated.')
    let hadOld = false
    if (fs.existsSync(dest)) {
      fs.renameSync(dest, old)
      hadOld = true
    }
    try {
      fs.renameSync(stage, dest)
    } catch (e) {
      if (hadOld && fs.existsSync(old) && !fs.existsSync(dest)) {
        try { fs.renameSync(old, dest) } catch {}
      }
      throw e
    }
    if (hadOld) { try { fs.rmSync(old, { recursive: true, force: true }) } catch {} }
  } catch (e) {
    try { fs.rmSync(stage, { recursive: true, force: true }) } catch {}
    throw e
  }

  const state = readState()
  state[id] = { enabled: true }
  writeState(state)
  const extensions = listExtensions()
  return { extension: extensions.find((x) => x.id === id) || null, extensions }
}

export function uninstallExtension(id) {
  const clean = String(id || '')
  if (!ID_RE.test(clean)) throw err(400, 'Invalid extension id.')
  const dir = path.join(EXT_ROOT, clean)
  if (!fs.existsSync(dir)) throw err(404, 'Extension is not installed.')
  fs.rmSync(dir, { recursive: true, force: true })
  const state = readState()
  delete state[clean]
  writeState(state)
  return { ok: true, extensions: listExtensions() }
}

export function setExtensionEnabled(id, enabled) {
  const clean = String(id || '')
  if (!ID_RE.test(clean)) throw err(400, 'Invalid extension id.')
  if (!fs.existsSync(path.join(EXT_ROOT, clean, 'package.json'))) throw err(404, 'Extension is not installed.')
  const state = readState()
  state[clean] = { ...(state[clean] && typeof state[clean] === 'object' ? state[clean] : {}), enabled: Boolean(enabled) }
  writeState(state)
  return { ok: true, extensions: listExtensions() }
}

const PREBUILT_CATALOG = [
  {
    id: 'zhuangtongfa.material-theme',
    name: 'material-theme',
    displayName: 'One Dark Pro',
    publisher: 'zhuangtongfa',
    version: '3.17.1',
    description: 'Atom’s iconic One Dark theme for VS Code with balanced syntax colors.',
    categories: ['Themes'],
    keywords: ['theme', 'one dark', 'dark'],
    theme: {
      label: 'One Dark Pro',
      uiTheme: 'vs-dark',
      colors: {
        'editor.background': '#282c34',
        'sideBar.background': '#21252b',
        'editor.foreground': '#abb2bf',
        'button.background': '#61afef',
      },
    },
  },
  {
    id: 'dracula-theme.theme-dracula',
    name: 'theme-dracula',
    displayName: 'Dracula Official',
    publisher: 'dracula-theme',
    version: '2.25.1',
    description: 'Official Dracula dark theme with vibrant purple and cyan accents.',
    categories: ['Themes'],
    keywords: ['theme', 'dracula', 'dark'],
    theme: {
      label: 'Dracula',
      uiTheme: 'vs-dark',
      colors: {
        'editor.background': '#282a36',
        'sideBar.background': '#21222c',
        'editor.foreground': '#f8f8f2',
        'button.background': '#bd93f9',
      },
    },
  },
  {
    id: 'github.github-vscode-theme',
    name: 'github-vscode-theme',
    displayName: 'GitHub Dark Default',
    publisher: 'GitHub',
    version: '6.3.5',
    description: 'Official GitHub Dark theme for VS Code.',
    categories: ['Themes'],
    keywords: ['theme', 'github', 'dark'],
    theme: {
      label: 'GitHub Dark Default',
      uiTheme: 'vs-dark',
      colors: {
        'editor.background': '#0d1117',
        'sideBar.background': '#010409',
        'editor.foreground': '#e6edf3',
        'button.background': '#58a6ff',
      },
    },
  },
  {
    id: 'enkia.tokyo-night',
    name: 'tokyo-night',
    displayName: 'Tokyo Night',
    publisher: 'enkia',
    version: '1.0.9',
    description: 'Clean dark theme celebrating the lights of Downtown Tokyo at night.',
    categories: ['Themes'],
    keywords: ['theme', 'tokyo', 'night'],
    theme: {
      label: 'Tokyo Night',
      uiTheme: 'vs-dark',
      colors: {
        'editor.background': '#1a1b26',
        'sideBar.background': '#16161e',
        'editor.foreground': '#c0caf5',
        'button.background': '#7aa2f7',
      },
    },
  },
  {
    id: 'esbenp.prettier-vscode',
    name: 'prettier-vscode',
    displayName: 'Prettier - Code formatter',
    publisher: 'esbenp',
    version: '11.0.0',
    description: 'Format JSON, TypeScript, JavaScript, CSS, and HTML in the IDE editor.',
    categories: ['Formatters'],
    keywords: ['prettier', 'format', 'formatter'],
    commands: [{ command: 'prettier.formatDocument', title: 'Format Document', category: 'Prettier' }],
  },
  {
    id: 'dbaeumer.vscode-eslint',
    name: 'vscode-eslint',
    displayName: 'ESLint',
    publisher: 'Microsoft',
    version: '3.0.10',
    description: 'Live syntax & bracket diagnostics in the IDE editor.',
    categories: ['Linters'],
    keywords: ['eslint', 'lint', 'diagnostics'],
    commands: [{ command: 'eslint.showOutputChannel', title: 'Show Diagnostics', category: 'ESLint' }],
  },
  {
    id: 'eamodio.gitlens',
    name: 'gitlens',
    displayName: 'GitLens — Git supercharged',
    publisher: 'GitKraken',
    version: '15.6.0',
    description: 'Supercharge Git inside MUGEN IDE with commit & diff insights.',
    categories: ['SCM Providers', 'Other'],
    keywords: ['git', 'gitlens', 'diff', 'blame'],
    commands: [{ command: 'gitlens.showQuickCommitDetails', title: 'Inspect Git Status', category: 'GitLens' }],
  },
  {
    id: 'vscode-icons-team.vscode-icons',
    name: 'vscode-icons',
    displayName: 'VS Code Icons',
    publisher: 'vscode-icons-team',
    version: '12.9.0',
    description: 'Rich file and folder icons for Explorer and Editor tabs.',
    categories: ['Themes'],
    keywords: ['icons', 'file icons', 'folder icons'],
  },
  {
    id: 'ms-python.python',
    name: 'python',
    displayName: 'Python',
    publisher: 'Microsoft',
    version: '2024.16.0',
    description: 'Python language support and helpful Tab code snippets.',
    categories: ['Programming Languages'],
    keywords: ['python', 'py', 'snippets'],
    languages: [{ id: 'python', aliases: ['Python'], extensions: ['.py', '.pyw'] }],
    snippets: {
      language: 'python',
      entries: {
        'def function': { prefix: 'def', body: ['def ${1:name}(${2:args}):', '  ${3:pass}'], description: 'Define a Python function' },
        'if main': { prefix: 'ifmain', body: ['if __name__ == "__main__":', '  ${1:main()}'], description: 'Python __main__ guard' },
      },
    },
  },
  {
    id: 'prisma.prisma',
    name: 'prisma',
    displayName: 'Prisma',
    publisher: 'Prisma',
    version: '5.20.0',
    description: 'Syntax support and schema snippets for Prisma (.prisma) files.',
    categories: ['Programming Languages', 'Formatters'],
    keywords: ['prisma', 'orm', 'database', 'schema'],
    languages: [{ id: 'prisma', aliases: ['Prisma'], extensions: ['.prisma'] }],
    snippets: {
      language: 'prisma',
      entries: {
        'Prisma Model': { prefix: 'model', body: ['model ${1:User} {', '  id Int @id @default(autoincrement())', '  ${2:name} String', '}'], description: 'Prisma model block' },
      },
    },
  },
  {
    id: 'ms-azuretools.vscode-docker',
    name: 'vscode-docker',
    displayName: 'Docker',
    publisher: 'Microsoft',
    version: '1.29.3',
    description: 'Dockerfile language support and container snippets.',
    categories: ['Other'],
    keywords: ['docker', 'container', 'dockerfile'],
    languages: [{ id: 'dockerfile', aliases: ['Dockerfile'], extensions: ['.dockerfile'], filenames: ['Dockerfile'] }],
    snippets: {
      language: 'dockerfile',
      entries: {
        'Node Dockerfile': { prefix: 'node-docker', body: ['FROM node:22-alpine', 'WORKDIR /app', 'COPY package*.json ./', 'RUN npm ci --omit=dev', 'COPY . .', 'CMD ["node", "server/index.js"]'], description: 'Node.js Dockerfile template' },
      },
    },
  },
]

export function listPrebuiltExtensions() {
  const installedIds = new Set(listExtensions().map((e) => e.id))
  return PREBUILT_CATALOG.map((item) => ({
    id: item.id,
    displayName: item.displayName,
    publisher: item.publisher,
    version: item.version,
    description: item.description,
    categories: item.categories,
    keywords: item.keywords,
    colors: item.theme?.colors || null,
    features: [
      ...(item.theme ? [`Color theme: ${item.theme.label}`] : []),
      ...(item.commands ? item.commands.map((c) => `Command: ${c.title}`) : []),
      ...(item.languages ? item.languages.map((l) => `Language: ${l.aliases?.[0] || l.id}`) : []),
      ...(item.snippets ? [`Snippets: ${Object.keys(item.snippets.entries).join(', ')}`] : []),
    ],
    installed: installedIds.has(item.id),
  }))
}

export function installPrebuiltExtension(id) {
  const item = PREBUILT_CATALOG.find((x) => x.id === id)
  if (!item) throw err(404, `Unknown prebuilt extension: ${id}`)
  ensureDir()
  const destDir = path.join(EXT_ROOT, item.id)
  fs.mkdirSync(destDir, { recursive: true })

  const contributes = {}
  if (item.theme) {
    fs.mkdirSync(path.join(destDir, 'themes'), { recursive: true })
    fs.writeFileSync(
      path.join(destDir, 'themes', 'theme.json'),
      JSON.stringify({ name: item.theme.label, type: 'dark', colors: item.theme.colors }, null, 2),
      'utf8',
    )
    contributes.themes = [{ label: item.theme.label, uiTheme: item.theme.uiTheme, path: './themes/theme.json' }]
  }
  if (item.languages) contributes.languages = item.languages
  if (item.commands) contributes.commands = item.commands
  if (item.snippets) {
    fs.mkdirSync(path.join(destDir, 'snippets'), { recursive: true })
    fs.writeFileSync(path.join(destDir, 'snippets', 'snippets.json'), JSON.stringify(item.snippets.entries, null, 2), 'utf8')
    contributes.snippets = [{ language: item.snippets.language, path: './snippets/snippets.json' }]
  }

  // The manifest publisher + name must sanitize to the exact catalog id,
  // otherwise listExtensions() ignores the folder after install.
  const dot = item.id.indexOf('.')
  const idPublisher = dot > 0 ? item.id.slice(0, dot) : item.publisher
  const idName = dot > 0 ? item.id.slice(dot + 1) : item.name
  const pkg = {
    name: idName,
    displayName: item.displayName,
    publisher: idPublisher,
    version: item.version,
    description: item.description,
    categories: item.categories,
    keywords: item.keywords,
    contributes,
  }
  fs.writeFileSync(path.join(destDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8')

  const state = readState()
  state[item.id] = { enabled: true, installedAt: Date.now(), source: 'prebuilt' }
  writeState(state)
  const extensions = listExtensions()
  return {
    extension: extensions.find((x) => x.id === item.id) || null,
    extensions,
    prebuilt: listPrebuiltExtensions(),
  }
}

export async function searchMarketplaceExtensions(query = '') {
  const q = String(query || '').trim()
  if (!q) return []
  const url = `https://open-vsx.org/api/-/search?query=${encodeURIComponent(q)}&size=16&sortBy=relevance`
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) return []
  const data = await res.json().catch(() => null)
  const items = Array.isArray(data?.extensions) ? data.extensions : []
  const installedIds = new Set(listExtensions().map((e) => e.id.toLowerCase()))
  return items.map((e) => {
    const id = `${e.namespace}.${e.name}`
    const dl = e.files?.download || `https://open-vsx.org/api/${encodeURIComponent(e.namespace)}/${encodeURIComponent(e.name)}/${encodeURIComponent(e.version || 'latest')}/file/${encodeURIComponent(id)}-${encodeURIComponent(e.version || 'latest')}.vsix`
    return {
      id,
      displayName: String(e.displayName || e.name || id),
      publisher: String(e.namespace || ''),
      version: String(e.version || ''),
      description: String(e.description || ''),
      iconUrl: String(e.files?.icon || ''),
      downloadUrl: dl,
      installed: installedIds.has(id.toLowerCase()),
    }
  })
}

export async function installExtensionFromUrl(downloadUrl, id = 'extension') {
  const raw = String(downloadUrl || '').trim()
  let parsed
  try { parsed = new URL(raw) } catch { throw err(400, 'That marketplace download URL is not valid.') }
  if (parsed.protocol !== 'https:' || !(parsed.hostname === 'open-vsx.org' || parsed.hostname.endsWith('.open-vsx.org') || parsed.hostname === 'open-vsx.org')) {
    throw err(400, 'Only https://open-vsx.org/ VSIX downloads are supported.')
  }
  const res = await fetch(raw, { redirect: 'follow', signal: AbortSignal.timeout(120_000) })
  if (!res.ok) throw err(502, `Marketplace download failed (${res.status}).`)
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > MAX_VSIX_BYTES) throw err(413, `This extension is too large (${Math.round(declared / 1048576)} MB). The limit is 64 MB.`)
  const chunks = []
  let total = 0
  if (res.body) {
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk)
      total += buf.length
      if (total > MAX_VSIX_BYTES) throw err(413, 'This extension is larger than the 64 MB limit.')
      chunks.push(buf)
    }
  }
  const buf = Buffer.concat(chunks)
  if (!buf.length) throw err(400, 'Downloaded VSIX is empty.')
  return installExtension({ filename: `${String(id || 'extension').replace(/[^a-z0-9._-]+/gi, '-')}.vsix`, dataBase64: buf.toString('base64') })
}

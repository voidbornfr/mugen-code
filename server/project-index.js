/**
 * Recursive project indexer.
 *
 * Builds a bounded, structured picture of a workspace: language mix, key
 * symbols (functions/classes/types/exports), imports, package manifests and
 * their scripts/dependencies, and git state. No external binaries required —
 * every signal comes from reading bounded text slices of files inside the
 * workspace. Heavy folders (node_modules, .git, dist, venvs, …) are skipped.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { SKIP_DIRS } from './tools/fs.js'

const MAX_FILES = 4000
const MAX_DEPTH = 12
const MAX_SCAN_BYTES = 300_000
const MAX_SYMBOLS_PER_FILE = 60

const LANG_BY_EXT = {
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript',
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  py: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', kts: 'Kotlin',
  c: 'C', h: 'C/C++', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++', cs: 'C#', swift: 'Swift',
  php: 'PHP', lua: 'Lua', dart: 'Dart', scala: 'Scala', ex: 'Elixir', exs: 'Elixir', hs: 'Haskell',
  vue: 'Vue', svelte: 'Svelte', html: 'HTML', css: 'CSS', scss: 'SCSS', less: 'LESS',
  md: 'Markdown', mdx: 'MDX', txt: 'Text', json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML',
  sh: 'Shell', bash: 'Shell', ps1: 'PowerShell', bat: 'Batch', cmd: 'Batch', sql: 'SQL',
  xml: 'XML', svg: 'SVG', graphql: 'GraphQL', proto: 'Protobuf', zig: 'Zig', nim: 'Nim',
}
const CODE_LANGS = new Set([
  'JavaScript', 'TypeScript', 'Python', 'Ruby', 'Go', 'Rust', 'Java', 'Kotlin', 'C', 'C/C++', 'C++',
  'C#', 'Swift', 'PHP', 'Lua', 'Dart', 'Scala', 'Elixir', 'Haskell', 'Vue', 'Svelte', 'Zig', 'Nim',
])

export function languageOf(file) {
  const base = path.basename(file).toLowerCase()
  if (base === 'dockerfile') return 'Dockerfile'
  if (base === 'makefile') return 'Makefile'
  const ext = base.includes('.') ? base.split('.').pop() : ''
  return LANG_BY_EXT[ext] || 'Other'
}

/* ----------------------------- Symbol extraction --------------------------- */

const EXPORT_DECL = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/g
const TOP_DECL = /^(?:async\s+)?(?:function\*?|class|interface|type|enum|struct|trait|impl|fn|func|def|module|protocol|actor|extension|object|record|union)\s+([A-Za-z_$][\w$]*)/g
const METHOD_DECL = /^\s{2,}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*(?:(?:function)\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::\s*[^={]+)?\{\s*$/gm
const PY_DEF = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/gm
const GO_FUNC = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm
const RS_ITEM = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|mod|const|static)\s+([A-Za-z_]\w*)/gm
const CODE_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'function', 'constructor', 'try', 'do', 'with', 'new', 'typeof'])

function addSymbol(list, seen, name, kind, line) {
  if (!name || CODE_KEYWORDS.has(name) || seen.has(name)) return
  const clean = String(name).replace(/^[?\s]+/, '').trim()
  if (!clean || seen.has(clean)) return
  if (list.length >= MAX_SYMBOLS_PER_FILE) return
  seen.add(clean)
  list.push({ name: clean, kind, line })
}

export function extractSymbols(text, language) {
  const out = []
  const seen = new Set()
  const lines = text.split(/\r?\n/)
  const add = (name, kind, i) => addSymbol(out, seen, name, kind, i + 1)
  if (language === 'Python') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/.exec(lines[i])
      if (!m) continue
      const depth = m[1].length
      if (depth > 8) continue
      add(m[3], depth === 0 ? (m[2] === 'class' ? 'class' : 'function') : 'method', i)
    }
    return out
  }
  if (language === 'Go') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(lines[i])
      if (m) add(m[1], 'func', i)
      const t = /^type\s+([A-Za-z_]\w*)/.exec(lines[i])
      if (t) add(t[1], 'type', i)
    }
    return out
  }
  if (language === 'Rust') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|mod|const|static)\s+([A-Za-z_]\w*)/.exec(lines[i])
      if (m) add(m[1], 'rust', i)
    }
    return out
  }
  if (language === 'Ruby') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(?:def|class|module)\s+([A-Za-z_]\w*[?!]?)/.exec(lines[i])
      if (m) add(m[1], 'ruby', i)
    }
    return out
  }
  // JS / TS / Vue / Svelte: exported names and top-level declarations, then class methods.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    EXPORT_DECL.lastIndex = 0
    let m = EXPORT_DECL.exec(line)
    if (m) { add(m[1], 'export', i); continue }
    TOP_DECL.lastIndex = 0
    m = TOP_DECL.exec(line)
    if (m) { add(m[1], 'decl', i); continue }
  }
  if (language === 'JavaScript' || language === 'TypeScript' || language === 'Vue' || language === 'Svelte') {
    for (let i = 0; i < lines.length; i++) {
      const mm = /^\s+((?:public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*)([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^={]+)?\{\s*$/.exec(lines[i])
      if (mm && /\b(public|private|protected|static|async|get|set)\b/.test(mm[1])) add(mm[2], 'method', i)
    }
  }
  if (language === 'C' || language === 'C++' || language === 'C/C++' || language === 'Java' || language === 'C#') {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:[A-Za-z_][\w:<>~*&\s]*?)\s+([A-Za-z_~][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{/.exec(lines[i])
      if (m) add(m[1], 'function', i)
    }
  }
  return out
}

/* ------------------------------ Imports / deps ------------------------------ */

export function extractImports(text, language) {
  const out = new Set()
  if (['JavaScript', 'TypeScript', 'Vue', 'Svelte'].includes(language)) {
    for (const m of text.matchAll(/(?:^|\n)\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) out.add(m[1])
    for (const m of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.add(m[1])
    for (const m of text.matchAll(/(?:^|\n)\s*export\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g)) out.add(m[1])
  } else if (language === 'Python') {
    for (const m of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) out.add(m[1] || m[2])
  } else if (language === 'Go') {
    for (const m of text.matchAll(/^\s*"([\w./-]+)"\s*$/gm)) out.add(m[1])
    for (const m of text.matchAll(/^\s*import\s+(?:[\w.]+\s+)?"([^"]+)"/gm)) out.add(m[1])
  } else if (language === 'Rust') {
    for (const m of text.matchAll(/^\s*use\s+([\w:]+)/gm)) out.add(m[1])
  } else if (language === 'Ruby') {
    for (const m of text.matchAll(/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/gm)) out.add(m[1])
  }
  return [...out].slice(0, 80)
}

function packageNameOf(spec, language) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('@/')) return null
  if (language === 'Python') {
    if (spec.startsWith('.')) return null
    return spec.split('.')[0]
  }
  if (language === 'Go') return spec.includes('.') ? spec.split('/').slice(0, 3).join('/') : null
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/')
  if (spec.startsWith('~')) return null
  return spec.split('/')[0]
}

/* --------------------------------- Manifests -------------------------------- */

async function readJson(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')) } catch { return null }
}

export async function readManifests(root) {
  const manifests = []
  const add = (m) => { if (m) manifests.push(m) }

  const pkg = await readJson(path.join(root, 'package.json'))
  if (pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
    let lock = null
    for (const [name, manager] of [['package-lock.json', 'npm'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun']]) {
      if (fs.existsSync(path.join(root, name))) { lock = manager; break }
    }
    add({
      kind: 'node', file: 'package.json', name: pkg.name || path.basename(root), version: pkg.version || null,
      scripts: pkg.scripts || {}, dependencies: deps, packageManager: pkg.packageManager || lock || 'npm',
      type: pkg.type || 'commonjs', engines: pkg.engines || null,
    })
  }
  for (const [file, kind] of [['pyproject.toml', 'python'], ['requirements.txt', 'python'], ['Pipfile', 'python'], ['setup.py', 'python']]) {
    const full = path.join(root, file)
    if (!fs.existsSync(full)) continue
    const text = await fsp.readFile(full, 'utf8').catch(() => '')
    const deps = []
    if (file === 'requirements.txt') {
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*([A-Za-z0-9_.-]+)\s*(?:[=<>!~]=?.*)?$/.exec(line)
        if (m && !line.trim().startsWith('#')) deps.push(m[1])
      }
    } else if (file === 'pyproject.toml') {
      const block = /dependencies\s*=\s*\[([\s\S]*?)\]/.exec(text)
      if (block) for (const m of block[1].matchAll(/["']([A-Za-z0-9_.-]+)/g)) deps.push(m[1])
      for (const m of text.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=\s*["'][^"']*["']/gm)) deps.push(m[1])
    } else {
      for (const m of text.matchAll(/["']([A-Za-z0-9_.-]+)\s*(?:[=<>!~]=?[^"']*)?["']/g)) deps.push(m[1])
    }
    add({ kind, file, dependencies: [...new Set(deps)].slice(0, 120), scripts: {} })
  }
  const goMod = path.join(root, 'go.mod')
  if (fs.existsSync(goMod)) {
    const text = await fsp.readFile(goMod, 'utf8').catch(() => '')
    const mod = /^module\s+(\S+)/m.exec(text)?.[1] || null
    const go = /^go\s+(\S+)/m.exec(text)?.[1] || null
    const deps = [...text.matchAll(/^\s*(?:require\s+)?([\w./-]+\.[\w./-]+)\s+v[\w.+-]+/gm)].map((m) => m[1])
    add({ kind: 'go', file: 'go.mod', name: mod, version: go, dependencies: [...new Set(deps)], scripts: {} })
  }
  const cargo = path.join(root, 'Cargo.toml')
  if (fs.existsSync(cargo)) {
    const text = await fsp.readFile(cargo, 'utf8').catch(() => '')
    const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(text)?.[1] || null
    add({ kind: 'rust', file: 'Cargo.toml', name, dependencies: [], scripts: {} })
  }
  const csproj = (await fsp.readdir(root).catch(() => [])).filter((f) => f.endsWith('.csproj') || f.endsWith('.sln'))
  if (csproj.length) add({ kind: 'dotnet', file: csproj[0], files: csproj, dependencies: [], scripts: {} })
  for (const [file, kind] of [['Makefile', 'make'], ['Dockerfile', 'docker'], ['docker-compose.yml', 'compose'], ['docker-compose.yaml', 'compose'], ['CMakeLists.txt', 'cmake']]) {
    if (fs.existsSync(path.join(root, file))) add({ kind, file, dependencies: [], scripts: {} })
  }
  return manifests
}

/* --------------------------------- Indexing --------------------------------- */

/**
 * Recursively index a workspace. Returns a serialisable object.
 * Bounded by maxFiles/maxDepth so huge trees never block the event loop.
 */
export async function indexWorkspace(workspace, { maxFiles = MAX_FILES, maxDepth = MAX_DEPTH } = {}) {
  const root = path.resolve(workspace)
  const started = Date.now()
  const files = []
  const directories = []
  const languages = {}
  const importsByFile = {}
  const packageUsage = {}
  const errors = []
  const stack = [{ dir: root, depth: 0 }]
  let truncated = false

  while (stack.length) {
    const { dir, depth } = stack.pop()
    let entries
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch (err) { errors.push(`${path.relative(root, dir) || '.'}: ${err.code || err.message}`); continue }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const full = path.join(dir, e.name)
      const rel = path.relative(root, full).split(path.sep).join('/')
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name === '.next' || e.name === '.git') continue
        if (depth + 1 > maxDepth) { truncated = true; continue }
        directories.push(rel)
        stack.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!e.isFile()) continue
      if (files.length >= maxFiles) { truncated = true; continue }
      let stat
      try { stat = await fsp.stat(full) } catch { continue }
      const language = languageOf(e.name)
      const entry = { path: rel, name: e.name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs), language }
      if (CODE_LANGS.has(language)) languages[language] = (languages[language] || 0) + 1
      if (stat.size <= MAX_SCAN_BYTES && (CODE_LANGS.has(language) || language === 'JSON' || language === 'Markdown')) {
        try {
          const text = await fsp.readFile(full, 'utf8')
          if (!text.includes('\u0000')) {
            if (CODE_LANGS.has(language)) {
              const symbols = extractSymbols(text, language)
              if (symbols.length) entry.symbols = symbols
              const imports = extractImports(text, language)
              if (imports.length) {
                importsByFile[rel] = imports
                for (const spec of imports) {
                  const pkg = packageNameOf(spec, language)
                  if (pkg) packageUsage[pkg] = (packageUsage[pkg] || 0) + 1
                }
              }
            }
            entry.lines = text.split(/\r?\n/).length
          }
        } catch { /* unreadable file: metadata still listed */ }
      }
      files.push(entry)
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  const manifests = await readManifests(root)
  const declared = new Set()
  for (const m of manifests) for (const d of Object.keys(m.dependencies || {})) declared.add(d)
  const externalPackages = Object.entries(packageUsage)
    .map(([name, count]) => ({ name, count, declared: declared.has(name) }))
    .sort((a, b) => b.count - a.count)

  return {
    workspace: root,
    indexedAt: Date.now(),
    durationMs: Date.now() - started,
    truncated,
    limits: { maxFiles, maxDepth },
    stats: { files: files.length, directories: directories.length, languages },
    manifests,
    entryPoints: detectEntryPoints(files, manifests),
    externalPackages,
    imports: importsByFile,
    files,
    errors,
  }
}

function detectEntryPoints(files, manifests) {
  const paths = new Set(files.map((f) => f.path))
  const out = new Set()
  for (const m of manifests) {
    if (m.kind === 'node' && m.scripts?.start) {
      const start = String(m.scripts.start)
      for (const candidate of ['server/index.js', 'src/index.js', 'index.js', 'server.js', 'src/main.tsx', 'src/main.ts', 'src/main.jsx', 'src/main.js', 'src/App.tsx']) {
        if (paths.has(candidate)) out.add(candidate)
      }
      const m2 = /node\s+([^\s]+)/.exec(start)
      if (m2 && paths.has(m2[1].replace(/^\.\//, ''))) out.add(m2[1].replace(/^\.\//, ''))
    }
    if (m.kind === 'python') for (const c of ['main.py', 'app.py', 'manage.py', 'src/main.py']) if (paths.has(c)) out.add(c)
    if (m.kind === 'go') for (const f of files) if (f.path === 'main.go' || f.path.endsWith('/main.go')) out.add(f.path)
    if (m.kind === 'rust') for (const c of ['src/main.rs', 'src/lib.rs']) if (paths.has(c)) out.add(c)
  }
  for (const c of ['index.html', 'README.md']) if (paths.has(c)) out.add(c)
  return [...out]
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** Compact human/LLM-readable summary of an index. */
export function summarizeIndex(index, { maxFiles = 220, symbolsFor = 60 } = {}) {
  const lines = []
  const langStr = Object.entries(index.stats.languages).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ') || 'none detected'
  lines.push(`Workspace: ${index.workspace}`)
  lines.push(`Files indexed: ${index.stats.files} in ${index.stats.directories} folders${index.truncated ? ' (truncated at limits)' : ''} · ${langStr}`)
  if (index.manifests.length) {
    lines.push('', 'Manifests:')
    for (const m of index.manifests) {
      const bits = [m.kind, m.file, m.name ? `${m.name}${m.version ? `@${m.version}` : ''}` : null].filter(Boolean)
      lines.push(`• ${bits.join(' · ')}`)
      const scripts = Object.entries(m.scripts || {})
      if (scripts.length) lines.push(`  scripts: ${scripts.map(([k, v]) => `${k}: ${String(v).slice(0, 90)}`).join(' | ')}`)
      const deps = Object.keys(m.dependencies || {})
      if (deps.length) lines.push(`  dependencies (${deps.length}): ${deps.slice(0, 40).join(', ')}${deps.length > 40 ? ' …' : ''}`)
    }
  }
  if (index.entryPoints.length) lines.push('', `Likely entry points: ${index.entryPoints.join(', ')}`)
  if (index.externalPackages.length) {
    lines.push('', 'Packages imported most:')
    for (const p of index.externalPackages.slice(0, 30)) {
      lines.push(`• ${p.name} — ${p.count} file${p.count === 1 ? '' : 's'}${p.declared ? '' : ' (not declared in a manifest)'}`)
    }
  }
  lines.push('', `File tree (${Math.min(maxFiles, index.files.length)} of ${index.files.length} files):`)
  for (const f of index.files.slice(0, maxFiles)) {
    const meta = [f.language, fmtBytes(f.size)]
    if (f.lines) meta.push(`${f.lines} lines`)
    let line = `${f.path} — ${meta.join(', ')}`
    if (f.symbols?.length) {
      const shown = f.symbols.slice(0, 12).map((s) => s.name.replace(/\s+/g, ' ').trim())
      line += `\n    symbols: ${shown.join(', ')}${f.symbols.length > 12 ? ` (+${f.symbols.length - 12} more)` : ''}`
    }
    if (f.path.endsWith('package.json') || f.path.endsWith('.json')) {
      // JSON symbol scan is noisy; skip.
    }
    lines.push('• ' + line)
    if (lines.length > 900) { lines.push('… summary truncated to keep context small. Use search_files / list_dir for detail.'); break }
  }
  if (index.files.length > maxFiles) lines.push(`… ${index.files.length - maxFiles} more files not shown. Use list_dir on a subfolder or search_files.`)
  return lines.join('\n')
}

/** Dependency report: declared-but-missing manifests, undeclared imports, lockfiles. */
export function dependencyReport(index) {
  const declared = new Map()
  for (const m of index.manifests) for (const d of Object.keys(m.dependencies || {})) declared.set(d, m.file)
  const undeclared = index.externalPackages.filter((p) => !p.declared).slice(0, 40)
  const nodeManifest = index.manifests.find((m) => m.kind === 'node')
  const installCommand = nodeManifest?.packageManager === 'pnpm' ? 'pnpm install'
    : nodeManifest?.packageManager === 'yarn' ? 'yarn'
      : nodeManifest?.packageManager === 'bun' ? 'bun install' : 'npm install'
  return {
    declaredCount: declared.size,
    undeclared,
    installCommand: nodeManifest ? installCommand : index.manifests.some((m) => m.kind === 'python') ? 'pip install -r requirements.txt' : index.manifests.some((m) => m.kind === 'rust') ? 'cargo build' : index.manifests.some((m) => m.kind === 'go') ? 'go mod tidy' : null,
    managers: index.manifests.map((m) => ({ kind: m.kind, file: m.file })),
  }
}

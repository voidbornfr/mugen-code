import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { isSecretFile } from '../secret-files.js'
import { truncate, looksBinary, formatBytes } from '../util.js'

export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.turbo', '.cache', 'dist', 'build',
  'coverage', '.venv', 'venv', 'env', '__pycache__', '.pytest_cache', '.mypy_cache', '.mugen',
  '.idea', '.DS_Store', 'target', 'vendor', '.gradle', '.svelte-kit',
])

const MAX_READ_BYTES = 400_000
const MAX_SEARCH_FILE_BYTES = 1_000_000

export function resolveInWorkspace(workspace, p = '.', { mustExist = false } = {}) {
  const root = path.resolve(workspace)
  const abs = path.isAbsolute(String(p)) ? path.resolve(String(p)) : path.resolve(root, String(p || '.'))
  const rel = path.relative(root, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${p}" is outside the workspace (${root}). Only files inside the workspace can be accessed.`)
  }
  // Resolve symlinks for the nearest existing ancestor to prevent escapes.
  try {
    const rootReal = fs.realpathSync(root)
    let probe = abs
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    const probeReal = fs.existsSync(probe) ? fs.realpathSync(probe) : probe
    const relReal = path.relative(rootReal, probeReal)
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new Error(`Path "${p}" resolves outside the workspace through a link.`)
    }
  } catch (err) {
    if (/outside the workspace/.test(err.message)) throw err
  }
  if (mustExist && !fs.existsSync(abs)) throw new Error(`File not found: ${p}`)
  return abs
}

export function relPath(workspace, abs) {
  return path.relative(workspace, abs).split(path.sep).join('/') || '.'
}

export const isSensitiveRead = isSecretFile

export function diffOf(rel, before, after) {
  const patch = createTwoFilesPatch(rel, rel, before ?? '', after ?? '', '', '', { context: 3 })
  const lines = patch.split('\n')
  // Drop the =====/---/+++ preamble for a cleaner display.
  const start = lines.findIndex((l) => l.startsWith('@@'))
  const body = start >= 0 ? lines.slice(start).join('\n') : ''
  let add = 0
  let del = 0
  for (const l of body.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) add++
    if (l.startsWith('-') && !l.startsWith('---')) del++
  }
  return { patch: body, add, del }
}

function backup(ctx, abs) {
  if (typeof ctx?.backup === 'function') ctx.backup(abs)
}

/**
 * Write a file and verify it by reading it back. A tool result only claims a
 * file was changed when the bytes on disk match what was written.
 */
async function writeVerified(abs, content) {
  await fsp.mkdir(path.dirname(abs), { recursive: true })
  await fsp.writeFile(abs, content, 'utf8')
  const back = await fsp.readFile(abs, 'utf8')
  if (back !== content) {
    throw new Error(`Write verification failed for ${path.basename(abs)}: the file on disk does not match what was written (${back.length} vs ${content.length} chars).`)
  }
}

export const fsTools = [
  {
    name: 'read_file',
    risk: 'read',
    description:
      'Read a UTF-8 text file from the workspace. Returns numbered lines. Use start_line/end_line for large files. Secrets such as .env and private keys are blocked.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, relative to the workspace or absolute inside it.' },
        start_line: { type: 'integer', description: '1-based first line (optional).' },
        end_line: { type: 'integer', description: '1-based last line, inclusive (optional).' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path, { mustExist: true })
      const rel = relPath(ctx.workspace, abs)
      if (isSensitiveRead(abs)) {
        return { output: `Blocked: reading "${rel}" is disabled because it may contain secrets. If it is a template, use .env.example instead.` }
      }
      const stat = await fsp.stat(abs)
      if (stat.isDirectory()) throw new Error(`"${rel}" is a directory. Use list_dir instead.`)
      if (stat.size > MAX_READ_BYTES) {
        throw new Error(`"${rel}" is ${formatBytes(stat.size)} which is too large to read directly. Use run_command or read a slice of it.`)
      }
      const buf = await fsp.readFile(abs)
      if (looksBinary(buf)) throw new Error(`"${rel}" looks like a binary file and cannot be read as text.`)
      const lines = buf.toString('utf8').split(/\r?\n/)
      const total = lines.length
      let start = Math.max(1, Number(args.start_line) || 1)
      let end = Math.min(total, Number(args.end_line) || total)
      if (end - start > 2500) end = start + 2500
      const shown = lines.slice(start - 1, end).map((line, i) => {
        const clipped = line.length > 2000 ? `${line.slice(0, 2000)} …` : line
        return `${String(start + i).padStart(5)} | ${clipped}`
      })
      const header = `File: ${rel} — lines ${start}-${end} of ${total} (${formatBytes(stat.size)})`
      const note = end < total ? `\n… ${total - end} more lines. Use start_line/end_line to read further.` : ''
      return { output: `${header}\n${shown.join('\n')}${note}` }
    },
  },
  {
    name: 'write_file',
    risk: 'write',
    description: 'Create a file or overwrite it completely with new content. Parent directories are created automatically. Prefer edit_file for small changes to existing files.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['path', 'content'],
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path)
      const rel = relPath(ctx.workspace, abs)
      if (rel === '.') throw new Error('Cannot write to the workspace root as a file.')
      const content = String(args.content ?? '')
      const existed = fs.existsSync(abs)
      if (existed && fs.statSync(abs).isDirectory()) throw new Error(`"${rel}" is a directory.`)
      let before = null
      if (existed) before = await fsp.readFile(abs, 'utf8').catch(() => null)
      if (existed && before === content) return { output: `No changes: "${rel}" already had this content.` }
      backup(ctx, abs)
      await writeVerified(abs, content)
      if (before === content) return { output: `No changes: "${rel}" already had this content.` }
      const { patch, add, del } = diffOf(rel, before, content)
      const lines = content.split(/\r?\n/).length
      return {
        output: `${existed ? 'Updated' : 'Created'} ${rel} (${lines} lines, ${formatBytes(Buffer.byteLength(content))}; +${add} −${del}). Verified on disk.`,
        meta: { diff: truncate(patch, 40000), diffStat: { add, del }, files: [rel], verified: true, changes: [{ path: rel, before, after: content, kind: existed ? 'update' : 'create' }] },
      }
    },
  },
  {
    name: 'edit_file',
    risk: 'write',
    description:
      'Edit an existing file by replacing an exact text snippet. old_string must match exactly once (include surrounding lines for uniqueness) unless replace_all is true. Read the file first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        old_string: { type: 'string', description: 'Exact text to replace, including whitespace and indentation.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path, { mustExist: true })
      const rel = relPath(ctx.workspace, abs)
      const oldStr = String(args.old_string ?? '')
      const newStr = String(args.new_string ?? '')
      if (!oldStr) throw new Error('old_string must not be empty. Use write_file to create or overwrite a file.')
      if (oldStr === newStr) throw new Error('old_string and new_string are identical; nothing to change.')
      const before = await fsp.readFile(abs, 'utf8')
      if (looksBinary(Buffer.from(before.slice(0, 4000)))) throw new Error(`"${rel}" looks like a binary file.`)
      const first = before.indexOf(oldStr)
      if (first === -1) {
        let hint = ''
        const norm = (s) => s.replace(/\r\n/g, '\n')
        if (norm(before).includes(norm(oldStr))) hint = ' The file uses different line endings (CRLF/LF) — try matching them or use write_file.'
        throw new Error(`old_string was not found in ${rel}.${hint} Re-read the file and copy the exact text.`)
      }
      const count = before.split(oldStr).length - 1
      if (count > 1 && !args.replace_all) {
        throw new Error(`old_string occurs ${count} times in ${rel}. Add more surrounding context to make it unique, or set replace_all to true.`)
      }
      const after = args.replace_all ? before.split(oldStr).join(newStr) : before.slice(0, first) + newStr + before.slice(first + oldStr.length)
      backup(ctx, abs)
      await writeVerified(abs, after)
      const { patch, add, del } = diffOf(rel, before, after)
      return {
        output: `Edited ${rel}: replaced ${args.replace_all ? count : 1} occurrence${!args.replace_all && count === 1 ? '' : 's'} (+${add} −${del}). Verified on disk.`,
        meta: { diff: truncate(patch, 40000), diffStat: { add, del }, files: [rel], verified: true, changes: [{ path: rel, before, after, kind: 'update' }] },
      }
    },
  },
  {
    name: 'list_dir',
    risk: 'read',
    description: 'List files and folders in the workspace as an indented tree. Heavy folders like node_modules and .git are skipped.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory relative to the workspace (default ".").' },
        depth: { type: 'integer', description: 'How deep to recurse, 1-4 (default 2).' },
      },
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path || '.', { mustExist: true })
      const stat = await fsp.stat(abs)
      if (!stat.isDirectory()) throw new Error(`"${args.path}" is not a directory.`)
      const depth = Math.min(4, Math.max(1, Number(args.depth) || 2))
      const lines = []
      let count = 0
      let truncated = false
      const maxEntries = 300

      async function walk(dir, level, prefix) {
        if (level > depth) return
        let entries
        try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
        entries = entries
          .filter((e) => !(e.isDirectory() && SKIP_DIRS.has(e.name)))
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]
          if (count >= maxEntries) { truncated = true; return }
          const full = path.join(dir, e.name)
          const isDir = e.isDirectory()
          const last = i === entries.length - 1
          const branch = last ? '└── ' : '├── '
          let extra = ''
          if (!isDir) {
            try { extra = ` (${formatBytes((await fsp.stat(full)).size)})` } catch {}
          }
          lines.push(`${prefix}${branch}${e.name}${isDir ? '/' : extra}`)
          count++
          if (isDir) await walk(full, level + 1, prefix + (last ? '    ' : '│   '))
        }
      }

      const rootRel = relPath(ctx.workspace, abs)
      lines.push(`${rootRel}/`)
      await walk(abs, 1, '')
      if (truncated) lines.push(`… truncated at ${maxEntries} entries`)
      if (lines.length === 1) lines.push('(empty directory)')
      return { output: lines.join('\n') }
    },
  },
  {
    name: 'search_files',
    risk: 'read',
    description: 'Search workspace files for a regex or text pattern. Returns matching lines as path:line: text. Use this to find code, symbols or strings before editing.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression (or plain text) to search for.' },
        path: { type: 'string', description: 'Subdirectory to search in (default ".").' },
        include: { type: 'string', description: 'Optional filename filter with * wildcards, e.g. "*.ts" or "*.{js,jsx}".' },
        case_sensitive: { type: 'boolean', description: 'Case sensitive search (default false).' },
        max_results: { type: 'integer', description: 'Maximum matches to return, 1-200 (default 80).' },
      },
      required: ['pattern'],
    },
    async execute(args, ctx) {
      const root = resolveInWorkspace(ctx.workspace, args.path || '.', { mustExist: true })
      let re
      try {
        re = new RegExp(String(args.pattern), args.case_sensitive ? 'g' : 'gi')
      } catch {
        re = new RegExp(escapeRegExp(String(args.pattern)), args.case_sensitive ? 'g' : 'gi')
      }
      const includeRe = args.include ? globToRegex(String(args.include)) : null
      const max = Math.min(200, Math.max(1, Number(args.max_results) || 80))
      const matches = []
      let filesScanned = 0
      let secretsSkipped = 0
      let truncated = false

      async function walk(dir) {
        if (truncated) return
        let entries
        try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          if (truncated) return
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue
            await walk(path.join(dir, e.name))
          } else if (e.isFile()) {
            if (includeRe && !includeRe.test(e.name)) continue
            const full = path.join(dir, e.name)
            // Same rule as read_file: secret values must not leak through search.
            if (isSensitiveRead(full)) { secretsSkipped++; continue }
            let stat
            try { stat = await fsp.stat(full) } catch { continue }
            if (stat.size > MAX_SEARCH_FILE_BYTES) continue
            filesScanned++
            let buf
            try { buf = await fsp.readFile(full) } catch { continue }
            if (looksBinary(buf)) continue
            const lines = buf.toString('utf8').split(/\r?\n/)
            for (let i = 0; i < lines.length; i++) {
              re.lastIndex = 0
              if (!re.test(lines[i])) continue
              const rel = relPath(ctx.workspace, full)
              const snippet = lines[i].trim().slice(0, 300)
              matches.push(`${rel}:${i + 1}: ${snippet}`)
              if (matches.length >= max) { truncated = true; break }
            }
          }
        }
      }
      await walk(root)
      const skipNote = secretsSkipped
        ? `\n(${secretsSkipped} secret file${secretsSkipped === 1 ? '' : 's'} such as .env or keys skipped.)`
        : ''
      if (!matches.length) return { output: `No matches for /${args.pattern}/ in ${filesScanned} files.${skipNote}` }
      return {
        output: `${matches.length}${truncated ? '+' : ''} match${matches.length === 1 ? '' : 'es'} in ${filesScanned} files:\n${matches.join('\n')}${truncated ? '\n… more matches exist; narrow the search or raise max_results.' : ''}${skipNote}`,
      }
    },
  },
]

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function globToRegex(glob) {
  let out = '^'
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') out += '[^/]*'
    else if (c === '?') out += '.'
    else if (c === '{') {
      const end = glob.indexOf('}', i)
      if (end > i) {
        out += `(?:${glob.slice(i + 1, end).split(',').map(escapeRegExp).join('|')})`
        i = end
      } else out += '\\{'
    } else out += escapeRegExp(c)
  }
  return new RegExp(out + '$', 'i')
}

/** Tree data for the UI Files panel (single directory level). */
export async function listTreeLevel(workspace, relDir = '.', depth = 1) {
  const abs = resolveInWorkspace(workspace, relDir || '.')
  if (!fs.existsSync(abs)) throw new Error('Directory not found')
  const entries = await fsp.readdir(abs, { withFileTypes: true })
  const out = []
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules' && relDir === '.') {
      // Still show node_modules so the workspace is honest, but do not recurse into it on the client.
    }
    const rel = relPath(workspace, path.join(abs, e.name))
    let size = undefined
    if (e.isFile()) {
      try { size = (await fsp.stat(path.join(abs, e.name))).size } catch {}
    }
    out.push({ name: e.name, path: rel, type: e.isDirectory() ? 'dir' : 'file', size })
  }
  out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
  return out
}

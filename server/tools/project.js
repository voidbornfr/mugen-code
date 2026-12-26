import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { resolveInWorkspace, relPath, isSensitiveRead, diffOf } from './fs.js'
import { applyPatch, patchStats } from '../patch.js'
import { indexWorkspace, summarizeIndex, dependencyReport } from '../project-index.js'
import { gitInfo, gitMutate } from '../git.js'
import { truncate } from '../util.js'

const READ_ACTIONS = new Set(['status', 'diff', 'log', 'branches', 'remotes'])
const WRITE_ACTIONS = new Set(['init', 'stage', 'unstage', 'commit', 'branch'])

function backup(ctx, abs) {
  if (typeof ctx?.backup === 'function') ctx.backup(abs)
}

async function writeVerified(abs, content) {
  await fsp.mkdir(path.dirname(abs), { recursive: true })
  await fsp.writeFile(abs, content, 'utf8')
  const back = await fsp.readFile(abs, 'utf8')
  if (back !== content) throw new Error(`Write verification failed for ${path.basename(abs)}.`)
}

/* ------------------------------- Project index ------------------------------ */

const indexCache = new Map() // workspace -> index
let lastIndexSummary = ''

export async function getCachedIndex(workspace, { refresh = false } = {}) {
  const key = path.resolve(workspace)
  const hit = indexCache.get(key)
  if (!refresh && hit && Date.now() - hit.indexedAt < 4000) return hit
  const idx = await indexWorkspace(key)
  indexCache.set(key, idx)
  if (indexCache.size > 12) indexCache.delete(indexCache.keys().next().value)
  return idx
}

export function invalidateIndex(workspace) {
  indexCache.delete(path.resolve(workspace))
}

/** Query symbols, file paths, exports and imports across the cached index. */
export function queryIndex(idx, query, { limit = 40 } = {}) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return 'Provide a query (symbol name, file fragment or keyword).'
  const out = []
  const terms = q.split(/\s+/)
  const matchAll = (s) => terms.every((t) => String(s || '').toLowerCase().includes(t))
  for (const f of idx.files) {
    if (matchAll(f.path)) out.push({ file: f.path, line: null, text: `file: ${f.path} (${f.language}, ${f.lines || '?'} lines)` })
    for (const s of f.symbols || []) {
      if (matchAll(s.name)) out.push({ file: f.path, line: s.line, text: `${f.path}:${s.line} — ${s.name} (${s.kind})` })
    }
  }
  // Imports of matching files + files importing packages matching the query.
  for (const [file, specs] of Object.entries(idx.imports || {})) {
    for (const spec of specs) {
      if (spec.toLowerCase().includes(q)) out.push({ file, line: null, text: `import "${spec}" in ${file}` })
    }
  }
  const shown = out.slice(0, limit)
  if (!shown.length) return `No symbols, files or imports match "${query}".`
  const lines = [`${out.length} match${out.length === 1 ? '' : 'es'} for "${query}"${out.length > limit ? ` (showing ${limit})` : ''}:`]
  for (const m of shown) lines.push(`• ${m.text}`)
  return lines.join('\n')
}

export const projectTools = [
  {
    name: 'project_index',
    risk: 'read',
    description:
      'Map the entire workspace: file tree with languages, line counts and symbols (line numbers), exports, imports, package manifests with scripts/dependencies, likely entry points and packages used in code. Actions: mode="summary" (default) gives the knowledge map; mode="query" with query finds files/symbols/imports; mode="deps" reports dependencies and manifest commands. Use this at the start of a task or before refactoring across files.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['summary', 'query', 'deps'], description: 'summary (default), query, or deps' },
        query: { type: 'string', description: 'Symbol, file fragment or package name (for mode="query").' },
        refresh: { type: 'boolean', description: 'Force a fresh scan (default auto-refreshes if older than 4 seconds).' },
        limit: { type: 'integer', description: 'Max matches for mode="query" (default 40, max 200).' },
      },
    },
    async execute(args, ctx) {
      const idx = await getCachedIndex(ctx.workspace, { refresh: Boolean(args.refresh) })
      const mode = args.mode || 'summary'
      if (mode === 'query') {
        const text = queryIndex(idx, args.query, { limit: Math.min(200, Math.max(1, Number(args.limit) || 40)) })
        return { output: text, meta: { mode, query: args.query || '' } }
      }
      if (mode === 'deps') {
        const dep = dependencyReport(idx)
        const lines = [
          `Manifests: ${dep.managers.map((m) => `${m.kind} (${m.file})`).join(', ') || 'none found'}`,
          `Declared dependencies: ${dep.declaredCount}`,
          dep.installCommand ? `Suggested install command: ${dep.installCommand}` : 'No standard install command detected.',
        ]
        if (dep.undeclared.length) {
          lines.push('', 'Imported in code but not declared in a manifest:')
          for (const p of dep.undeclared) lines.push(`• ${p.name} — ${p.count} file${p.count === 1 ? '' : 's'}`)
        } else lines.push('', 'Every third-party import is declared in a manifest (or no external imports were found).')
        return { output: lines.join('\n'), meta: { mode, dependencies: dep } }
      }
      if (mode !== 'summary') throw new Error(`Unknown project_index mode "${mode}". Use summary, query or deps.`)
      const text = summarizeIndex(idx)
      lastIndexSummary = text
      return {
        output: text,
        meta: {
          mode: 'summary',
          stats: idx.stats,
          manifests: idx.manifests.map((m) => ({ kind: m.kind, file: m.file, name: m.name || null, scripts: m.scripts || {}, dependencies: Object.keys(m.dependencies || {}) })),
          entryPoints: idx.entryPoints,
          truncated: idx.truncated,
        },
      }
    },
  },
  {
    name: 'apply_patch',
    risk: 'write',
    description:
      'Apply a unified diff across one or many files atomically. Format: "--- a/path" / "+++ b/path" headers, then "@@ -start,count +start,count @@" hunks with " " context, "-" removed and "+" added lines. Use "/dev/null" as the old path to create a file, or as the new path to delete one. Every file is verified on disk; if any file fails to match, nothing is written. Re-read files before patching if unsure of exact lines.',
    parameters: {
      type: 'object',
      properties: {
        patch: { type: 'string', description: 'Unified diff text covering one or more files.' },
      },
      required: ['patch'],
    },
    async execute(args, ctx) {
      const patchText = String(args.patch ?? '')
      if (!patchText.trim()) throw new Error('patch is empty')
      // Resolve every target first and read current contents so the whole
      // multi-file change is validated before the first byte is written.
      const sections = applyPatch(patchText, (p) => {
        const abs = resolveInWorkspace(ctx.workspace, p)
        const rel = relPath(ctx.workspace, abs)
        if (isSensitiveRead(rel) && fs.existsSync(abs)) {
          throw new Error(`Refusing to patch sensitive file "${rel}" (.env or key material is protected).`)
        }
        if (!fs.existsSync(abs)) return null
        const st = fs.statSync(abs)
        if (st.isDirectory()) throw new Error(`"${rel}" is a directory, not a file.`)
        return fs.readFileSync(abs, 'utf8')
      }, { prefix: '' })

      const changes = []
      const diffParts = []
      let totalAdd = 0
      let totalDel = 0
      for (const [rel, c] of sections) {
        const abs = resolveInWorkspace(ctx.workspace, rel)
        if (rel === '.') throw new Error('Cannot patch the workspace root.')
        if (c.after === c.before) continue
        changes.push({ rel, abs, ...c })
        const beforeRel = c.before === null ? '/dev/null' : `a/${rel}`
        const afterRel = c.after === null ? '/dev/null' : `b/${rel}`
        const { patch, add, del } = diffOf(rel, c.before, c.after)
        diffParts.push(`--- ${beforeRel}\n+++ ${afterRel}\n${patch}`)
        totalAdd += add
        totalDel += del
      }
      if (!changes.length) return { output: 'Patch made no changes (all files already match).', meta: { files: [], diffStat: { add: 0, del: 0 }, unchanged: true } }

      for (const c of changes) {
        if (c.after === null) {
          backup(ctx, c.abs)
          await fsp.unlink(c.abs)
          if (fs.existsSync(c.abs)) throw new Error(`Delete verification failed for ${c.rel}.`)
          // Clean up empty parent folders up to the workspace root (non-fatal).
          let dir = path.dirname(c.abs)
          const root = path.resolve(ctx.workspace)
          while (dir.startsWith(root) && dir !== root) {
            try { if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir); else break } catch { break }
            dir = path.dirname(dir)
          }
        } else {
          if (c.before !== null) backup(ctx, c.abs)
          await writeVerified(c.abs, c.after)
        }
      }
      invalidateIndex(ctx.workspace)
      const stats = patchStats(diffParts.join('\n'))
      const created = changes.filter((c) => c.kind === 'create').map((c) => `${c.rel} (new)`)
      const deleted = changes.filter((c) => c.kind === 'delete').map((c) => `${c.rel} (deleted)`)
      const updated = changes.filter((c) => c.kind === 'update').map((c) => c.rel)
      const summaryBits = [created.length ? `created ${created.join(', ')}` : '', updated.length ? `updated ${updated.join(', ')}` : '', deleted.length ? `deleted ${deleted.join(', ')}` : ''].filter(Boolean)
      return {
        output: `Patch applied atomically to ${changes.length} file${changes.length === 1 ? '' : 's'}: ${summaryBits.join('; ')} (+${stats.add} −${stats.del}). Verified on disk.`,
        meta: {
          diff: truncate(diffParts.join('\n'), 60000),
          diffStat: { add: stats.add, del: stats.del },
          files: changes.map((c) => c.rel),
          created: created.map((s) => s.replace(' (new)', '')),
          deleted: deleted.map((s) => s.replace(' (deleted)', '')),
          verified: true,
          deletedFiles: deleted.length > 0,
          changes: changes.map((c) => ({ path: c.rel, before: c.before, after: c.after, kind: c.kind })),
        },
      }
    },
  },
  {
    name: 'make_dir',
    risk: 'write',
    description: 'Create a folder (and parents) inside the workspace.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Folder path relative to the workspace.' } },
      required: ['path'],
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path)
      const rel = relPath(ctx.workspace, abs)
      await fsp.mkdir(abs, { recursive: true })
      if (!fs.existsSync(abs)) throw new Error(`Could not create folder ${rel}.`)
      invalidateIndex(ctx.workspace)
      return { output: `Folder ready: ${rel}/`, meta: { files: [] } }
    },
  },
  {
    name: 'move_path',
    risk: 'destructive',
    description: 'Rename or move a file or folder inside the workspace. Refuses to overwrite an existing destination. For code-level renames across files, follow with edit_file/apply_patch to update imports.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Existing file or folder path.' },
        to: { type: 'string', description: 'New path.' },
      },
      required: ['path', 'to'],
    },
    dynamicRisk(args) {
      return 'destructive'
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path, { mustExist: true })
      const toAbs = resolveInWorkspace(ctx.workspace, args.to)
      const rel = relPath(ctx.workspace, abs)
      const toRel = relPath(ctx.workspace, toAbs)
      if (rel === '.' || toRel === '.') throw new Error('Cannot move the workspace root.')
      if (/^(\.git|node_modules)([\\/]|$)/.test(rel) || /^(\.git|node_modules)([\\/]|$)/.test(toRel)) throw new Error('Refusing to move inside .git or node_modules.')
      if (fs.existsSync(toAbs)) throw new Error(`Destination already exists: ${toRel}. Delete it first or choose another name.`)
      const st = fs.statSync(abs)
      if (st.isFile()) backup(ctx, abs)
      await fsp.mkdir(path.dirname(toAbs), { recursive: true })
      await fsp.rename(abs, toAbs)
      if (!fs.existsSync(toAbs) || fs.existsSync(abs)) throw new Error(`Move verification failed for ${rel} → ${toRel}.`)
      if (st.isFile() && typeof ctx.noteMove === 'function') ctx.noteMove(abs, toAbs)
      invalidateIndex(ctx.workspace)
      return {
        output: `Moved ${st.isDirectory() ? 'folder' : 'file'} ${rel} → ${toRel}. Verified.${st.isFile() ? ' Undo restores the old path.' : ' Folder moves cannot be auto-undone.'}`,
        meta: { files: [rel, toRel], moved: { from: rel, to: toRel }, oldContent: st.isFile() ? fs.readFileSync(toAbs, 'utf8') : undefined },
      }
    },
  },
  {
    name: 'delete_path',
    risk: 'destructive',
    description: 'Delete a file, or a folder when recursive=true, inside the workspace. The workspace root and .git are protected. Deleted files can be restored with Undo if changed in the most recent turn.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File or folder path to delete.' },
        recursive: { type: 'boolean', description: 'Required to delete a folder and everything in it.' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const abs = resolveInWorkspace(ctx.workspace, args.path, { mustExist: true })
      const rel = relPath(ctx.workspace, abs)
      if (rel === '.') throw new Error('Refusing to delete the workspace root.')
      if (/^(\.git|node_modules)([\\/]|$)/.test(rel)) throw new Error('Refusing to delete .git or node_modules.')
      const st = await fsp.stat(abs)
      if (st.isDirectory()) {
        if (!args.recursive) throw new Error(`"${rel}" is a folder. Pass recursive: true to delete it and its contents.`)
        const count = (await fsp.readdir(abs)).length
        if (count === 0) { await fsp.rmdir(abs); invalidateIndex(ctx.workspace); return { output: `Deleted empty folder ${rel}/.`, meta: { files: [rel], changes: [] } } }
        // Backup every file so a single-turn Undo can rebuild the folder.
        const walk = async (dir) => {
          for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name)
            if (e.isDirectory()) await walk(full)
            else if (e.isFile()) backup(ctx, full)
          }
        }
        await walk(abs)
        await fsp.rm(abs, { recursive: true, force: true })
        if (fs.existsSync(abs)) throw new Error(`Delete verification failed for ${rel}.`)
        invalidateIndex(ctx.workspace)
        return { output: `Deleted folder ${rel}/ (${count} entries). Verified.`, meta: { files: [rel], changes: [] } }
      }
      const before = await fsp.readFile(abs, 'utf8').catch(() => null)
      backup(ctx, abs)
      await fsp.unlink(abs)
      if (fs.existsSync(abs)) throw new Error(`Delete verification failed for ${rel}.`)
      invalidateIndex(ctx.workspace)
      return { output: `Deleted file ${rel}. Verified. Undo can restore it in this turn.`, meta: { files: [rel], changes: before !== null ? [{ path: rel, before, after: null, kind: 'delete' }] : [] } }
    },
  },
  {
    name: 'git',
    risk: 'read',
    description:
      'Git integration. Read actions: status (default; branch, ahead/behind, staged/unstaged/untracked, conflicts), diff {staged?, ref?, path?}, log {max_lines?}, branches, remotes. Mutating actions (need approval in Ask mode): init, stage {files?}, unstage {files?}, commit {message, files?, name?, email?}, branch {name}. Never force-pushes or rewrites history.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...READ_ACTIONS, ...WRITE_ACTIONS], description: 'Git action to run.' },
        message: { type: 'string', description: 'Commit message for action="commit".' },
        files: { type: 'array', items: { type: 'string' }, description: 'Paths for stage, unstage or commit (default: all).' },
        staged: { type: 'boolean', description: 'For diff: show staged changes.' },
        ref: { type: 'string', description: 'For diff: compare against a ref/commit.' },
        path: { type: 'string', description: 'For diff: limit to this path.' },
        max_lines: { type: 'integer', description: 'For log: number of commits (default 12, max 50).' },
        name: { type: 'string', description: 'Optional git author name for commit.' },
        email: { type: 'string', description: 'Optional git author email for commit.' },
      },
    },
    dynamicRisk(args) {
      return WRITE_ACTIONS.has(args?.action) ? 'exec' : 'read'
    },
    async execute(args, ctx) {
      const action = args.action || 'status'
      if (READ_ACTIONS.has(action)) {
        const res = await gitInfo(ctx.workspace, { action, maxLines: args.max_lines, staged: Boolean(args.staged), ref: args.ref, path: args.path, hideSecrets: true })
        if (action === 'status' && res.isRepo && (res.data?.staged?.length || res.data?.unstaged?.length)) invalidateIndex?.(ctx.workspace)
        return { output: res.output, meta: { git: res.data || null, isRepo: res.isRepo, action } }
      }
      if (!WRITE_ACTIONS.has(action)) throw new Error(`Unknown git action "${action}".`)
      const res = await gitMutate(ctx.workspace, { action, message: args.message, files: args.files, name: args.name, email: args.email })
      if (!res.ok) throw new Error(res.output)
      invalidateIndex(ctx.workspace)
      return { output: res.output, meta: { action, git: res.data || null } }
    },
  },
]

/**
 * Safe, argument-array Git integration. Git is invoked directly with
 * execFile (never through a shell), inside the workspace, with a timeout and
 * bounded output. Read operations are exposed separately from mutating ones so
 * the agent's permission gate can treat them differently.
 */
import { execFile } from 'node:child_process'
import path from 'node:path'
import fsp from 'node:fs/promises'
import fs from 'node:fs'
import { truncate } from './util.js'
import { childEnv } from './tools/shell.js'
import { isSensitiveRead } from './tools/fs.js'

const GIT_MAX_BUFFER = 2 * 1024 * 1024
const GIT_TIMEOUT_MS = 20_000

function runGit(workspace, args, { allowFail = false } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: workspace,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      env: { ...childEnv(), GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
    }, (err, stdout, stderr) => {
      const out = String(stdout || '')
      const errText = String(stderr || '')
      if (err && !allowFail) {
        const message = (errText || err.message || 'git failed').trim()
        const e = new Error(/not a git repository/i.test(message) ? 'This workspace is not a Git repository yet. Run "git init" first (or use the Git tool action init).' : truncate(message, 1200))
        e.code = err.code
        resolve({ ok: false, out, err: errText, error: e })
        return
      }
      resolve({ ok: !err, out, err: errText, code: err?.code ?? 0 })
    })
  })
}

function statusEntries(porcelain) {
  const staged = []
  const unstaged = []
  const untracked = []
  const conflicted = []
  for (const line of String(porcelain || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const x = line[0]
    const y = line[1]
    const file = line.slice(3).trim().replace(/^"|"$/g, '')
    if (x === '?' && y === '?') { untracked.push(file); continue }
    if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) { conflicted.push(file); continue }
    if (x !== ' ' && x !== '?') staged.push({ code: x, file })
    if (y !== ' ' && y !== '?') unstaged.push({ code: y, file })
  }
  return { staged, unstaged, untracked, conflicted }
}

/** Replace the diff body of secret files (.env, keys) with a short note. */
function hideSecretDiffs(diff) {
  return String(diff).split(/^(?=diff --(?:git|cc|combined) )/m).map((section) => {
    const [header] = section.split('\n', 1)
    if (!header.startsWith('diff --')) return section
    // Names come from every header line, so renames and quoted paths count too.
    const names = section.split(/^@@/m, 1)[0].split('\n')
      .flatMap((line) => line.split(/\s+/))
      .map((word) => word.replace(/^"|"$/g, ''))
    if (!names.some((name) => name && isSensitiveRead(name))) return section
    return `${header}\n(secret file changed; contents hidden)\n`
  }).join('')
}

/** Read-only Git information: init check, status, branch, diff, log, remotes. */
export async function gitInfo(workspace, { action = 'status', maxLines = 160, staged = false, ref, path: filePath, hideSecrets = false } = {}) {
  const inside = await runGit(workspace, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) {
    return { isRepo: false, action, output: inside.error?.message || 'Not a Git repository.', data: null }
  }
  const top = (await runGit(workspace, ['rev-parse', '--show-toplevel'])).out.trim()
  const repoRoot = top || workspace

  if (action === 'status') {
    const [porcelain, branch, stash] = await Promise.all([
      runGit(workspace, ['status', '--porcelain=v1', '-uall']),
      runGit(workspace, ['status', '--porcelain=v2', '--branch']),
      runGit(workspace, ['stash', 'list']),
    ])
    const entries = statusEntries(porcelain.out)
    const branchLine = branch.out.split(/\r?\n/).find((l) => l.startsWith('# branch.head ')) || ''
    const oidLine = branch.out.split(/\r?\n/).find((l) => l.startsWith('# branch.oid ')) || ''
    const upstream = branch.out.split(/\r?\n/).find((l) => l.startsWith('# branch.upstream ')) || ''
    const ab = branch.out.split(/\r?\n/).find((l) => l.startsWith('# branch.ab ')) || ''
    const data = {
      root: repoRoot,
      branch: branchLine.replace('# branch.head ', '').trim() || null,
      oid: oidLine.replace('# branch.oid ', '').trim() || null,
      upstream: upstream.replace('# branch.upstream ', '').trim() || null,
      aheadBehind: ab.replace('# branch.ab ', '').trim() || null,
      stashCount: stash.out.split(/\r?\n/).filter(Boolean).length,
      ...entries,
      clean: entries.staged.length + entries.unstaged.length + entries.untracked.length + entries.conflicted.length === 0,
    }
    const lines = []
    lines.push(`Repository: ${repoRoot}`)
    lines.push(`Branch: ${data.branch || '(detached)'}${data.upstream ? ` → ${data.upstream}` : ''}${data.aheadBehind ? ` (${data.aheadBehind})` : ''}`)
    lines.push(`Commit: ${data.oid || '(none yet)'}`)
    if (data.clean) lines.push('Working tree clean.')
    if (data.staged.length) lines.push(`Staged (${data.staged.length}):\n${data.staged.map((s) => `  ${s.code} ${s.file}`).join('\n')}`)
    if (data.unstaged.length) lines.push(`Unstaged (${data.unstaged.length}):\n${data.unstaged.map((s) => `  ${s.code} ${s.file}`).join('\n')}`)
    if (data.untracked.length) lines.push(`Untracked (${data.untracked.length}):\n${data.untracked.slice(0, 80).map((f) => `  ? ${f}`).join('\n')}`)
    if (data.conflicted.length) lines.push(`Conflicted (${data.conflicted.length}):\n${data.conflicted.map((f) => `  ! ${f}`).join('\n')}`)
    return { isRepo: true, action, output: lines.join('\n'), data }
  }
  if (action === 'diff') {
    const args = ['diff', '--no-color', '--no-ext-diff']
    if (hideSecrets) args.push('--src-prefix=a/', '--dst-prefix=b/')
    if (staged) args.push('--staged')
    if (ref) args.push(String(ref))
    if (filePath) args.push('--', String(filePath))
    const res = await runGit(workspace, args)
    if (!res.ok) return { isRepo: true, action, output: res.error.message, data: null }
    const out = (hideSecrets ? hideSecretDiffs(res.out) : res.out).trim()
    return { isRepo: true, action, output: out ? truncate(out, 30000) : 'No differences.', data: { staged, ref: ref || null, empty: !out } }
  }
  if (action === 'log') {
    const limit = Math.min(50, Math.max(1, Number(maxLines) || 12))
    const res = await runGit(workspace, ['log', `-n${limit}`, '--date=short', '--pretty=format:%h %ad %an%d — %s'])
    return { isRepo: true, action, output: res.ok ? (res.out.trim() || 'No commits yet.') : res.error.message, data: null }
  }
  if (action === 'branches') {
    const [local, remotes] = await Promise.all([
      runGit(workspace, ['branch', '--list', '--format=%(HEAD) %(refname:short)']),
      runGit(workspace, ['branch', '-r', '--format=%(refname:short)']),
    ])
    const lines = ['Local branches:']
    for (const l of local.out.split(/\r?\n/).filter(Boolean)) lines.push(`  ${l.replace(/^\* /, '* ')}`)
    if (remotes.out.trim()) lines.push('Remote branches:', ...remotes.out.split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`))
    return { isRepo: true, action, output: lines.join('\n'), data: null }
  }
  if (action === 'remotes') {
    const res = await runGit(workspace, ['remote', '-v'])
    return { isRepo: true, action, output: res.out.trim() ? res.out.trim() : 'No remotes configured.', data: null }
  }
  return { isRepo: true, action, output: `Unknown read action "${action}". Use status, diff, log, branches or remotes.`, data: null }
}

/**
 * Mutating Git operations. Each action validates its inputs; no arbitrary
 * subcommands, hooks bypassed, no force push, no hard reset.
 */
export async function gitMutate(workspace, { action, message, files, name, email } = {}) {
  const identityArgs = []
  if (name) identityArgs.push('-c', `user.name=${String(name).slice(0, 80)}`)
  if (email) identityArgs.push('-c', `user.email=${String(email).slice(0, 120)}`)

  if (action === 'init') {
    const inside = await runGit(workspace, ['rev-parse', '--is-inside-work-tree'])
    if (inside.ok) return { ok: true, output: 'Already a Git repository.', data: null }
    const res = await runGit(workspace, ['init'])
    const top = (await runGit(workspace, ['rev-parse', '--show-toplevel'])).out.trim() || workspace
    const ignorePath = path.join(top, '.gitignore')
    let ignoreNote = ''
    if (res.ok && !fs.existsSync(ignorePath)) {
      // Keep secrets and bulky generated trees out of accidental commits.
      await fsp.writeFile(ignorePath, [
        'node_modules/', 'dist/', 'build/', '.mugen/',
        '.env', '.env.*', '!.env.example', '*.pem', '*.key', '*.p12',
        '*.log', '.DS_Store', 'Thumbs.db',
      ].join('\n') + '\n', 'utf8')
      ignoreNote = ' Added a starter .gitignore (secrets, node_modules, build output).'
    }
    const branchRes = await runGit(workspace, ['symbolic-ref', '--short', 'HEAD'])
    return { ok: res.ok, output: res.ok ? `Initialized empty Git repository on branch ${branchRes.out.trim() || 'main'}.${ignoreNote}` : res.error.message, data: null }
  }

  const inside = await runGit(workspace, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok) return { ok: false, output: inside.error?.message || 'Not a Git repository.', data: null }
  const top = (await runGit(workspace, ['rev-parse', '--show-toplevel'])).out.trim()
  const repoRoot = top || workspace
  const relToRoot = (p) => {
    const abs = path.resolve(workspace, String(p || '.'))
    const rel = path.relative(repoRoot, abs).split('\\').join('/')
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`"${p}" is outside the repository.`)
    return rel
  }

  if (action === 'stage') {
    const list = Array.isArray(files) && files.length ? files : ['.']
    const paths = list.map((f) => relToRoot(String(f)))
    for (const p of paths) {
      if (p.startsWith('-')) throw new Error(`Invalid path "${p}".`)
    }
    const res = await runGit(workspace, ['add', '--', ...paths])
    return { ok: res.ok, output: res.ok ? `Staged ${paths.join(', ')}.` : res.error.message, data: null }
  }
  if (action === 'unstage') {
    const list = Array.isArray(files) && files.length ? files : ['.']
    const paths = list.map((f) => relToRoot(String(f)))
    let res = await runGit(workspace, ['restore', '--staged', '--', ...paths])
    if (!res.ok) res = await runGit(workspace, ['reset', '-q', 'HEAD', '--', ...paths])
    return { ok: res.ok, output: res.ok ? `Unstaged ${paths.join(', ')}.` : res.error.message, data: null }
  }
  if (action === 'commit') {
    const msg = String(message || '').trim()
    if (!msg) throw new Error('Commit message is required (action "commit").')
    if (msg.length > 4000) throw new Error('Commit message is too long.')
    if (Array.isArray(files) && files.length) {
      const paths = files.map((f) => relToRoot(String(f)))
      const add = await runGit(workspace, ['add', '--', ...paths])
      if (!add.ok) return { ok: false, output: add.error.message, data: null }
    }
    const status = await runGit(workspace, ['status', '--porcelain'])
    if (!status.out.trim()) return { ok: true, output: 'Nothing to commit — the working tree is clean.', data: null }
    const res = await runGit(workspace, [...identityArgs, 'commit', '-m', msg])
    if (!res.ok) return { ok: false, output: res.error.message, data: null }
    const summary = (res.out.split(/\r?\n/).find((l) => /files? changed|file changed|insertion|deletion|create mode|rename/.test(l)) || res.out.trim()).trim()
    const head = await runGit(workspace, ['log', '-1', '--pretty=format:%h — %s'])
    return { ok: true, output: `Committed: ${head.out.trim()}\n${truncate(res.out.trim().split(/\r?\n/).slice(-3).join('\n'), 1200)}${summary ? '' : ''}`, data: { summary } }
  }
  if (action === 'branch') {
    const branch = String(name || '').trim()
    if (!/^[A-Za-z0-9._/-]{1,80}$/.test(branch) || branch.startsWith('-') || branch.includes('..')) throw new Error('Invalid branch name.')
    const res = await runGit(workspace, ['checkout', '-b', branch])
    return { ok: res.ok, output: res.ok ? `Created and switched to branch ${branch}.` : res.error.message, data: null }
  }
  return { ok: false, output: `Unknown action "${action}". Use init, stage, unstage, commit or branch.`, data: null }
}

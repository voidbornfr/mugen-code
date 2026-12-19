/**
 * Unified diff parser + applier for multi-file patches.
 *
 * Accepts standard `diff -u` / `git diff` output:
 *
 *   --- a/src/app.js
 *   +++ b/src/app.js
 *   @@ -12,3 +12,4 @@
 *    context
 *   -old
 *   +new
 *
 * `/dev/null` on the old side means "create", on the new side "delete". Hunks
 * are applied against the old line counts; when the recorded start line drifted
 * the applier searches nearby for the exact context block and only then fails.
 * Nothing is written here — the caller stages files through applyFileChanges().
 */

const DEV_NULL = /^\/dev\/null$/

function stripPrefix(p) {
  let s = p.trim()
  // Drop a trailing tab-separated timestamp, e.g. "file.js\t2024-01-01".
  const tab = s.indexOf('\t')
  if (tab >= 0) s = s.slice(0, tab)
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1)
  if (s.startsWith('a/') || s.startsWith('b/')) s = s.slice(2)
  return s.replace(/\\/g, '/')
}

/**
 * Parse a unified diff into sections.
 * @returns {{path: string, oldPath: string, newPath: string, kind: 'create'|'delete'|'update', hunks: {oldStart:number, oldLines:number, newStart:number, newLines:number, lines:string[]}[]}[]}
 */
export function parseUnifiedPatch(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const sections = []
  let cur = null
  let hunk = null
  let i = 0

  const finishHunk = () => {
    if (!hunk) return
    // Verify the declared counts match the body.
    let oldCount = 0
    let newCount = 0
    for (const l of hunk.lines) {
      if (l.startsWith('\\')) continue
      if (l.startsWith('-')) oldCount++
      else if (l.startsWith('+')) newCount++
      else { oldCount++; newCount++ }
    }
    if (oldCount !== hunk.oldLines) throw new Error(`Patch hunk for ${cur?.path || '?'} has ${oldCount} old lines, header says ${hunk.oldLines}.`)
    if (newCount !== hunk.newLines) throw new Error(`Patch hunk for ${cur?.path || '?'} has ${newCount} new lines, header says ${hunk.newLines}.`)
    hunk = null
  }

  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('--- ')) {
      finishHunk()
      const oldRaw = line.slice(4).trim()
      const next = lines[i + 1]
      if (!next || !next.startsWith('+++ ')) throw new Error(`Malformed patch: "---" header on line ${i + 1} is not followed by "+++".`)
      const newRaw = next.slice(4).trim()
      const oldPath = DEV_NULL.test(oldRaw) ? null : stripPrefix(oldRaw)
      const newPath = DEV_NULL.test(newRaw) ? null : stripPrefix(newRaw)
      const path = newPath || oldPath
      if (!path) throw new Error(`Malformed patch: both sides are /dev/null on line ${i + 1}.`)
      cur = {
        path,
        oldPath,
        newPath,
        kind: oldPath === null ? 'create' : newPath === null ? 'delete' : 'update',
        hunks: [],
      }
      sections.push(cur)
      i += 2
      continue
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (header) {
      finishHunk()
      if (!cur) throw new Error(`Patch hunk on line ${i + 1} has no file header (--- / +++).`)
      hunk = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        lines: [],
      }
      cur.hunks.push(hunk)
      i++
      continue
    }
    if (!cur) { i++; continue }
    if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('new file mode') || line.startsWith('deleted file mode') || line.startsWith('similarity index') || line.startsWith('rename from') || line.startsWith('rename to')) {
      finishHunk()
      i++
      continue
    }
    if (!hunk) { i++; continue }
    if (line.startsWith('@@')) continue // handled above; defensive
    if (line === '') {
      // Trailing blank line after the final hunk of a section: only treat as
      // context if the hunk still needs lines.
      let oldCount = 0
      let newCount = 0
      for (const l of hunk.lines) {
        if (l.startsWith('-')) oldCount++
        else if (l.startsWith('+')) newCount++
        else if (!l.startsWith('\\')) { oldCount++; newCount++ }
      }
      if (oldCount >= hunk.oldLines && newCount >= hunk.newLines) { finishHunk(); cur = null; i++; continue }
      hunk.lines.push(' ')
      i++
      continue
    }
    if (line.startsWith('\\')) { i++; continue } // "\ No newline at end of file"
    if (line[0] === ' ' || line[0] === '+' || line[0] === '-') {
      hunk.lines.push(line)
      i++
      continue
    }
    throw new Error(`Unexpected line ${i + 1} in patch: ${line.slice(0, 80)}`)
  }
  finishHunk()
  for (const s of sections) {
    if (s.kind !== 'update' && s.hunks.length > 0) {
      // Creation hunks (all +) and deletion hunks (all -) are fine; mixed is not.
      for (const h of s.hunks) {
        if (s.kind === 'create' && h.lines.some((l) => l.startsWith('-'))) throw new Error(`Cannot delete lines from a new file: ${s.path}`)
        if (s.kind === 'delete' && h.lines.some((l) => l.startsWith('+'))) throw new Error(`Cannot add lines to a deleted file: ${s.path}`)
      }
    }
  }
  if (sections.length === 0) throw new Error('No file sections found. Use unified diff format (--- / +++ / @@).')
  return sections
}

function splitLines(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n')
  if (normalized === '') return { lines: [], trailingNewline: false }
  const trailingNewline = normalized.endsWith('\n')
  const body = trailingNewline ? normalized.slice(0, -1) : normalized
  return { lines: body.split('\n'), trailingNewline }
}

function joinLines(lines, trailingNewline) {
  if (lines.length === 0) return ''
  return lines.join('\n') + (trailingNewline ? '\n' : '')
}

/** Apply one section to `beforeText`. Returns the new file text. */
export function applySection(section, beforeText) {
  if (section.kind === 'create') {
    if (beforeText !== null && beforeText !== undefined) throw new Error(`Patch tries to create ${section.path}, but the file already exists.`)
    const lines = []
    for (const h of section.hunks) for (const l of h.lines) if (l.startsWith('+')) lines.push(l.slice(1))
    return lines.join('\n') + (lines.length ? '\n' : '')
  }
  if (section.kind === 'delete') {
    if (beforeText === null || beforeText === undefined) throw new Error(`Patch tries to delete ${section.path}, but the file does not exist.`)
    return null
  }
  if (beforeText === null || beforeText === undefined) throw new Error(`Patch targets ${section.path}, but the file does not exist.`)

  const { lines, trailingNewline } = splitLines(beforeText)
  const out = []
  let cursor = 0 // 0-based index in `lines` up to which we have copied
  for (let hi = 0; hi < section.hunks.length; hi++) {
    const hunk = section.hunks[hi]
    const oldSeq = hunk.lines.filter((l) => !l.startsWith('+')).map((l) => (l.startsWith('-') ? l.slice(1) : l === ' ' ? '' : l.slice(1)))
    const newSeq = hunk.lines.filter((l) => !l.startsWith('-')).map((l) => (l.startsWith('+') ? l.slice(1) : l === ' ' ? '' : l.slice(1)))
    // Header oldLines may be 0 for pure insertions; oldStart then names the line *after which* to insert.
    let expectedIndex = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1
    let found = -1
    const matchesAt = (idx) => idx >= cursor - 0 && idx >= 0 && idx + oldSeq.length <= lines.length && oldSeq.every((l, k) => lines[idx + k] === l)
    if (matchesAt(expectedIndex)) found = expectedIndex
    else {
      // Fuzzy placement: search outward from the expected line for the exact block.
      const MAX_DRIFT = 2000
      for (let d = 1; d <= MAX_DRIFT && found < 0; d++) {
        if (matchesAt(expectedIndex + d)) found = expectedIndex + d
        else if (expectedIndex - d >= cursor && matchesAt(expectedIndex - d)) found = expectedIndex - d
      }
    }
    if (found < 0) {
      const firstOld = oldSeq.find((l) => l.trim()) || '(empty hunk)'
      throw new Error(`Hunk ${hi + 1} for ${section.path} does not match the file near line ${hunk.oldStart}. Expected line: "${firstOld.slice(0, 100)}". Re-read the file and regenerate the patch.`)
    }
    if (found < cursor) throw new Error(`Hunk ${hi + 1} for ${section.path} overlaps an earlier hunk.`)
    for (let k = cursor; k < found; k++) out.push(lines[k])
    for (const l of newSeq) out.push(l)
    // Advance past old lines, absorbing an old blank line that was trimmed to '' by transport.
    let consumed = found + oldSeq.length
    cursor = consumed
  }
  for (let k = cursor; k < lines.length; k++) out.push(lines[k])
  // Preserve the original trailing-newline style unless the patch obviously added lines at EOF.
  const endsWithNewline = trailingNewline || beforeText === ''
  return joinLines(out, endsWithNewline)
}

/**
 * Apply a patch to an in-memory map of files (path -> text | null).
 * Returns { files: Map<path, {before: string|null, after: string|null, kind}>, }
 */
export function applyPatch(inputPatch, readFile, { prefix = '' } = {}) {
  const sections = parseUnifiedPatch(inputPatch)
  const files = new Map()
  for (const section of sections) {
    let p = section.path.replace(/^\.\//, '')
    if (prefix && !p.startsWith(prefix.split('/')[0] + '/') && p !== prefix) {
      // Prefix only when the caller asked for a subdirectory and the path is relative.
      if (!p.startsWith('../') && !/^[a-zA-Z]:/.test(p)) p = `${prefix.replace(/\/$/, '')}/${p}`
    }
    if (files.has(p)) throw new Error(`Patch contains two sections for ${p}. Combine them into one.`)
    const before = readFile(p)
    const after = applySection(section, before)
    files.set(p, { before, after, kind: section.kind })
  }
  return files
}

/** Count added/removed lines in a unified patch, excluding file headers. */
export function patchStats(patchText) {
  let add = 0
  let del = 0
  for (const l of String(patchText || '').split(/\r?\n/)) {
    if (l.startsWith('+') && !l.startsWith('+++')) add++
    else if (l.startsWith('-') && !l.startsWith('---')) del++
  }
  return { add, del }
}

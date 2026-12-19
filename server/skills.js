/**
 * Skills: reusable instruction packs the agent loads on demand.
 *
 * Built-ins are curated and read-only. Custom skills live in
 * $MUGEN_HOME/skills.json so they survive updates and can be edited from the
 * Skills panel. Selecting a skill does not change the model - it appends a
 * compact operating procedure to the system prompt for the run.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MUGEN_HOME } from './paths.js'
import { newId } from './sessions.js'

const SKILLS_FILE = path.join(MUGEN_HOME, 'skills.json')
const MAX_INSTRUCTIONS = 12_000

export const BUILTIN_SKILLS = [
  {
    id: 'frontend-design',
    name: 'Frontend Design',
    blurb: 'A deliberate visual direction instead of default component output',
    tags: ['ui', 'design'],
    instructions: `Design before you code. Pick one clear direction (editorial, industrial, warm minimal, brutalist) and commit to it across type, spacing, colour and motion.
Use a small type scale with real hierarchy; do not set everything at 14px. Space in multiples of 4. Prefer one accent used with intent over many colours.
Every interactive element needs hover, focus-visible, active and disabled states. Never remove focus outlines without a replacement.
Respect reduced motion. Animate transform/opacity only, 120-240ms. Avoid perpetual decorative animation near text.
Verify at 360px, 768px and 1440px. No horizontal scroll. Text contrast at least 4.5:1.`,
  },
  {
    id: 'api-security',
    name: 'API Security',
    blurb: 'Authorization, input boundaries and object-level access',
    tags: ['security', 'backend'],
    instructions: `Check authorization at the object level, not just the route level. For every endpoint that takes an id, verify the object belongs to the caller before returning or mutating it.
Validate at the trust boundary: type, length, range, encoding. Reject unknown fields where the schema allows it. Never interpolate input into shell, SQL, paths or HTML.
Deny by default. Missing auth context is an error, not an anonymous request.
Do not leak internals in errors; log the detail server-side with a correlation id.
Check mass-assignment, IDOR, SSRF, path traversal, upload type/size, replay and rate limits.`,
  },
  {
    id: 'testing-discipline',
    name: 'Testing Discipline',
    blurb: 'Tests that catch regressions, not tests that mirror code',
    tags: ['quality', 'tests'],
    instructions: `Test behaviour through the public surface. One reason to fail per test; the failure message should name the broken contract.
Cover the happy path, one boundary, one malformed input and one permission case. Prefer deterministic fixtures over sleeps.
Use the cheapest level that can catch the bug: unit for logic, integration for wiring, end-to-end only for critical journeys.
When fixing a bug, write the failing test first, watch it fail, then fix.
Never assert on incidental formatting or private internals. Keep tests independent and order-free.`,
  },
  {
    id: 'refactoring',
    name: 'Refactoring',
    blurb: 'Small verified steps that preserve behaviour',
    tags: ['quality', 'code'],
    instructions: `Behaviour first: identify the tests or a runnable check that proves the current behaviour, and run them before touching code.
Move in the smallest step that compiles. Rename and update every reference with a search, not from memory.
Extract a helper only when it removes duplication or names a concept. Do not introduce a layer with a single caller and no boundary.
Keep public APIs stable unless the task explicitly allows a break.
Run the suite after each step. If a step fails and is not trivially fixable, revert it rather than stacking fixes.`,
  },
  {
    id: 'performance-profiling',
    name: 'Performance Profiling',
    blurb: 'Measure, locate, fix, re-measure',
    tags: ['performance'],
    instructions: `Measure before changing anything. Record baseline numbers, the workload and the environment.
Find the dominant cost: repeated I/O, N+1 queries, unbounded work, render churn, unnecessary serialization, large payloads, main-thread blocking.
Fix the biggest cost first. One change at a time, then re-measure with the same workload.
State the metric and the delta: p50/p95 latency, throughput, allocations, bundle size. "Faster" is not a result.
Do not trade correctness or readability for an unmeasured micro-optimisation.`,
  },
  {
    id: 'debugging',
    name: 'Systematic Debugging',
    blurb: 'Reproduce, isolate, explain, fix',
    tags: ['quality', 'diagnosis'],
    instructions: `Reproduce the failure before theorising. Capture the exact input, environment and error.
Bisect the path: find the earliest point where the value is wrong. Read the code around that point, not just the stack trace.
Form one falsifiable hypothesis at a time and test it with the smallest possible probe.
Explain the root cause in one sentence before fixing it. A fix that works for unknown reasons is not done.
Add a regression test that fails on the old code. Check sibling call sites for the same bug.`,
  },
  {
    id: 'accessibility',
    name: 'Accessibility',
    blurb: 'Keyboard, semantics, contrast and screen readers',
    tags: ['ui', 'quality'],
    instructions: `Use native elements first. If a div behaves like a button, it must have role, tabindex, keyboard handlers and an accessible name - or be replaced with a button.
Every control is reachable and operable by keyboard, in a logical order, with a visible focus state.
Label every input. Errors are announced and linked to the field. Dialogs trap focus, close on Escape and restore focus on close.
Do not rely on colour alone. Contrast 4.5:1 for body text, 3:1 for large text and UI edges.
Test with the keyboard and a screen-reader name check, not by eye.`,
  },
  {
    id: 'data-modeling',
    name: 'Data Modeling',
    blurb: 'Schema, invariants and migration safety',
    tags: ['backend', 'data'],
    instructions: `Name the entities and the invariants before writing the schema. Every invariant should be enforced by a constraint or a single writer, not by convention.
Keys: stable identifiers, explicit nullability, intentional indexes for the real queries.
Migrations are forward-only, idempotent and safe to run while old code is live: add nullable, backfill, then tighten.
Never drop or rename a column in the same release that stops reading it.
Write the rollback before the migration. Test on a copy with production-shaped data.`,
  },
  {
    id: 'git-hygiene',
    name: 'Git Hygiene',
    blurb: 'Reviewable commits and clean history',
    tags: ['workflow'],
    instructions: `Read the status and diff before acting. Never stage unrelated files.
One commit, one reason. The subject says what changed; the body says why, and notes the verification.
Do not rewrite history that others may have pulled. Do not force-push a shared branch.
Keep generated artifacts, secrets and local config out of commits.
Before committing, run the project's checks and report the result.`,
  },
  {
    id: 'prompt-engineering',
    name: 'Prompt Engineering',
    blurb: 'Turn vague asks into precise, testable briefs',
    tags: ['agent', 'writing'],
    instructions: `Rewrite the ask as Goal, Context, Constraints, Definition of done. Remove ambiguity, keep the user's intent.
State the audience and the surface. Name the stack when it is known; ask when it materially changes the result.
Prefer concrete acceptance checks over adjectives. "Loads under 200ms on a cold cache" beats "fast".
List non-goals to stop scope creep.
Keep the improved brief under 250 words; detail belongs in the plan.`,
  },
]

const builtinById = new Map(BUILTIN_SKILLS.map((skill) => [skill.id, skill]))

function readCustom() {
  try {
    const raw = JSON.parse(fs.readFileSync(SKILLS_FILE, 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw
      .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
      .map((s) => ({
        id: String(s.id),
        name: String(s.name).slice(0, 80),
        blurb: String(s.blurb || s.description || '').slice(0, 200),
        tags: Array.isArray(s.tags) ? s.tags.map(String).slice(0, 6) : ['custom'],
        instructions: String(s.instructions || '').slice(0, MAX_INSTRUCTIONS),
        source: 'custom',
      }))
  } catch {
    return []
  }
}

function writeCustom(list) {
  fs.mkdirSync(MUGEN_HOME, { recursive: true })
  const tmp = `${SKILLS_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8')
  fs.renameSync(tmp, SKILLS_FILE)
}

function slugify(value, fallback) {
  const slug = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || fallback || `skill-${newId('s').slice(1, 7)}`
}

function humanizeName(raw) {
  return String(raw || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim()
}

export function parseMarkdownSkill(rawContent, filenameHint = '') {
  const text = String(rawContent || '').replace(/\r\n/g, '\n').trim()
  if (!text) throw badRequest('Skill markdown file is empty.')

  let frontmatter = {}
  let body = text
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (fmMatch) {
    body = fmMatch[2].trim()
    let currentKey = null
    for (const line of fmMatch[1].split('\n')) {
      const listItem = line.match(/^\s*-\s+(.+)$/)
      if (listItem && currentKey) {
        if (!Array.isArray(frontmatter[currentKey])) frontmatter[currentKey] = []
        frontmatter[currentKey].push(listItem[1].trim().replace(/^['"]|['"]$/g, ''))
        continue
      }
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
      if (!kv) continue
      currentKey = kv[1].toLowerCase()
      let val = kv[2].trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      } else if (val.startsWith('[') && val.endsWith(']')) {
        val = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      }
      frontmatter[currentKey] = val
    }
  }

  let name = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : ''
  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m)
    if (h1) name = h1[1].trim()
  }
  if (!name && filenameHint) {
    const base = path.basename(filenameHint, path.extname(filenameHint))
    if (base.toLowerCase() === 'skill') {
      const parent = path.basename(path.dirname(filenameHint))
      name = parent && parent !== '.' ? humanizeName(parent) : 'Imported Skill'
    } else {
      name = humanizeName(base)
    }
  }
  if (!name) name = 'Imported Skill'

  let blurb = typeof frontmatter.description === 'string'
    ? frontmatter.description.trim()
    : typeof frontmatter.blurb === 'string'
      ? frontmatter.blurb.trim()
      : ''
  if (!blurb) {
    const firstPara = body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('```') && !l.startsWith('---'))
    blurb = (firstPara || 'Imported markdown skill').slice(0, 200)
  }

  let tags = ['custom']
  if (Array.isArray(frontmatter.tags) && frontmatter.tags.length) {
    tags = frontmatter.tags.map(String).slice(0, 6)
  } else if (typeof frontmatter.tags === 'string' && frontmatter.tags.trim()) {
    tags = frontmatter.tags.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 6)
  }

  const instructions = body.slice(0, MAX_INSTRUCTIONS)
  if (instructions.length < 10) throw badRequest(`Skill "${name}" has too little instruction content.`)

  return { name: name.slice(0, 80), blurb: blurb.slice(0, 200), tags, instructions }
}

function scanSkillDir(dirPath, sourceTag) {
  const found = []
  try {
    if (!dirPath || !fs.existsSync(dirPath)) return found
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      try {
        if (entry.isDirectory()) {
          const skillMd = path.join(dirPath, entry.name, 'SKILL.md')
          const altMd = path.join(dirPath, entry.name, 'skill.md')
          const target = fs.existsSync(skillMd) ? skillMd : fs.existsSync(altMd) ? altMd : null
          if (!target) continue
          const parsed = parseMarkdownSkill(fs.readFileSync(target, 'utf8'), target)
          found.push({
            id: slugify(`${sourceTag}-${entry.name}`, entry.name),
            ...parsed,
            tags: Array.from(new Set([sourceTag, ...parsed.tags])).slice(0, 6),
            source: sourceTag,
            filePath: target,
          })
        } else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
          const target = path.join(dirPath, entry.name)
          const parsed = parseMarkdownSkill(fs.readFileSync(target, 'utf8'), target)
          found.push({
            id: slugify(`${sourceTag}-${path.basename(entry.name, path.extname(entry.name))}`, 'md-skill'),
            ...parsed,
            tags: Array.from(new Set([sourceTag, ...parsed.tags])).slice(0, 6),
            source: sourceTag,
            filePath: target,
          })
        }
      } catch {
        // Skip malformed skill file without breaking the rest of the list.
      }
    }
  } catch {
    // Ignore unreadable directories.
  }
  return found
}

function discoverExternalSkills(workspace) {
  const home = os.homedir()
  const roots = [
    workspace ? [path.join(workspace, '.claude', 'skills'), 'claude'] : null,
    workspace ? [path.join(workspace, '.opencode', 'skills'), 'opencode'] : null,
    workspace ? [path.join(workspace, '.agents', 'skills'), 'workspace'] : null,
    [path.join(home, '.claude', 'skills'), 'claude'],
    [path.join(home, '.opencode', 'skills'), 'opencode'],
    [path.join(home, '.agents', 'skills'), 'agents'],
  ].filter(Boolean)

  const out = []
  const seenIds = new Set()
  for (const [dir, tag] of roots) {
    for (const skill of scanSkillDir(dir, tag)) {
      if (seenIds.has(skill.id)) continue
      seenIds.add(skill.id)
      out.push(skill)
    }
  }
  return out
}

/** Every skill the picker can show. Custom & discovered skills appear before built-ins. */
export function listSkills(workspace = '') {
  const custom = readCustom()
  const external = discoverExternalSkills(workspace)
  const takenIds = new Set([...custom.map((s) => s.id), ...external.map((s) => s.id)])
  const builtins = BUILTIN_SKILLS.filter((s) => !takenIds.has(s.id)).map((s) => ({ ...s, source: 'builtin' }))
  const order = { custom: 0, claude: 1, workspace: 1, opencode: 1, agents: 1, builtin: 2 }
  return [...custom, ...external, ...builtins].sort((a, b) => {
    const oa = order[a.source] ?? 2
    const ob = order[b.source] ?? 2
    if (oa !== ob) return oa - ob
    return a.name.localeCompare(b.name)
  })
}

export function getSkill(id, workspace = '') {
  const key = String(id || '').trim()
  if (!key) return null
  return listSkills(workspace).find((skill) => skill.id === key) || null
}

/** Resolve selected ids to skills, dropping unknown ids and duplicates. */
export function resolveSkills(ids, workspace = '') {
  if (!Array.isArray(ids)) return []
  const seen = new Set()
  const out = []
  for (const id of ids) {
    const key = String(id || '').trim()
    if (!key || seen.has(key)) continue
    const skill = getSkill(key, workspace)
    if (!skill) continue
    seen.add(key)
    out.push(skill)
    if (out.length >= 8) break
  }
  return out
}

export function skillsPrompt(ids, workspace = '') {
  const skills = resolveSkills(ids, workspace)
  if (!skills.length) return ''
  const body = skills.map((skill) => `### ${skill.name}\n${skill.instructions}`).join('\n\n')
  return `## Active skills\nApply these operating procedures for this task. They refine the request; the user's explicit instructions win.\n\n${body}`
}

export function importMarkdownSkills(files) {
  if (!Array.isArray(files) || files.length === 0) throw badRequest('Select at least one .md skill file.')
  const custom = readCustom()
  const existingMap = new Map(custom.map((s) => [s.id, s]))
  const imported = []
  for (const file of files.slice(0, 20)) {
    const parsed = parseMarkdownSkill(file?.content, file?.filename || '')
    let key = slugify(parsed.name, 'imported')
    if (builtinById.has(key)) key = `${key}-custom`
    const entry = {
      id: key,
      name: parsed.name,
      blurb: parsed.blurb,
      tags: parsed.tags.length ? parsed.tags : ['imported'],
      instructions: parsed.instructions,
      source: 'custom',
    }
    existingMap.set(key, entry)
    imported.push(entry)
  }
  writeCustom(Array.from(existingMap.values()))
  return imported
}

export function saveSkill({ id, name, blurb, instructions }) {
  const cleanName = String(name || '').trim().slice(0, 80)
  const cleanInstructions = String(instructions || '').trim().slice(0, MAX_INSTRUCTIONS)
  if (!cleanName) throw badRequest('A skill needs a name.')
  if (cleanInstructions.length < 20) throw badRequest('A skill needs instructions (at least 20 characters).')
  const custom = readCustom()
  const existing = id ? custom.find((s) => s.id === id) : null
  const key = existing ? existing.id : slugify(id || cleanName, `custom`)
  if (builtinById.has(key)) throw badRequest(`"${key}" is a built-in skill id. Pick another name.`)
  const entry = {
    id: key,
    name: cleanName,
    blurb: String(blurb || '').trim().slice(0, 200) || 'Custom skill',
    tags: ['custom'],
    instructions: cleanInstructions,
    source: 'custom',
  }
  const next = [...custom.filter((s) => s.id !== key), entry]
  writeCustom(next)
  return entry
}

export function deleteSkill(id) {
  const key = String(id || '').trim()
  if (!key || builtinById.has(key)) throw badRequest('Built-in skills cannot be deleted.')
  const custom = readCustom()
  const next = custom.filter((s) => s.id !== key)
  if (next.length === custom.length) throw notFound('Skill not found.')
  writeCustom(next)
  return { ok: true, id: key }
}

function badRequest(message) {
  const err = new Error(message)
  err.status = 400
  return err
}

function notFound(message) {
  const err = new Error(message)
  err.status = 404
  return err
}

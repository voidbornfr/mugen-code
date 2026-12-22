/**
 * Intake: the step between "user typed a sentence" and "agent starts editing".
 *
 * It rewrites a terse request into a testable brief, drafts an ordered plan,
 * and picks the few questions that genuinely change the result. The rewrite is
 * local and deterministic: it must be instant, work on every lane (including a
 * rate-limited one), and never block the send path on a second model call.
 */
import { resolveMode } from './modes.js'
import { streamChat } from './provider.js'
import { mugenInstantTarget } from './mugen-models.js'
import { freeBaseUrl } from './free-online.js'
import { OPENCODE_CLI_PROVIDER } from './opencode-cli.js'

const STACKS = [
  ['react', ['react', 'next.js', 'nextjs', 'vite', 'jsx', 'tsx']],
  ['vue', ['vue', 'nuxt']],
  ['svelte', ['svelte', 'sveltekit']],
  ['angular', ['angular']],
  ['plain web', ['html', 'css', 'vanilla', 'plain javascript']],
  ['node', ['node', 'express', 'fastify', 'nestjs']],
  ['python', ['python', 'django', 'flask', 'fastapi']],
  ['rust', ['rust', 'cargo', 'axum']],
  ['go', ['golang', ' go ']],
  ['.net', ['c#', 'dotnet', '.net', 'asp.net']],
  ['electron', ['electron']],
  ['react native', ['react native', 'expo']],
  ['flutter', ['flutter', 'dart']],
  ['unity', ['unity']],
  ['godot', ['godot']],
]

const DATA_HINTS = ['database', 'sqlite', 'postgres', 'mysql', 'mongo', 'supabase', 'firebase', 'prisma', 'drizzle', 'redis', 'persist', 'save', 'storage', 'localstorage']
const AUTH_HINTS = ['auth', 'login', 'sign in', 'signup', 'sign up', 'oauth', 'jwt', 'session', 'password', 'account', 'admin', 'permission', 'role']
const UI_HINTS = ['ui', 'design', 'page', 'landing', 'website', 'site', 'app', 'dashboard', 'screen', 'frontend', 'css', 'layout', 'component', 'button', 'form', 'animation']
const API_HINTS = ['api', 'endpoint', 'route', 'server', 'backend', 'graphql', 'rest', 'webhook']
const TEST_HINTS = ['test', 'verify', 'regression', 'spec', 'coverage']

function lower(text) {
  return ` ${String(text || '').toLowerCase()} `
}

function hasAny(text, words) {
  const hay = lower(text)
  return words.some((word) => hay.includes(word))
}

function detectStack(text) {
  const hay = lower(text)
  for (const [name, words] of STACKS) {
    if (words.some((word) => hay.includes(word))) return name
  }
  return ''
}

function detectPlatform(text) {
  const hay = lower(text)
  if (hasAny(text, ['ios', 'android', 'mobile', 'phone app'])) return 'mobile'
  if (hasAny(text, ['desktop', 'windows app', 'mac app', 'electron', 'tauri'])) return 'desktop'
  return 'web'
}

function isQuestion(text) {
  return /\?\s*$/.test(String(text || '').trim())
}

function goalLine(text) {
  const clean = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return 'the request'
  const first = clean.split(/(?<=[.!?])\s/)[0] || clean
  return first.length > 96 ? `${first.slice(0, 93).trim()}...` : first
}

function bullets(items) {
  return items.filter(Boolean).map((item) => `- ${item}`).join('\n')
}

function brief({ text, mode, stack, platform }) {
  const goal = goalLine(text)
  const modeInfo = resolveMode(mode)
  const intent = hasAny(text, ['fix', 'bug', 'broken', 'error', 'crash'])
    ? 'repair'
    : hasAny(text, ['review', 'audit', 'check'])
      ? 'review'
      : hasAny(text, ['plan', 'design', 'architect'])
        ? 'design'
        : hasAny(text, ['research', 'compare', 'explain'])
          ? 'research'
          : 'build'

  const requirements = []
  if (intent === 'repair') {
    requirements.push('Reproduce the failure and identify the root cause before changing code.')
    requirements.push('Fix the cause, not the symptom; add a regression check that fails on the old behaviour.')
  } else if (intent === 'review') {
    requirements.push('Report blockers first with exact file and line references.')
    requirements.push('Separate verified findings from suspicions; state what was not checked.')
  } else if (intent === 'design') {
    requirements.push('Map the current structure and name the trade-offs of each viable option.')
    requirements.push('End with a decision and an ordered migration path.')
  } else if (intent === 'research') {
    requirements.push('Answer directly, then show the evidence and the limits of that evidence.')
    requirements.push('Prefer primary sources over summaries; date anything time-sensitive.')
  } else {
    requirements.push('Deliver the smallest complete version of the request, wired into the existing app.')
    requirements.push('Match the project\'s existing conventions; no parallel architecture for the same concern.')
  }
  if (modeInfo.readOnly) requirements.push('Do not modify files in this mode; deliver analysis and a plan.')
  if (stack) requirements.push(`Stay within the existing ${stack} setup unless the request explicitly asks to change it.`)
  if (hasAny(text, TEST_HINTS)) requirements.push('Run the relevant tests and report the actual command output.')

  const constraints = [
    'Keep existing public behaviour and routes working unless the request explicitly changes them.',
    'No placeholder implementations, dead code, or TODOs left in the delivered path.',
    'Verify on the real local build before claiming the work is done.',
  ]
  if (hasAny(text, ['fast', 'performance', 'slow', 'latency'])) constraints.push('State the metric and the measured delta; no unmeasured optimisation.')
  if (hasAny(text, ['production', 'deploy', 'live', 'users'])) constraints.push('Treat backwards compatibility and error handling as part of the change.')

  const done = modeInfo.readOnly
    ? bullets([
        'Findings are specific, reproducible and ranked by severity.',
        'The plan lists the files and steps needed to act on them.',
        'Open questions are stated instead of guessed.',
      ])
    : bullets([
        'The requested behaviour is implemented and reachable from the real UI or API.',
        'The build and the relevant tests pass; the commands and results are reported.',
        'The diff is scoped to the request and every changed file is explained.',
      ])

  return [
    `## Goal\n${goal}`,
    `## Context\n${[
      stack ? `Existing stack: ${stack}.` : 'Stack: not stated; follow the repository.',
      `Target surface: ${platform}.`,
      `Working mode: ${modeInfo.label} (${modeInfo.blurb}).`,
      `Original request:\n${String(text || '').trim().slice(0, 1200)}`,
    ].join('\n')}`,
    `## Requirements\n${bullets(requirements)}`,
    `## Constraints\n${bullets(constraints)}`,
    `## Definition of done\n${done}`,
  ].join('\n\n')
}

/* Questions asked when the request itself does not raise enough of its own.
   Each one changes what gets built, so they are never filler. */
const FLOOR_QUESTIONS = {
  tests: {
    id: 'tests',
    header: 'Deliverable',
    question: 'What should ship with the change?',
    options: [
      { label: 'Code only', hint: 'The smallest working change' },
      { label: 'Code + tests', hint: 'Cover the new behaviour' },
      { label: 'Code + tests + docs', hint: 'Also update the docs' },
    ],
    multi: false,
  },
  autonomy: {
    id: 'autonomy',
    header: 'Autonomy',
    question: 'How much should I decide on my own?',
    options: [
      { label: 'Make the calls', hint: 'Proceed through the plan without pausing' },
      { label: 'Pause on risk', hint: 'Ask before broad or destructive changes' },
      { label: 'Check each step', hint: 'Confirm before every meaningful change' },
    ],
    multi: false,
  },
  depth: {
    id: 'depth',
    header: 'Depth',
    question: 'How deep should this pass go?',
    options: [
      { label: 'Quick pass', hint: 'Obvious issues and the main paths' },
      { label: 'Thorough', hint: 'Every path the change touches' },
      { label: 'Exhaustive', hint: 'Whole surface, including edge cases' },
    ],
    multi: false,
  },
  deliverable: {
    id: 'deliverable',
    header: 'Output',
    question: 'What should the deliverable be?',
    options: [
      { label: 'Inline answer', hint: 'Findings in the chat, ranked' },
      { label: 'Written report', hint: 'A structured document in the workspace' },
      { label: 'Report + patch plan', hint: 'Findings plus the exact fix steps' },
    ],
    multi: false,
  },
}

function questionsFor({ text, stack, mode }) {
  const qs = []
  const readOnly = resolveMode(mode).readOnly
  const ui = hasAny(text, UI_HINTS) || hasAny(text, ['build', 'make', 'create'])
  if (!stack && ui) {
    qs.push({
      id: 'stack',
      header: 'Stack',
      question: 'What should this be built with?',
      options: [
        { label: 'Match the repo', hint: 'Detect the existing framework and follow it' },
        { label: 'React + Vite', hint: 'Component UI, fast local dev' },
        { label: 'Plain HTML/CSS/JS', hint: 'No build step, portable' },
        { label: 'Something else', hint: 'Name it in the box' },
      ],
      multi: false,
    })
  }
  if (hasAny(text, ['data', 'list', 'save', 'store', 'dashboard', 'account', 'user', 'project']) && !hasAny(text, DATA_HINTS)) {
    qs.push({
      id: 'storage',
      header: 'Data',
      question: 'Where should state live?',
      options: [
        { label: 'In the browser', hint: 'localStorage, no backend' },
        { label: 'Local file / SQLite', hint: 'Persists on this machine' },
        { label: 'A real database', hint: 'Postgres or similar' },
        { label: 'No persistence', hint: 'Session only' },
      ],
      multi: false,
    })
  }
  if (hasAny(text, ['user', 'account', 'admin', 'login', 'dashboard', 'team', 'share']) && !hasAny(text, AUTH_HINTS)) {
    qs.push({
      id: 'auth',
      header: 'Access',
      question: 'Does this need sign-in or roles?',
      options: [
        { label: 'No auth', hint: 'Single local user' },
        { label: 'Simple login', hint: 'Email or username + password' },
        { label: 'Roles', hint: 'Admin and member permissions' },
        { label: 'OAuth', hint: 'GitHub / Google sign-in' },
      ],
      multi: false,
    })
  }
  if (ui) {
    qs.push({
      id: 'direction',
      header: 'Direction',
      question: 'Which visual direction should lead?',
      options: [
        { label: 'Match the app', hint: 'Reuse the existing monochrome system' },
        { label: 'Editorial minimal', hint: 'Type-led, generous space, few colours' },
        { label: 'Premium product', hint: 'Dense, precise, soft depth' },
        { label: 'Playful', hint: 'Colour, motion, personality' },
      ],
      multi: false,
    })
  }
  qs.push({
    id: 'scope',
    header: 'Scope',
    question: 'How far should this first pass go?',
    options: [
      { label: 'Core only', hint: 'Smallest complete version' },
      { label: 'Polished slice', hint: 'Core plus real states and finish' },
      { label: 'Full feature', hint: 'Everything described, including edge cases' },
    ],
    multi: false,
  })
  if (hasAny(text, ['fix', 'refactor', 'security', 'performance', 'review'])) {
    qs.push({
      id: 'verify',
      header: 'Verification',
      question: 'What counts as proof for you?',
      options: [
        { label: 'Tests + build', hint: 'Run the suite and the build' },
        { label: 'Manual check', hint: 'Exercise the real flow and report it' },
        { label: 'Both', hint: 'Automated plus a manual pass' },
      ],
      multi: false,
    })
  }
  if (isQuestion(text)) {
    qs.unshift({
      id: 'answer',
      header: 'Answer',
      question: 'Do you want a direct answer, or should I change the code as well?',
      options: [
        { label: 'Answer only', hint: 'No edits' },
        { label: 'Answer + fix', hint: 'Apply the change once confirmed' },
      ],
      multi: false,
    })
  }
  // Three questions is the floor: a review with one question reads like the
  // agent stopped thinking. Context questions stay first; these fill the gap.
  const pool = readOnly
    ? [FLOOR_QUESTIONS.depth, FLOOR_QUESTIONS.deliverable]
    : [FLOOR_QUESTIONS.tests, FLOOR_QUESTIONS.autonomy]
  for (const q of pool) {
    if (qs.length >= 3) break
    if (!qs.some((existing) => existing.id === q.id)) qs.push(q)
  }
  return qs.slice(0, 5)
}

const STEP_VERBS = 'add|make|fix|create|build|remove|delete|update|change|let|lets|allow|show|display|save|store|use|write|test|deploy|move|rename|implement|refactor|replace|connect|send|support|include|handle|improve|optimi[sz]e|convert|migrate|set up|setup|install|style|redesign|clean up|check|verify|document|explain|find|review'
const STEP_SPLIT = new RegExp(`\\s*(?:;|,\\s*then\\s+|\\s+and\\s+then\\s+|\\s+then\\s+|,?\\s+and\\s+(?=(?:also\\s+)?(?:${STEP_VERBS})\\b)|,\\s+(?=(?:also\\s+)?(?:${STEP_VERBS})\\b))\\s*`, 'i')

function sentenceCase(text) {
  let s = String(text || '').trim().replace(/^(also|then|and)\s+/i, '').replace(/[\s.;,]+$/, '')
  s = s.replace(/^lets\b/i, 'Let')
  return s ? s[0].toUpperCase() + s.slice(1) : ''
}

/** The concrete pieces of work the request itself names, in order. */
export function requestSteps(text) {
  const clean = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/\r/g, '').trim()
  if (!clean) return []
  let chunks = clean.split(/\n+/).map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean)
  if (chunks.length === 1) chunks = chunks[0].split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
  const steps = []
  for (const chunk of chunks) {
    for (const piece of chunk.split(STEP_SPLIT)) {
      const step = sentenceCase(piece)
      if (step.length < 3 || /^(please|thanks|thank you|ok|okay)\b/i.test(step)) continue
      steps.push(step.length > 160 ? `${step.slice(0, 157).trim()}...` : step)
    }
  }
  return steps.slice(0, 10)
}

/** One closing step per mode: how this kind of work is checked or delivered. */
const CLOSING_STEP = {
  build: 'Run it and confirm the change works (build/tests if the project has them).',
  refactor: 'Confirm behaviour is unchanged (build and existing tests).',
  performance: 'Re-measure and report the before/after numbers.',
  test: 'Run the tests and confirm they pass for the right reason.',
  docs: 'Check every command and example in the updated docs is accurate.',
  'bug-find': 'Report the root cause, exact location and the fix.',
  'code-review': 'Read the diff and report issues with file:line and a concrete fix.',
  'security-research': 'Report each finding with impact and the fix.',
  research: 'Answer directly with the sources used.',
  plan: 'Write the recommended plan with the files it touches.',
  architect: 'Write the chosen design, its trade-offs and the migration steps.',
}

function planFor({ text, mode }) {
  const modeInfo = resolveMode(mode)
  const steps = requestSteps(text)
  if (!steps.length) steps.push(sentenceCase(goalLine(text)))
  const closing = CLOSING_STEP[modeInfo.id] || CLOSING_STEP.build
  // A trivial one-line question needs no ceremony; everything else gets one check.
  if (!(steps.length === 1 && isQuestion(text) && modeInfo.readOnly)) steps.push(closing)
  return steps
}

export function buildIntake({ text, mode = 'build' }) {
  const request = String(text || '').trim()
  if (!request) {
    const err = new Error('There is nothing to plan yet.')
    err.status = 400
    throw err
  }
  const stack = detectStack(request)
  const platform = detectPlatform(request)
  const modeInfo = resolveMode(mode)
  const plan = planFor({ text: request, mode: modeInfo.id, stack, platform })
  return {
    mode: modeInfo.id,
    brief: brief({ text: request, mode: modeInfo.id, stack, platform }),
    plan,
    todos: plan.map((content) => ({ content, status: 'pending' })),
    questions: questionsFor({ text: request, stack, mode: modeInfo.id }),
    assumptions: [
      stack ? `Following the existing ${stack} setup.` : 'Following the repository\'s existing stack and conventions.',
      modeInfo.readOnly ? 'This mode is read-only; no files will be modified.' : 'Changes are made directly in the workspace and verified locally.',
    ],
  }
}

export async function buildSmartIntake({ text, mode = 'build', config = null } = {}) {
  const fallback = buildIntake({ text, mode })
  if (!config || config.provider === 'demo' || process.env.MUGEN_NO_AI_INTAKE === '1') {
    return fallback
  }
  try {
    let runCfg = { ...config, instantReply: true, thinkingLevel: 'off' }
    if (runCfg.provider === OPENCODE_CLI_PROVIDER) {
      const target = mugenInstantTarget(runCfg)
      if (target) {
        runCfg = {
          ...runCfg,
          provider: target.provider,
          baseUrl: freeBaseUrl(),
          apiKey: '',
          model: target.model,
        }
      }
    }
    if (!runCfg.baseUrl && runCfg.provider !== 'mugen-free') return fallback
    const sys = [
      'You are MUGEN Prompt Refiner. Given a user request and agent mode, output ONLY valid JSON (no markdown fences) with:',
      '{',
      '  "brief": "sharp, testable 1-2 sentence engineering brief",',
      '  "assumptions": ["1-3 concise assumptions"],',
      '  "plan": ["ordered steps: exactly as many as THIS request needs"],',
      '  "questions": [',
      '    {',
      '      "id": "short_snake_id",',
      '      "header": "Short title (1-3 words)",',
      '      "question": "Specific question that changes the implementation?",',
      '      "recommended": "opt_1",',
      '      "options": [',
      '        { "id": "opt_1", "label": "Option 1", "detail": "Short trade-off" },',
      '        { "id": "opt_2", "label": "Option 2", "detail": "Short trade-off" }',
      '      ]',
      '    }',
      '  ]',
      '}',
      'Plan rules: write only the steps this specific request needs — 1-2 for a small change, more only for genuinely bigger work (max 10). Every step must name the actual feature, file or behaviour from the request. No generic filler such as "understand the codebase", "map the data flow", "handle edge cases" or "write tests" unless the request really calls for it. Never pad to a fixed count.',
      'Include 2-4 genuinely helpful questions tailored to the request. Keep everything crisp.',
    ].join('\n')
    const res = await streamChat({
      config: runCfg,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: `Mode: ${fallback.mode}\nRequest: ${String(text || '').trim()}` },
      ],
      tools: [],
      temperature: 0.25,
      maxTokens: 1100,
      signal: AbortSignal.timeout(20_000),
    })
    const rawText = String(res?.content || res?.reasoning || '').trim()
    const firstBrace = rawText.indexOf('{')
    const lastBrace = rawText.lastIndexOf('}')
    if (firstBrace < 0 || lastBrace <= firstBrace) return fallback
    const parsed = JSON.parse(rawText.slice(firstBrace, lastBrace + 1))
    if (!parsed || typeof parsed !== 'object') return fallback
    const plan = Array.isArray(parsed.plan) && parsed.plan.length
      ? parsed.plan.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 10)
      : fallback.plan
    const assumptions = Array.isArray(parsed.assumptions) && parsed.assumptions.length
      ? parsed.assumptions.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 4)
      : fallback.assumptions
    const questions = Array.isArray(parsed.questions) && parsed.questions.length
      ? parsed.questions.filter((q) => q && q.question && Array.isArray(q.options) && q.options.length >= 2).slice(0, 4).map((q, idx) => ({
          id: String(q.id || `q_${idx + 1}`),
          header: String(q.header || `Decision ${idx + 1}`),
          question: String(q.question),
          recommended: String(q.recommended || q.options[0]?.id || ''),
          options: q.options.slice(0, 4).map((o, oi) => ({
            id: String(o.id || `opt_${oi + 1}`),
            label: String(o.label || o.id || `Option ${oi + 1}`),
            detail: String(o.detail || ''),
          })),
        }))
      : fallback.questions
    return {
      ...fallback,
      brief: typeof parsed.brief === 'string' && parsed.brief.trim() ? parsed.brief.trim() : fallback.brief,
      plan,
      todos: plan.map((content) => ({ content, status: 'pending' })),
      assumptions,
      questions,
      ai: true,
    }
  } catch {
    return fallback
  }
}

/** Merge the brief, the plan and the answered questions into one run message. */
export function composeIntakeMessage({ brief, plan, questions, answers, original }) {
  const parts = [String(brief || '').trim()]
  if (Array.isArray(questions) && questions.length) {
    const lines = []
    for (const q of questions) {
      const answer = answers?.[q.id]
      const value = Array.isArray(answer) ? answer.join(', ') : String(answer || '').trim()
      if (value) lines.push(`- **${q.header || q.question}:** ${value}`)
    }
    if (lines.length) parts.push(`## Clarifications\n${lines.join('\n')}`)
  }
  if (Array.isArray(plan) && plan.length) {
    parts.push(`## Approved plan\n${plan.map((step, i) => `${i + 1}. ${step}`).join('\n')}`)
  }
  if (original && String(original).trim() && !String(brief || '').includes(String(original).trim())) {
    parts.push(`## Original wording\n${String(original).trim()}`)
  }
  return parts.filter(Boolean).join('\n\n')
}

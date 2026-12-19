/**
 * Agent modes.
 *
 * A mode is a working posture, not a skin: it changes the system prompt, the
 * tool policy and the shape of the plan the intake builder produces. Build is
 * the default and keeps full access. Research-style modes are read-only at the
 * gate, so a review cannot quietly rewrite the thing it is reviewing.
 */

export const MODES = [
  {
    id: 'build',
    label: 'Build',
    blurb: 'Implement, test and verify the change',
    icon: 'hammer',
    readOnly: false,
    plan: 'Implement and verify',
    prompt:
      'Implement the change end to end. Read the relevant files first, keep edits minimal and consistent with the codebase, run the build/tests, and fix what fails. Finish with what changed, where, and how it was verified.',
  },
  {
    id: 'plan',
    label: 'Plan',
    blurb: 'Investigate and produce an approved plan',
    icon: 'map',
    readOnly: true,
    plan: 'Investigate and plan',
    prompt:
      'Do not modify files. Investigate the codebase, identify every file and decision the work touches, surface risks and unknowns, and produce a concrete ordered implementation plan with file paths and verification steps. End by asking for approval of the plan.',
  },
  {
    id: 'architect',
    label: 'Architect',
    blurb: 'System design, boundaries and trade-offs',
    icon: 'layers',
    readOnly: true,
    plan: 'Design the system',
    prompt:
      'Act as the architect. Map the current structure, then propose the target structure: boundaries, data flow, interfaces, failure modes and migration path. Compare at least two viable options against real constraints. Produce decision records, not code edits.',
  },
  {
    id: 'bug-find',
    label: 'Bug-Find',
    blurb: 'Hunt defects and reproduce them',
    icon: 'bug',
    readOnly: true,
    plan: 'Find and reproduce defects',
    prompt:
      'Hunt for real defects. Trace the failing path from input to output, read the surrounding code, reproduce with the smallest possible case, and report each finding with severity, exact location (file:line), reproduction steps and the suspected cause. Do not patch files in this mode.',
  },
  {
    id: 'code-review',
    label: 'Code-Review',
    blurb: 'Review changes for defects and risk',
    icon: 'search-check',
    readOnly: true,
    plan: 'Review the change',
    prompt:
      'Review like a senior engineer approving a pull request. Read the diff and the surrounding code. Report blockers first, then non-blocking improvements. Every finding needs a file:line, why it is wrong, and a concrete fix. State what you verified and what you could not.',
  },
  {
    id: 'performance',
    label: 'Performance',
    blurb: 'Find hot paths and prove the cost',
    icon: 'gauge',
    readOnly: true,
    plan: 'Profile and analyse',
    prompt:
      'Work on performance with evidence. Identify hot paths, allocations, repeated I/O, rendering and complexity. Measure or estimate with concrete numbers before recommending a change. Rank findings by impact, name the metric each one moves, and give the smallest safe fix.',
  },
  {
    id: 'refactor',
    label: 'Refactor',
    blurb: 'Restructure without changing behaviour',
    icon: 'git-branch',
    readOnly: false,
    plan: 'Restructure safely',
    prompt:
      'Refactor without changing behaviour. Establish the current behaviour and its tests first, then move in small verified steps. Keep the public surface stable unless the request says otherwise, update every reference, and run the test suite after each meaningful step.',
  },
  {
    id: 'security-research',
    label: 'Security-Research',
    blurb: 'Threat model, audit and prove impact',
    icon: 'shield',
    readOnly: true,
    plan: 'Audit the attack surface',
    prompt:
      'Think like a security researcher. Map trust boundaries and entry points, enumerate plausible weaknesses, then verify each one against the real code or a controlled local reproduction. Report finding, evidence, impact and remediation. Stay inside the workspace and do not touch third-party systems.',
  },
  {
    id: 'research',
    label: 'Research',
    blurb: 'Read code, docs and the web; answer with sources',
    icon: 'book',
    readOnly: true,
    plan: 'Gather and synthesise',
    prompt:
      'Research first, answer second. Read the local code and, when the question is external, fetch primary sources. Separate what the sources say from what you infer. Give a direct answer, the evidence, links, and the open questions that remain.',
  },
  {
    id: 'test',
    label: 'Test',
    blurb: 'Write and run the tests that matter',
    icon: 'flask',
    readOnly: false,
    plan: 'Build the test net',
    prompt:
      'Build confidence with tests. Identify the real behaviours and failure modes, add focused tests at the cheapest useful level, run them, and fix the product when a test exposes a genuine defect. Report coverage of the changed behaviour, not a coverage percentage.',
  },
  {
    id: 'docs',
    label: 'Docs',
    blurb: 'Document what exists and how to use it',
    icon: 'file-text',
    readOnly: false,
    plan: 'Write the documentation',
    prompt:
      'Write documentation that matches the code, not the intention. Read the implementation and existing docs first, then update the smallest set of files. Every command and example must be runnable as written. Prefer concrete examples over adjectives.',
  },
]

export const MODE_IDS = MODES.map((m) => m.id)
export const DEFAULT_MODE = 'build'

export function resolveMode(id) {
  return MODES.find((m) => m.id === id) || MODES[0]
}

export function isReadOnlyMode(id) {
  return resolveMode(id).readOnly
}

/** Short prompt block appended to the system prompt for the active mode. */
export function modePrompt(id) {
  const mode = resolveMode(id)
  return `## Mode: ${mode.label}\n${mode.prompt}`
}

export function publicModes() {
  return MODES.map(({ id, label, blurb, icon, readOnly }) => ({ id, label, blurb, icon, readOnly }))
}

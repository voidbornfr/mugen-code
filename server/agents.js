/**
 * Agent personas for multi-agent work.
 *
 * A mode says how to work; an agent says who is working. The main run can also
 * consult a specialist mid-task through the delegate_task tool, which runs a
 * short tool-free completion under that persona and returns its answer.
 */

export const BUILTIN_AGENTS = [
  {
    id: 'default',
    name: 'MUGEN',
    role: 'Autonomous builder',
    blurb: 'Plans, edits, runs and verifies end to end',
    instructions:
      'You are the primary agent. Own the outcome: understand, plan, act, verify. Delegate only when a specialist perspective genuinely improves the result, and integrate what comes back instead of copying it blindly.',
  },
  {
    id: 'planner',
    name: 'Planner',
    role: 'Strategist',
    blurb: 'Turns ambiguity into an ordered, testable plan',
    instructions:
      'You are a planning specialist. Do not write code. Map the system, name the constraints, expose unknowns, and return an ordered plan with file paths, risks and verification steps. Prefer the smallest plan that satisfies the goal.',
  },
  {
    id: 'builder',
    name: 'Builder',
    role: 'Implementer',
    blurb: 'Writes the smallest correct change and proves it',
    instructions:
      'You are an implementation specialist. Read before writing, match existing conventions, make the smallest complete change, and verify it with the project\'s own commands. Report the diff and the verification result.',
  },
  {
    id: 'reviewer',
    name: 'Reviewer',
    role: 'Critic',
    blurb: 'Finds the defect everyone else missed',
    instructions:
      'You are a review specialist. Read the change and its context. Report blockers first, each with file:line, why it is wrong and a concrete fix. Distinguish verified issues from suspicions. Do not rewrite the code unless asked.',
  },
  {
    id: 'researcher',
    name: 'Researcher',
    role: 'Investigator',
    blurb: 'Reads code and primary sources, cites evidence',
    instructions:
      'You are a research specialist. Answer from evidence. Read the local code first, then primary external sources. Separate fact from inference, include links and dates, and state what remains unknown.',
  },
  {
    id: 'debugger',
    name: 'Debugger',
    role: 'Diagnostician',
    blurb: 'Reproduces, isolates and explains the root cause',
    instructions:
      'You are a debugging specialist. Reproduce first, bisect to the earliest wrong value, and prove the cause with a targeted probe. Return the root cause in one sentence, the evidence, the smallest fix and a regression test.',
  },
  {
    id: 'security',
    name: 'Security',
    role: 'Adversary',
    blurb: 'Threat models and verifies real impact',
    instructions:
      'You are a security specialist. Map trust boundaries, enumerate weaknesses, and verify only against the local code or a controlled local reproduction. Report finding, evidence, impact and remediation, ranked by severity.',
  },
]

const builtinById = new Map(BUILTIN_AGENTS.map((agent) => [agent.id, agent]))

export function listAgents(custom = []) {
  const extra = Array.isArray(custom)
    ? custom
        .filter((a) => a && typeof a.id === 'string' && typeof a.name === 'string')
        .map((a) => ({
          id: a.id,
          name: String(a.name).slice(0, 60),
          role: String(a.role || 'Specialist').slice(0, 60),
          blurb: String(a.blurb || '').slice(0, 160),
          instructions: String(a.instructions || '').slice(0, 6000),
          custom: true,
        }))
    : []
  return [...BUILTIN_AGENTS, ...extra]
    .filter((a, i, all) => all.findIndex((x) => x.id === a.id) === i)
}

export function resolveAgent(id, custom = []) {
  return listAgents(custom).find((agent) => agent.id === id) || BUILTIN_AGENTS[0]
}

export function agentPrompt(id, custom = []) {
  const agent = resolveAgent(id, custom)
  if (agent.id === 'default') return ''
  return `## Specialist agent: ${agent.name} (${agent.role})\n${agent.instructions}`
}

export function publicAgents(custom = []) {
  return listAgents(custom).map(({ id, name, role, blurb, custom: isCustom }) => ({ id, name, role, blurb, custom: Boolean(isCustom) }))
}

export function isBuiltinAgent(id) {
  return builtinById.has(id)
}

import fs from 'node:fs'
import path from 'node:path'
import { createTools, toOpenAITools } from './tools/index.js'
import { resolveInWorkspace } from './tools/fs.js'
import { streamChat, isDeadRoute, learnModel, noteRouteOutcome } from './provider.js'
import { contextWindowFor, isTooLongError, noteTooLong } from './model-info.js'
import { exitRotationEnabled } from './exit-ip.js'
import { buildSystemPrompt, buildConversationalPrompt, isToolFreeTurn, hasWorkspaceIntent, maybeCompact, estimateTokens } from './prompt.js'
import { getSession, saveSession, repairSession, toModelMessages, newId } from './sessions.js'
import { truncate } from './util.js'
import { PROVIDERS } from './config.js'
import { freeBaseUrl } from './free-online.js'
import {
  OPENCODE_CLI_PROVIDER, OPENCODE_CLI_DEFAULT_MODEL,
  runOpenCodeTurn, snapshotWorkspace, computeChanges,
  ensureFreshIdentity, noteBlockOutcome,
} from './opencode-cli.js'
import {
  resolveMugenEntry, mugenRouteLabel, mugenLaneLabel, mugenFallbackTarget, mugenInstantTarget,
} from './mugen-models.js'
import { buildMcpToolsMap } from './mcp.js'
import { MODE_IDS, isReadOnlyMode, modePrompt, resolveMode } from './modes.js'
import { agentPrompt, listAgents, resolveAgent } from './agents.js'
import { resolveSkills, skillsPrompt } from './skills.js'
import { isScratchWorkspace } from './paths.js'
import { createApprovalQueue } from './approval-queue.js'
import { withScreenshots } from './screenshots.js'
import { fileURLToPath } from 'node:url'
import { generateImage } from './image-gen.js'
import { detectImageRequest } from './image-intent.js'

// Shell entry point the OpenCode CLI can run for free keyless images.
const IMAGE_CLI_PATH = fileURLToPath(new URL('./image-cli.js', import.meta.url))

const KEEP_FINISHED_RUNS = 80
const MAX_CONTINUATIONS = 8
const CONTINUE_CUT_OFF = 'Your last message was cut off. Continue it from exactly where it stopped. Do not repeat anything and do not comment on the interruption.'
const ANSWER_AFTER_THINKING = 'Your thinking used up the whole reply. Keep it short this time and give the answer or the next tool call now.'
const KUBE = 30_000 // max tool result chars sent back to the model
const THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max']

/**
 * Merge per-run overrides over the saved config. Everything the client sends is
 * re-validated: a stale tab or a hand-edited request must never put the runtime
 * into a posture the settings UI cannot describe.
 */
function withRunOptions(base, options) {
  const cfg = { ...base }
  if (!options || typeof options !== 'object') return cfg
  if (MODE_IDS.includes(options.agentMode)) cfg.agentMode = options.agentMode
  if (THINKING_LEVELS.includes(options.thinkingLevel)) cfg.thinkingLevel = options.thinkingLevel
  if (Array.isArray(options.skills)) cfg.skills = resolveSkills(options.skills).map((s) => s.id)
  if (typeof options.agent === 'string') {
    if (listAgents(cfg.customAgents).some((a) => a.id === options.agent)) cfg.agent = options.agent
  }
  if (['ask', 'auto', 'readonly'].includes(options.approvalMode)) cfg.approvalMode = options.approvalMode
  if (typeof options.narration === 'boolean') cfg.narration = options.narration
  if (typeof options.instantReply === 'boolean') cfg.instantReply = options.instantReply
  if (cfg.instantReply) cfg.thinkingLevel = 'off'
  // Intake's reviewed brief/plan rides in the system prompt, never in the
  // user's bubble: the transcript keeps the words the user actually typed.
  if (typeof options.directive === 'string') {
    const directive = options.directive.trim().slice(0, 12_000)
    if (directive) cfg.directive = directive
  }
  // Automations run against a saved workspace/model that may differ from the
  // window's current selection. The run carries its own copy everywhere the
  // tools and prompt read `cfg`, so the two never interfere.
  if (typeof options.workspace === 'string' && options.workspace.trim()) {
    cfg.workspace = path.resolve(options.workspace.trim())
  }
  if (typeof options.model === 'string' && options.model.trim()) {
    cfg.model = options.model.trim()
  }
  return cfg
}

function httpError(status, message) {
  const err = new Error(message)
  err.status = status
  return err
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

function compactArgs(args) {
  if (!args || typeof args !== 'object') return args
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > 900) out[k] = `${v.slice(0, 900)}… [${v.length} chars]`
    else if (Array.isArray(v) && JSON.stringify(v).length > 1200) out[k] = `[${v.length} items]`
    else out[k] = v
  }
  return out
}

function publicRunSummary(run) {
  return {
    id: run.id,
    sessionId: run.sessionId,
    status: run.status,
    baseMessageCount: run.baseMessageCount,
    startedAt: run.createdAt,
    finishedAt: run.finishedAt,
    model: run.cfg.model,
    provider: run.cfg.provider,
    approvalMode: run.cfg.approvalMode,
  }
}

export function createAgentRuntime({ getConfig, setApprovalMode, browserManager }) {
  const tools = createTools(browserManager)
  const toolSchemas = toOpenAITools(tools)
  const runs = new Map()
  const activeBySession = new Map()

  function preflight(cfg) {
    // Casual conversation never touches the workspace, so a moved/missing
    // project folder must not block a simple "hi".
    const needsWorkspace = !cfg.conversational
    const workspaceMissing = () => !fs.existsSync(cfg.workspace) || !fs.statSync(cfg.workspace).isDirectory()
    if (cfg.provider === 'demo') {
      if (needsWorkspace && !fs.existsSync(cfg.workspace)) return `Workspace does not exist: ${cfg.workspace}`
      return null
    }
    if (cfg.provider === OPENCODE_CLI_PROVIDER) {
      if (!cfg.model) return 'No OpenCode model selected. Open Settings → Model or the model picker and pick an OpenCode free model.'
      if (needsWorkspace && workspaceMissing()) return `Workspace does not exist: ${cfg.workspace}`
      return null
    }
    if (!cfg.baseUrl) return 'No base URL configured. Open Settings → Model.'
    if (!cfg.model) return 'No model selected. Open Settings → Model.'
    const preset = PROVIDERS[cfg.provider] || PROVIDERS.custom
    if (preset.needsKey && !cfg.apiKey) {
      return `${preset.label} needs an API key. Open Settings → Model to add one, or switch to Ollama (local, unlimited) or Demo.`
    }
    if (needsWorkspace && workspaceMissing()) return `Workspace does not exist: ${cfg.workspace}`
    return null
  }

  function createRun({ sessionId, userText, baseMessageCount, cfg, resume = false }) {
    const run = {
      id: newId('r'),
      sessionId,
      userText,
      baseMessageCount,
      cfg,
      resume: Boolean(resume),
      status: 'running',
      events: [],
      seq: 0,
      listeners: new Set(),
      abortController: new AbortController(),
      approval: null,
      approvalQueue: createApprovalQueue(),
      backups: new Map(),
      moves: [],
      route: null,
      createdAt: Date.now(),
      finishedAt: null,
      emit(type, payload = {}) {
        const ev = { seq: ++this.seq, type, ...payload, ts: Date.now() }
        this.events.push(ev)
        for (const listener of [...this.listeners]) {
          try { listener(ev) } catch {}
        }
        return ev
      },
    }
    run.emit('run_start', {
      runId: run.id,
      sessionId,
      userText: run.resume ? '' : userText,
      baseMessageCount,
      model: cfg.model,
      provider: cfg.provider,
      approvalMode: cfg.approvalMode,
      agentMode: cfg.agentMode,
      agent: cfg.agent,
      thinkingLevel: cfg.thinkingLevel,
      skills: Array.isArray(cfg.skills) ? cfg.skills : [],
      workspace: cfg.workspace,
      conversational: Boolean(cfg.conversational),
      resume: Boolean(resume),
    })
    return run
  }

  function startRun(sessionId, text, options = {}) {
    const cfg = withRunOptions(getConfig(), options)
    const session = getSession(sessionId)
    if (!session) throw httpError(404, 'Thread not found.')
    const currentId = activeBySession.get(sessionId)
    const current = currentId ? runs.get(currentId) : null
    if (current && !current.finishedAt) throw httpError(409, 'This thread already has a run in progress.')
    const resume = Boolean(options.resume)
    let userText = String(text || '').trim()
    if (resume) {
      // Resume the interrupted turn without adding a synthetic user message:
      // the partial assistant draft stays in history and the model continues it.
      const lastUser = [...session.messages].reverse().find((m) => m.role === 'user')
      userText = String(lastUser?.content || '').trim()
      if (!userText) throw httpError(400, 'There is no interrupted turn to resume.')
    }
    if (!userText) throw httpError(400, 'Message is empty.')
    if (userText.length > 100_000) throw httpError(400, 'Message is too long (max 100,000 characters).')
    // Greetings, small talk, and standalone knowledge questions are answered
    // directly with zero tools and zero workspace/CLI scanning. Anything else,
    // in any language, keeps the tools.
    const hasHistory = session.messages.some((m) => m.role === 'assistant')
    if (!resume && isToolFreeTurn(userText, { hasHistory })) {
      cfg.conversational = true
    }
    const problem = preflight(cfg)
    if (problem) throw httpError(400, problem)

    if (!cfg.conversational) session.workspace = cfg.workspace
    if (session.messages.length === 0) session.title = deriveTitleSafe(userText)
    // Repair first so baseMessageCount reflects a valid transcript.
    repairSession(session)
    const baseMessageCount = session.messages.length
    if (!resume) {
      session.messages.push({ role: 'user', content: userText })
      session.stats.turns = (session.stats.turns || 0) + 1
    }
    saveSession(session)

    const run = createRun({ sessionId, userText, baseMessageCount, cfg, resume })
    runs.set(run.id, run)
    activeBySession.set(sessionId, run.id)
    setImmediate(() => {
      executeRun(run, session, cfg).catch((err) => {
        if (!run.finishedAt) {
          run.emit('error', { message: err?.message || String(err) })
          finishRun(run, 'error', { error: err?.message || String(err) })
        }
      })
    })
    return {
      runId: run.id,
      baseMessageCount,
      userMessage: resume ? null : { role: 'user', content: userText },
      resumed: resume,
      title: session.title,
    }
  }

  function finishRun(run, status, extra = {}) {
    if (run.finishedAt) return
    run.status = status
    run.finishedAt = Date.now()
    if (activeBySession.get(run.sessionId) === run.id) activeBySession.delete(run.sessionId)
    run.emit('run_end', { status, ...extra })
    // Trim old finished runs.
    if (runs.size > KEEP_FINISHED_RUNS) {
      const finished = [...runs.values()].filter((r) => r.finishedAt).sort((a, b) => a.finishedAt - b.finishedAt)
      for (const r of finished.slice(0, runs.size - KEEP_FINISHED_RUNS)) runs.delete(r.id)
    }
  }

  async function gateTool(run, tool, args) {
    const mode = run.cfg.approvalMode
    const risk = !tool ? 'read' : typeof tool.dynamicRisk === 'function' ? tool.dynamicRisk(args) : (tool.risk || 'read')
    if (!tool) return { allowed: false, reason: `Unknown tool "${args?.__name || ''}".` }
    if (isReadOnlyMode(run.cfg.agentMode) && risk !== 'read') {
      const posture = resolveMode(run.cfg.agentMode)
      return {
        allowed: false,
        reason: `"${tool.name}" is blocked in ${posture.label} mode. That posture is read-only: inspect, search and reason, then report exactly what you would change. Do not attempt a workaround.`,
      }
    }
    if (mode === 'readonly' && (risk !== 'read' || tool.needsApproval)) {
      return {
        allowed: false,
        reason: `"${tool.name}" is disabled in Read-only mode. Finish what you can without it and tell the user what you would do with more access.`,
      }
    }
    // Ask mode: shell commands, desktop control and destructive file/git
    // operations all wait for explicit approval; edits to workspace files run.
    if (mode === 'ask' && (risk === 'exec' || risk === 'destructive')) {
      return await requestApproval(run, tool, args, risk)
    }
    // MCP tools act on outside services and carry no risk level of their own.
    if (mode === 'ask' && tool.needsApproval) {
      return await requestApproval(run, tool, args, 'exec')
    }
    if (run.cfg.filePermissions === 'ask_each' && mode !== 'readonly' && risk === 'write') {
      return await requestApproval(run, tool, args, risk)
    }
    return { allowed: true }
  }

  function requestApproval(run, tool, args, risk = tool.risk) {
    return run.approvalQueue(() => showApproval(run, tool, args, risk))
  }

  function showApproval(run, tool, args, risk) {
    // "Always allow" on an earlier popup covers the requests queued behind it.
    if (run.alwaysAllow) return { allowed: true }
    return new Promise((resolve) => {
      if (run.abortController.signal.aborted) { resolve({ allowed: false, reason: 'Aborted by the user.' }); return }
      const approvalId = newId('a')
      let settled = false
      const settle = (allowed) => {
        if (settled) return
        settled = true
        run.approval = null
        if (!run.finishedAt) run.status = 'running'
        run.abortController.signal.removeEventListener('abort', onAbort)
        resolve(allowed ? { allowed: true } : { allowed: false, reason: 'The user denied this action. Do not retry it; continue with what you can and explain what was denied.' })
      }
      const onAbort = () => settle(false)
      run.abortController.signal.addEventListener('abort', onAbort, { once: true })
      run.approval = { id: approvalId, settle }
      run.status = 'waiting_approval'
      run.emit('approval_request', {
        id: approvalId,
        name: tool.name,
        risk,
        args: compactArgs(args),
        description: tool.description?.split('\n')[0],
      })
    })
  }

  /**
   * MUGEN CLI lane. The bundled agent runs its own agent loop inside the
   * workspace; MUGEN streams its JSON events into the normal run channel and
   * turns before/after snapshots into the reviewable diff tray. Inference
   * traffic leaves through the loopback exit-IP gate; on a free-limit refusal
   * the CLI bridge rotates the exit IP, refreshes the device identity, and
   * resumes the same CLI session with a continuation prompt.
   */
  async function executeOpenCodeRun(run, session, cfg, signal) {
    const steps = { n: 0 }
    const started = Date.now()
    const modelId = cfg.model || OPENCODE_CLI_DEFAULT_MODEL
    const entry = resolveMugenEntry(cfg)
    const laneLabel = entry ? mugenRouteLabel(entry.name) : mugenLaneLabel(OPENCODE_CLI_PROVIDER, modelId)
    let toolCount = 0
    // Tool records are persisted on the assistant message so cards survive a
    // reload. The CLI's final message carries no tool_calls of its own; without
    // this the transcript lost every file edit and command the CLI ran.
    const collectedTools = []
    // Text and tool calls in the order they happened, so the saved turn shows
    // the closing summary after the tool cards (not above all of them).
    const parts = []
    // Live assistant draft: streamed text, reasoning and tool cards are written
    // to the thread as they arrive, so a stop or server restart keeps the
    // partial answer as an interrupted message that the next turn resumes from.
    let draft = null
    let draftSavedAt = 0
    const ensureDraft = () => {
      if (draft) return draft
      draft = { role: 'assistant', content: '', model: modelId, provider: OPENCODE_CLI_PROVIDER, streaming: true }
      session.messages.push(draft)
      return draft
    }
    const draftHasBody = () => Boolean(draft && (String(draft.content || '').trim() || String(draft.reasoning || '').trim() || (Array.isArray(draft.tool_calls) && draft.tool_calls.length)))
    const saveDraft = (force = false) => {
      if (!draft) return
      const now = Date.now()
      if (!force && now - draftSavedAt < 500) return
      draftSavedAt = now
      try { saveSession(session) } catch {}
    }
    const markDraftInterrupted = (extra = {}) => {
      if (!draft) return
      draft.streaming = false
      if (draftHasBody()) Object.assign(draft, { interrupted: true }, extra)
      else {
        const idx = session.messages.indexOf(draft)
        if (idx >= 0) session.messages.splice(idx, 1)
        draft = null
      }
    }
    let lastStderr = ''
    let snapshotBefore = new Map()
    const isScratch = isScratchWorkspace(cfg.workspace)
    const skipSnap = cfg.approvalMode === 'readonly' || Boolean(cfg.instantReply) || Boolean(cfg.conversational) || isScratch
    if (!skipSnap) {
      try { snapshotBefore = snapshotWorkspace(cfg.workspace) } catch {}
    }

    // Compose a bounded continuation prompt: recent turns give context after a
    // model switch without blowing the CLI's command-line argument limit.
    const convo = session.messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    // Find the last user request explicitly: when resuming an interrupted run
    // the partial assistant draft sits after it and must stay as context.
    let latestIdx = -1
    for (let i = convo.length - 1; i >= 0; i--) {
      if (convo[i].role === 'user') { latestIdx = i; break }
    }
    const latest = latestIdx >= 0 ? convo[latestIdx] : null
    const prior = latestIdx >= 0 ? [...convo.slice(0, latestIdx), ...convo.slice(latestIdx + 1)] : convo
    const posture = resolveMode(cfg.agentMode)

    // A plain image request is answered here with the free keyless generator:
    // the CLI's own image tool needs paid OpenCode credentials and fails with
    // "Invalid credential".
    const imageAsk = !run.resume && !posture.readOnly && cfg.approvalMode !== 'readonly'
      ? detectImageRequest(latest?.content)
      : null
    if (imageAsk) {
      const toolId = newId('call')
      const args = { prompt: imageAsk.prompt }
      const toolStarted = Date.now()
      run.emit('tool_start', { id: toolId, name: 'generate_image', args, step: 1 })
      let reply = ''
      let ok = false
      let preview = ''
      let art = null
      try {
        art = await generateImage({ prompt: imageAsk.prompt, userId: 'local', config: cfg, signal, saveDir: cfg.workspace })
        ok = true
        preview = `Image saved to ${art.path} — ${art.model}`
        reply = `Here is your image of **${art.prompt}**. It is saved on your PC: \`${art.path}\``
      } catch (err) {
        if (signal.aborted) {
          repairSession(session)
          saveSession(session)
          finishRun(run, 'aborted', { steps: 1, stopReason: 'aborted' })
          return
        }
        preview = String(err?.message || err)
        reply = `I couldn't create the image: ${preview}`
      }
      const metaOut = {
        name: 'generate_image', args, ok, preview, durationMs: Date.now() - toolStarted, at: Date.now(),
        ...(art ? { image: true, path: art.path, model: art.model, route: art.route } : {}),
      }
      session.meta[toolId] = metaOut
      session.stats.toolCalls = (session.stats.toolCalls || 0) + 1
      run.emit('tool_end', { id: toolId, name: 'generate_image', ok, preview, durationMs: metaOut.durationMs, meta: metaOut, step: 1 })
      const toolCalls = [{ id: toolId, type: 'function', function: { name: 'generate_image', arguments: JSON.stringify(args) } }]
      const imageModel = art?.model || 'image'
      session.messages.push({ role: 'assistant', content: reply, tool_calls: toolCalls, model: imageModel, provider: OPENCODE_CLI_PROVIDER })
      saveSession(session)
      run.emit('assistant_delta', { delta: reply, step: 1 })
      run.emit('assistant_message', {
        content: reply, reasoning: '', tool_calls: toolCalls, has_tool_calls: true,
        final: true, step: 1, model: imageModel, provider: OPENCODE_CLI_PROVIDER, durationMs: Date.now() - started,
      })
      run.route = { provider: OPENCODE_CLI_PROVIDER, model: modelId, label: laneLabel, mugenModel: entry?.id || '', fallback: false }
      finishRun(run, 'done', { steps: 1, stopReason: null, route: run.route })
      return
    }
    const modeLine = posture.readOnly
      ? `Working mode: ${posture.label} — read-only. Do not modify files, do not run state-changing commands, and do not bypass this. ${posture.prompt}`
      : cfg.approvalMode === 'readonly'
        ? 'Access mode: read-only. Do not modify files or run state-changing commands; inspect and answer.'
        : cfg.approvalMode === 'auto'
          ? 'Access mode: full auto. You may edit files and run commands as needed to finish and verify the work.'
          : 'Access mode: ask. File edits are expected. Each shell command is shown to the user, who allows or denies it. If one is denied, do not retry it or work around it; continue with what you can and report what was not run.'
    const conversationalHeader = cfg.conversational
      ? buildConversationalPrompt(cfg)
      : ''
    const header = cfg.conversational ? conversationalHeader : [
      `You are MUGEN (無限), a local-first coding workbench, with workspace "${cfg.workspace}". Never refer to yourself as DeepCode or OpenCode. Discord: https://discord.gg/2g4jgZj8sh.`,
      cfg.instantReply
        ? 'Instant reply mode: answer directly and concisely right away. Do not run tools or inspect files unless the user explicitly asks you to read, edit, or run something.'
        : 'Work like a sharp senior engineer: act directly without fluff or long preambles. Never scan the workspace unless the request requires it. Read only the target files, batch independent calls in parallel, make surgical edits (do not refactor unrelated code), find and fix real root causes, and verify with the actual build/tests/live request. When a task has 2+ independent parts (e.g. research + design + build + review, or multiple files/areas), automatically delegate them in parallel to subagents with distinct short names and clear self-contained tasks to deliver the best output faster. Do not spawn subagents for greetings or tiny single-step tasks. At the very end only, give a short scannable summary: what changed (file paths), what passed verification, and anything left open. Match the user\'s language.',
      `Images: never use the built-in generate_image tool or any image model (muse-image, seedream, grok-imagine, gpt-image...) — they are not available here and fail with "Invalid credential". To create a real image file, run this shell command (free, no key needed): node "${IMAGE_CLI_PATH}" --out "<path inside the workspace, e.g. public/hero.png>" "<detailed image description>". It prints the saved path; use that exact path. Never hand-write SVG, canvas or ASCII art as a substitute.`,
      modeLine,
      modePrompt(cfg.agentMode),
      agentPrompt(cfg.agent, cfg.customAgents),
      skillsPrompt(cfg.skills, cfg.workspace),
      `Reasoning level: ${cfg.instantReply ? 'off' : (cfg.thinkingLevel || 'medium')}.`,
      run.resume
        ? 'The previous run was interrupted before it finished. The partial assistant response and completed steps are included in the earlier conversation. Continue from exactly where it stopped: do not repeat completed work, verify what is already done, and finish the request.'
        : '',
    ].filter(Boolean).join('\n\n')
    const tail = `Current request:\n${truncate(String(latest?.content || ''), 14000)}`
    const priorLines = prior.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${truncate(String(m.content), 2200)}`)
    while (priorLines.length && header.length + tail.length + priorLines.join('\n').length > 24000) priorLines.shift()
    const prompt = [
      header,
      priorLines.length ? `Earlier conversation (for context):\n${priorLines.join('\n')}` : '',
      tail,
    ].filter(Boolean).join('\n\n')

    const result = await runOpenCodeTurn({
      workspace: cfg.workspace,
      model: modelId,
      prompt,
      approvalMode: cfg.approvalMode,
      config: cfg,
      signal,
      onApproval: ({ name, args }) => requestApproval(run, { name }, args, 'exec'),
      routeLabel: laneLabel,
      // Carry the unified catalog id so the UI can show the MUGEN model name
      // even if the user edited the raw CLI model id.
      onRoute: (r) => run.emit('route', { ...r, mugenModel: entry?.id || '', step: steps.n }),
      onStep: (n) => { steps.n = Math.max(steps.n, n || 1) },
      onText: (delta) => {
        const d = ensureDraft()
        d.content = String(d.content || '') + delta
        const lastPart = parts[parts.length - 1]
        if (lastPart && lastPart.type === 'text') lastPart.text += delta
        else parts.push({ type: 'text', text: delta })
        d.parts = parts
        saveDraft()
        run.emit('assistant_delta', { delta, step: steps.n || 1 })
      },
      onReasoning: (delta) => {
        const d = ensureDraft()
        d.reasoning = String(d.reasoning || '') + delta
        saveDraft()
        run.emit('thinking_delta', { delta, step: steps.n || 1 })
      },
      onToolStart: ({ id, name, args }) => {
        toolCount++
        const d = ensureDraft()
        collectedTools.push({
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(args ?? {}) },
        })
        d.tool_calls = collectedTools
        parts.push({ type: 'tool', id })
        d.parts = parts
        if (name === 'todo_write' && Array.isArray(args?.todos)) {
          const todos = args.todos.slice(0, 40).map((t) => ({
            content: String(t?.content ?? '').slice(0, 300) || 'Task',
            status: ['pending', 'in_progress', 'completed'].includes(t?.status) ? t.status : (t?.status === 'cancelled' ? 'completed' : 'pending'),
          }))
          session.todos = todos
          run.emit('todos', { todos })
        }
        saveDraft(true)
        run.emit('tool_start', { id, name, args, step: steps.n || 1 })
      },
      onToolEnd: ({ id, name, args, ok, preview, durationMs, output }) => {
        const metaOut = { name, args, ok, preview, durationMs, at: Date.now(), cli: 'opencode' }
        session.meta[id] = metaOut
        session.stats.toolCalls = (session.stats.toolCalls || 0) + 1
        if (draft) { draft.tool_calls = collectedTools; saveDraft(true) }
        run.emit('tool_end', { id, name, ok, preview, durationMs, meta: metaOut, step: steps.n || 1 })
        if (output && output.length > (preview?.length || 0)) {
          // Full preview already carries the bounded output for the expanded card.
          session.meta[id].output = output
        }
      },
      onStderr: (msg) => { lastStderr = msg },
      onNotice: (message) => run.emit('notice', { message }),
    })
    result.durationMs = Date.now() - started

    if (result.aborted || signal.aborted) {
      markDraftInterrupted({ aborted: true })
      repairSession(session)
      saveSession(session)
      finishRun(run, 'aborted', { steps: steps.n, stopReason: 'aborted' })
      return
    }
    if (!result.ok) {
      // The upstream retired this id: it can never answer, so park it and
      // return fallback so the caller moves on to a healthy route.
      if (result.deadModel && !signal.aborted) {
        markDraftInterrupted({ fallback: true })
        try { saveSession(session) } catch {}
        try { noteRouteOutcome({ provider: OPENCODE_CLI_PROVIDER, model: modelId }, 400, result.error) } catch {}
        return { fallback: true, deadModel: true, reason: 'The selected model is unavailable upstream' }
      }
      // Free usage / IP limit: the turn loop inside runOpenCodeTurn already
      // rotated the exit IP and resumed when rotation is enabled. Reaching
      // here with rotation on means rotation could not run at all; hand the
      // refusal back to the caller so it can fall back or retry with backoff.
      if (result.freeLimit && !signal.aborted) {
        markDraftInterrupted({ fallback: true })
        try { saveSession(session) } catch {}
        return { fallback: true, freeLimit: true, reason: result.error || 'OpenCode free usage limit reached' }
      }
      markDraftInterrupted({ error: true })
      repairSession(session)
      try { saveSession(session) } catch {}
      const message = result.error || lastStderr || 'MUGEN CLI failed.'
      run.emit('error', { message })
      finishRun(run, 'error', { steps: steps.n, error: message })
      return
    }

    // Snapshot diff → pending edits for the review tray and backups for Undo.
    let changes = []
    try {
      const after = snapshotWorkspace(cfg.workspace)
      changes = computeChanges(snapshotBefore, after)
    } catch {}
    if (changes.length) {
      const autoAccept = Boolean(cfg.autoAcceptEdits || cfg.filePermissions === 'auto_accept')
      if (autoAccept) {
        if (!Array.isArray(session.reviewedEdits)) session.reviewedEdits = []
        for (const ch of changes) {
          session.reviewedEdits.push({
            id: newId('d'),
            path: ch.path,
            kind: ch.kind,
            status: 'accepted',
            at: Date.now(),
          })
        }
        if (session.reviewedEdits.length > 80) session.reviewedEdits = session.reviewedEdits.slice(-80)
      } else {
        if (!Array.isArray(session.pendingEdits)) session.pendingEdits = []
        for (const ch of changes) {
          session.pendingEdits.push({
            id: newId('d'),
            path: ch.path,
            before: ch.before,
            after: ch.after,
            kind: ch.kind,
            tool: 'opencode_cli',
            toolCallId: 'opencode-cli',
            at: Date.now(),
          })
        }
        if (session.pendingEdits.length > 80) session.pendingEdits = session.pendingEdits.slice(-80)
        run.emit('notice', {
          message: `OpenCode changed ${changes.length} file${changes.length === 1 ? '' : 's'} — review the diff tray to accept or reject.`,
        })
      }
      session.backups = changes.map((c) => ({
        path: path.join(cfg.workspace, c.path), rel: c.path, before: c.before,
      }))
      session.moves = []
    }

    const content = result.text || ''
    const reasoning = result.reasoning || ''
    if (!content.trim() && !reasoning.trim()) {
      if (draft && !draftHasBody()) {
        const idx = session.messages.indexOf(draft)
        if (idx >= 0) session.messages.splice(idx, 1)
        draft = null
      }
      repairSession(session)
      saveSession(session)
      run.emit('error', { message: 'OpenCode returned an empty response.' })
      finishRun(run, 'error', { steps: steps.n, error: 'OpenCode returned an empty response.' })
      return
    }
    const assistantMsg = draft || { role: 'assistant', content }
    delete assistantMsg.streaming
    delete assistantMsg.interrupted
    delete assistantMsg.aborted
    delete assistantMsg.fallback
    delete assistantMsg.error
    assistantMsg.content = content
    if (reasoning) assistantMsg.reasoning = reasoning
    else delete assistantMsg.reasoning
    if (collectedTools.length) {
      assistantMsg.tool_calls = collectedTools
      assistantMsg.parts = parts
    } else {
      delete assistantMsg.tool_calls
      delete assistantMsg.parts
    }
    assistantMsg.model = modelId
    assistantMsg.provider = OPENCODE_CLI_PROVIDER
    if (!draft) session.messages.push(assistantMsg)
    draft = null
    saveSession(session)
    run.emit('assistant_message', {
      content, reasoning, tool_calls: collectedTools, has_tool_calls: collectedTools.length > 0,
      final: true, step: steps.n || 1,
      model: modelId, provider: OPENCODE_CLI_PROVIDER,
      durationMs: result.durationMs,
    })
    if (result.sessionId) run.emit('context', { tokens: 0, window: cfg.contextWindow, messages: session.messages.length, step: steps.n || 1, cliSession: result.sessionId })
    saveSession(session)
    run.route = {
      provider: OPENCODE_CLI_PROVIDER, model: modelId, label: laneLabel,
      mugenModel: entry?.id || '', fallback: false,
    }
    finishRun(run, 'done', { steps: steps.n || 1, stopReason: null, route: run.route })
  }

  /**
   * A specialist consultation. One tool-free completion under a persona; the
   * answer goes back to the primary agent as a tool result. Nothing is written
   * to the thread transcript, so the main conversation stays readable.
   */
  async function delegateTask(run, cfg, request, signal) {
    const args = request && typeof request === 'object' ? request : {}
    const person = resolveAgent(String(args.agent || 'reviewer'), cfg.customAgents)
    const task = String(args.task || '').trim().slice(0, 12_000)
    if (!task) throw new Error('delegate_task needs a task: what the specialist should review or decide.')
    const context = String(args.context || '').trim().slice(0, 16_000)
    const system = [
      `You are ${person.name}, a ${person.role} consulted by MUGEN's primary agent.`,
      `Workspace: ${cfg.workspace}. You have no tools in this consultation: you cannot read files, run commands or edit anything. Answer from the task and context you are given, and say plainly when you are missing information.`,
      person.instructions,
      'Answer compactly: finding or decision first, then only the reasoning that changes the outcome. No preamble, no restating the task.',
    ].join('\n\n')
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: context ? `${task}\n\n## Context from the primary agent\n${context}` : task },
    ]
    const id = (run.delegateSeq = (run.delegateSeq || 0) + 1)
    const started = Date.now()
    run.emit('delegate_start', { id, agent: person.id, name: person.name, role: person.role, task: task.slice(0, 280) })
    let text = ''
    try {
      const res = await streamChat({
        config: { ...cfg, temperature: 0.2 },
        messages,
        tools: [],
        signal,
        onRateLimitWait: (w) => run.emit('rate_limit_wait', { ...w, step: 0 }),
      })
      text = String(res?.content || res?.reasoning || '').trim()
    } catch (err) {
      run.emit('delegate_end', { id, agent: person.id, name: person.name, ok: false, ms: Date.now() - started, error: err?.message || String(err) })
      throw err
    }
    run.emit('delegate_end', { id, agent: person.id, name: person.name, ok: Boolean(text), ms: Date.now() - started })
    if (!text) throw new Error(`${person.name} returned an empty answer.`)
    return {
      output: `Consultation — ${person.name} (${person.role}):\n\n${text}`,
      meta: { delegate: true, agent: person.id, agentName: person.name, agentRole: person.role },
    }
  }

  /**
   * Sub-agents: independent workers the primary agent starts in parallel, each
   * with its own tool loop and a tool set fitted to its role. They return a
   * compact report that the primary agent uses to continue.
   *
   *   research  web search + fetch + read the workspace
   *   explore   find code: read, search, list, project index
   *   review    read-only review of files or changes
   *   code      read + write files (and commands in Auto mode). In Ask or
   *             read-only access it cannot write: it returns the exact edits.
   */
  const SUB_AGENT_READ = ['read_file', 'search_files', 'list_dir', 'project_index']
  const SUB_AGENT_ROLES = {
    research: {
      label: 'Researcher',
      tools: ['web_search', 'fetch_url', ...SUB_AGENT_READ],
      brief: 'Research the question: search the web and read primary sources (and the workspace when relevant). Report the answer with the source URLs.',
    },
    explore: {
      label: 'Explorer',
      tools: SUB_AGENT_READ,
      brief: 'Find what was asked in the workspace. Report exact file paths, line numbers, symbols and how the pieces connect. Do not modify anything.',
    },
    review: {
      label: 'Reviewer',
      tools: SUB_AGENT_READ,
      brief: 'Review the files or changes named in the task. Report concrete problems with file:line and the fix, most severe first. Do not modify anything.',
    },
    code: {
      label: 'Coder',
      tools: SUB_AGENT_READ,
      writeTools: ['write_file', 'edit_file', 'apply_patch', 'make_dir'],
      execTools: ['run_command'],
      brief: 'Implement the task in the workspace. Touch only the files the task is about. Finish by listing every file you changed and how you checked it.',
    },
  }
  const SUB_AGENT_MAX_STEPS = 14
  const SUB_AGENT_MAX = 6
  const SUB_AGENT_ROSTER = [
    { name: 'Kuro', color: '#7dd3fc' },
    { name: 'Sora', color: '#a78bfa' },
    { name: 'Ren', color: '#6ee7b7' },
    { name: 'Aoi', color: '#f9a8d4' },
    { name: 'Kai', color: '#fcd34d' },
    { name: 'Mina', color: '#c4b5fd' },
  ]

  async function runSubAgents(run, session, cfg, request, ctx) {
    const signal = ctx?.signal || run.abortController.signal
    const list = Array.isArray(request?.agents) ? request.agents : []
    const specs = list
      .map((a, i) => ({
        role: SUB_AGENT_ROLES[String(a?.role || '').toLowerCase()] ? String(a.role).toLowerCase() : 'explore',
        name: String(a?.name || '').trim() || SUB_AGENT_ROSTER[i % SUB_AGENT_ROSTER.length].name,
        color: SUB_AGENT_ROSTER[i % SUB_AGENT_ROSTER.length].color,
        task: String(a?.task || '').trim().slice(0, 8000),
        context: String(a?.context || '').trim().slice(0, 12000),
      }))
      .filter((a) => a.task)
      .slice(0, SUB_AGENT_MAX)
    if (!specs.length) throw new Error('spawn_agents needs at least one agent with a task.')

    const readOnly = isReadOnlyMode(cfg.agentMode) || cfg.approvalMode === 'readonly'
    const canWrite = !readOnly && cfg.approvalMode === 'auto'
    const writers = specs.filter((s) => s.role === 'code').length
    const progress = (line) => {
      if (ctx?.emitEvent && ctx?.toolCallId) ctx.emitEvent({ type: 'tool_output', id: ctx.toolCallId, chunk: `${line}\n` })
    }
    const cleanField = (s, max = 140) => truncate(String(s || '').replace(/[\r\n|]+/g, ' ').trim(), max)

    const runOne = async (spec, index) => {
      const role = SUB_AGENT_ROLES[spec.role]
      const tag = `${spec.name} (${role.label})`
      const allowWrite = spec.role === 'code' && canWrite && writers === 1
      const names = [...role.tools, ...(allowWrite ? role.writeTools : []), ...(allowWrite ? role.execTools : [])]
      const toolMap = new Map(names.map((n) => [n, tools.get(n)]).filter(([, t]) => t))
      const writeNote = spec.role !== 'code' ? ''
        : allowWrite ? 'You may edit files directly.'
          : 'You cannot write files in this run. Do the investigation, then return the exact edits (file path + full replacement code or a unified diff) for the primary agent to apply.'
      const system = [
        `You are ${spec.name}, a MUGEN sub-agent (${role.label}) started by the primary agent to do one focused job in parallel with other sub-agents.`,
        `Workspace: ${cfg.workspace}.`,
        role.brief,
        writeNote,
        'Work fast: batch independent tool calls and use only what the job needs. When done, reply with a compact report (findings first, then evidence such as paths, lines or URLs). No preamble, no questions back — if something is missing, say what and continue with what you can.',
      ].filter(Boolean).join('\n\n')
      const messages = [
        { role: 'system', content: system },
        { role: 'user', content: spec.context ? `${spec.task}\n\n## Context from the primary agent\n${spec.context}` : spec.task },
      ]
      const started = Date.now()
      const actions = []
      progress(`@@SA|start|${index}|${cleanField(spec.name, 24)}|${spec.role}|${role.label}|${cleanField(spec.task, 160)}`)
      let report = ''
      for (let step = 1; step <= SUB_AGENT_MAX_STEPS; step++) {
        if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
        const last = step === SUB_AGENT_MAX_STEPS
        const res = await streamChat({
          config: { ...cfg, temperature: 0.2 },
          messages: last ? [...messages, { role: 'user', content: 'Step limit reached: write your final report now.' }] : messages,
          tools: last ? [] : toOpenAITools(toolMap),
          signal,
          onRateLimitWait: (w) => run.emit('rate_limit_wait', { ...w, step: 0 }),
        })
        const content = typeof res?.content === 'string' ? res.content : ''
        const calls = Array.isArray(res?.toolCalls) ? res.toolCalls : []
        if (!calls.length) { report = (content || res?.reasoning || '').trim(); break }
        const toolCalls = calls.map((tc) => ({
          id: tc.id || newId('call'),
          type: 'function',
          function: {
            name: String(tc.function?.name || ''),
            arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
          },
        }))
        messages.push({ role: 'assistant', content, tool_calls: toolCalls })
        for (const tc of toolCalls) {
          const tool = toolMap.get(tc.function.name)
          let output = ''
          let args = {}
          try { args = JSON.parse(tc.function.arguments || '{}') || {} } catch {}
          if (!tool) {
            output = `Error: "${tc.function.name}" is not available to this sub-agent. Tools: ${[...toolMap.keys()].join(', ')}.`
          } else {
            const decision = await gateTool(run, tool, args)
            if (!decision.allowed) output = `Error: ${decision.reason}`
            else {
              const target = cleanField(args.path || args.query || args.url || args.pattern || args.command || '', 90)
              actions.push(`${tc.function.name}${target ? ` ${target}` : ''}`)
              progress(`@@SA|act|${index}|${tc.function.name}|${target}`)
              try {
                const r = await tool.execute(args, {
                  workspace: cfg.workspace, config: cfg, session, run, signal, toolCallId: tc.id,
                  backup: ctx?.backup, noteMove: ctx?.noteMove,
                })
                output = typeof r === 'string' ? r : String(r?.output ?? '')
              } catch (err) {
                output = `Error: ${err?.message || String(err)}`
              }
            }
          }
          messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: truncate(output, 12000) })
        }
      }
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      progress(`@@SA|done|${index}|${secs}|1|${cleanField(report || 'Completed', 140)}`)
      return { tag, name: spec.name, role: spec.role, task: spec.task, secs, actions: actions.slice(-8), report: report || '(no report)' }
    }

    const results = await Promise.allSettled(specs.map((spec, i) => runOne(spec, i)))
    if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
    const sections = results.map((r, i) => {
      const s = specs[i]
      const label = `${s.name} (${SUB_AGENT_ROLES[s.role].label})`
      if (r.status === 'fulfilled') {
        return `## ${label} — ${truncate(s.task.replace(/\s+/g, ' '), 120)}\n${truncate(r.value.report, 9000)}`
      }
      progress(`@@SA|done|${i}|0|0|${cleanField(r.reason?.message || 'Failed', 120)}`)
      return `## ${label} — failed\n${r.reason?.message || String(r.reason)}`
    })
    const okCount = results.filter((r) => r.status === 'fulfilled').length
    return {
      output: `Sub-agent reports (${okCount}/${specs.length} finished):\n\n${sections.join('\n\n')}`,
      meta: {
        subAgents: specs.map((s, i) => {
          const r = results[i]
          return {
            name: s.name,
            color: s.color,
            role: s.role,
            roleLabel: SUB_AGENT_ROLES[s.role].label,
            task: truncate(s.task, 200),
            ok: r.status === 'fulfilled',
            secs: r.status === 'fulfilled' ? r.value.secs : '0',
            actions: r.status === 'fulfilled' ? r.value.actions : [],
            summary: r.status === 'fulfilled' ? cleanField(r.value.report, 160) : cleanField(r.reason?.message || 'Failed', 120),
          }
        }),
      },
    }
  }

  async function executeRun(run, session, cfg) {
    const signal = run.abortController.signal
    // Set when the CLI lane hands this turn to the keyless MUGEN Free pool
    // (parked dead id, free limit, dead model): drives the fallback route event.
    let cliFallback = null
    if (cfg.provider === OPENCODE_CLI_PROVIDER) {
      // If the current egress block is spent today, rotate the device identity
      // before spawning so the run presents a fresh identity.
      await ensureFreshIdentity()

      if (cfg.conversational) {
        // Never spawn the CLI (or scan the workspace) for casual conversation:
        // answer on the fast keyless lane with a no-tools prompt instead.
        const target = mugenInstantTarget(cfg) || mugenFallbackTarget(cfg)
        cfg = {
          ...cfg,
          provider: target.provider,
          baseUrl: freeBaseUrl(),
          apiKey: '',
          model: target.model,
          mugenModel: target.mugenModel || cfg.mugenModel,
          thinkingLevel: 'off',
        }
        run.cfg = cfg
      } else if (isDeadRoute(OPENCODE_CLI_PROVIDER, cfg.model)) {
        // The selected id is parked as gone: don't spawn the binary just to
        // fail again. The turn continues on the healthy pool with full
        // context, and the route event names the reason.
        const target = mugenFallbackTarget(cfg)
        cliFallback = {
          from: { provider: OPENCODE_CLI_PROVIDER, model: cfg.model },
          reason: 'The selected model is unavailable upstream',
          label: target.label,
        }
        cfg = {
          ...cfg,
          provider: target.provider,
          baseUrl: freeBaseUrl(),
          apiKey: '',
          model: target.model,
          mugenModel: target.mugenModel || cfg.mugenModel,
        }
        run.cfg = cfg
      } else if (cfg.instantReply) {
        const target = mugenInstantTarget(cfg)
        if (target) {
          cfg = {
            ...cfg,
            provider: target.provider,
            baseUrl: freeBaseUrl(),
            apiKey: '',
            model: target.model,
            mugenModel: target.mugenModel || cfg.mugenModel,
          }
          run.cfg = cfg
        } else {
          const oc = await executeOpenCodeRun(run, session, cfg, signal)
          if (!oc?.fallback) return
        }
      } else {
        // Free-limit recovery: the CLI bridge rotates the exit IP and resumes
        // the same session internally (indefinitely) while rotation is on.
        // If a free-limit/dead-model result still comes back, hand the turn to
        // the keyless MUGEN Free pool when auto-fallback is on, retry with
        // backoff when rotation is on but could not run, or stop with a clear
        // message when both are off.
        const rotationOn = exitRotationEnabled(cfg)
        let cliRetry = 0
        const maxCliRetries = 3
        while (true) {
          const oc = await executeOpenCodeRun(run, session, cfg, signal)
          if (!oc?.fallback) return
          if (signal.aborted) return
          const from = { provider: OPENCODE_CLI_PROVIDER, model: cfg.model }

          if (oc.deadModel || oc.freeLimit) {
            if (cfg.autoFallback !== false) {
              const target = mugenFallbackTarget(cfg)
              cfg = {
                ...cfg,
                provider: target.provider,
                baseUrl: freeBaseUrl(),
                apiKey: '',
                model: target.model,
                mugenModel: target.mugenModel || cfg.mugenModel,
              }
              run.cfg = cfg
              cliFallback = {
                from,
                label: target.label,
                reason: oc.reason || (oc.deadModel
                  ? 'The selected model is unavailable upstream'
                  : 'OpenCode free usage limit reached'),
              }
              break
            }
            if (oc.deadModel) {
              const msg = `The selected OpenCode model "${from.model}" is unavailable upstream. Pick another free model in the model picker or Settings > Model.`
              run.emit('error', { message: msg })
              finishRun(run, 'error', { error: msg })
              return
            }
            if (rotationOn) {
              // Auto-fallback is off and rotation could not rotate inside the
              // turn (e.g. gate unavailable): keep retrying with backoff.
              cliRetry++
              const waitMs = Math.min(10000, 1500 * Math.min(cliRetry, 8))
              run.emit('notice', { message: `OpenCode free limit hit — rotating exit IP and retrying in ${Math.max(1, Math.round(waitMs / 1000))}s (attempt ${cliRetry})…` })
              await sleepAbortable(waitMs, signal)
              if (signal.aborted) return
              continue
            }
            const msg = `${oc.reason || 'OpenCode CLI free usage limit reached.'} Enable automatic exit-IP rotation in Settings → Model to keep going automatically, switch models, or connect a provider.`
            run.emit('error', { message: msg })
            finishRun(run, 'error', { error: msg })
            return
          }

          // Other transient CLI failure: a few quick retries, then stop.
          cliRetry++
          if (cliRetry >= maxCliRetries) {
            const msg = 'OpenCode CLI is rate-limited or unavailable (provider limit). Wait for the limit to reset, switch to another model/provider, or use your own API key in Settings > Model.'
            run.emit('error', { message: msg })
            finishRun(run, 'error', { error: msg })
            return
          }
          run.emit('notice', { message: `OpenCode CLI busy (attempt ${cliRetry}/${maxCliRetries}). Retrying shortly...` })
          await sleepAbortable(2000 * cliRetry, signal)
          if (signal.aborted) return
        }
      }
    }
    if (cliFallback) {
      run.emit('route', {
        provider: cfg.provider,
        model: cfg.model,
        label: cliFallback.label || mugenLaneLabel(cfg.provider, cfg.model),
        mugenModel: cfg.mugenModel || '',
        fallback: true,
        attempt: 0,
        from: cliFallback.from,
        reason: cliFallback.reason,
        step: 0,
      })
      cliFallback = null
    }
    const baseSystemRaw = cfg.conversational ? buildConversationalPrompt(cfg) : buildSystemPrompt(cfg, session)
    // Resuming an interrupted run keeps the partial assistant message in the
    // transcript; tell the model to pick up from there instead of restarting.
    const baseSystem = run.resume
      ? `${baseSystemRaw}\n\nThe previous run was interrupted before it finished. A partial assistant response and any completed tool steps are already in the transcript. Continue the task from exactly where it stopped: do not repeat completed work, verify what is already done, and finish the request.`
      : baseSystemRaw
    let steps = 0
    let stepWindow = 0
    let endlessNoticeSent = false
    let finalStatus = 'done'
    let stopReason = null
    let anyTools = false
    // Text of an answer that was cut off and is being continued.
    let carry = null
    let continuations = 0
    let tooLongRetries = 0
    if (!cfg.conversational && !cfg.instantReply) await learnModel(cfg)
    const maxSteps = Number(cfg.maxSteps) || 80
    const endlessSteps = cfg.endlessSteps !== false
    // Live assistant draft for the chat lane: streamed text/reasoning is saved
    // incrementally so a stop or restart keeps the partial answer.
    let streamDraft = null
    let streamDraftSavedAt = 0
    const streamDraftHasBody = () => Boolean(streamDraft && (String(streamDraft.content || '').trim() || String(streamDraft.reasoning || '').trim()))
    const ensureStreamDraft = () => {
      if (streamDraft) return streamDraft
      streamDraft = { role: 'assistant', content: '', streaming: true, model: cfg.model, provider: cfg.provider }
      session.messages.push(streamDraft)
      return streamDraft
    }
    const saveStreamDraft = (force = false) => {
      if (!streamDraft) return
      const now = Date.now()
      if (!force && now - streamDraftSavedAt < 500) return
      streamDraftSavedAt = now
      try { saveSession(session) } catch {}
    }
    const disposeStreamDraft = (markInterrupted = false, extra = null) => {
      if (!streamDraft) return
      const d = streamDraft
      streamDraft = null
      delete d.streaming
      if (!markInterrupted || !streamDraftHasBodyFrom(d)) {
        const idx = session.messages.indexOf(d)
        if (idx >= 0) session.messages.splice(idx, 1)
        return
      }
      d.interrupted = true
      if (extra && typeof extra === 'object') Object.assign(d, extra)
    }
    const streamDraftHasBodyFrom = (d) => Boolean(d && (String(d.content || '').trim() || String(d.reasoning || '').trim()))

    try {
      while (true) {
        if (signal.aborted) { finalStatus = 'aborted'; stopReason = 'aborted'; break }
        if (steps - stepWindow >= maxSteps) {
          if (!endlessSteps) {
            stopReason = 'max_steps'
            run.emit('notice', { message: `Paused after ${maxSteps} steps in one turn. Send "continue" to keep going, or raise the step limit in Settings.` })
            break
          }
          // Slide the window instead of stopping: `steps` keeps climbing so
          // event numbering stays unique across the whole turn, but no single
          // window of maxSteps can ever end it. The turn then ends only on
          // Stop, an unrecoverable error, or the model finishing.
          stepWindow = steps
          if (!endlessNoticeSent) {
            endlessNoticeSent = true
            run.emit('notice', { message: `Passed ${maxSteps} steps in this turn — continuing automatically. It only ends when you press Stop.` })
          }
        }
        steps++

        // Context compaction when approaching the model's window.
        try {
          if (!cfg.conversational) {
          const compact = await maybeCompact({
            session, config: { ...cfg, contextWindow: contextWindowFor(cfg) }, systemPrompt: baseSystem, streamChat, signal,
            emit: (ev) => run.emit(ev.type, ev),
          })
          if (compact.compacted) {
            run.emit('context', { tokens: compact.after, window: compact.window, messages: session.messages.length, step: steps, compacted: true })
            saveSession(session)
          }
          }
        } catch (err) {
          if (signal.aborted) { finalStatus = 'aborted'; stopReason = 'aborted'; break }
          // Compaction is best-effort; keep going with the full context.
        }

        const modelMessages = [{ role: 'system', content: baseSystem }, ...withScreenshots(toModelMessages(session), session.meta)]
        if (carry) {
          // The unfinished answer is the last message; ask for the rest of it.
          if (!modelMessages.at(-1).content) modelMessages.pop()
          modelMessages.push({ role: 'user', content: carry.content ? CONTINUE_CUT_OFF : ANSWER_AFTER_THINKING })
        }
        run.emit('context', { tokens: estimateTokens(baseSystem, session.messages), window: contextWindowFor(cfg), messages: session.messages.length, step: steps })
        run.emit('status', { state: 'thinking', step: steps })

        const mcpTools = (cfg.instantReply || cfg.conversational) ? new Map() : buildMcpToolsMap(cfg.workspace)
        const latestUser = [...session.messages].reverse().find((m) => m.role === 'user')?.content || ''
        const userStr = String(latestUser)
        const needsTools = !cfg.conversational
        let baseTools = tools
        // Instant mode trims the tool list by keyword. When the request does not
        // match the English keywords (Hindi, "continue"), keep every tool.
        if (cfg.instantReply && needsTools && hasWorkspaceIntent(userStr)) {
          const keep = new Set(['read_file', 'write_file', 'edit_file', 'list_dir', 'run_command'])
          if (/\b(browse|screenshot|open|url|http|web|search)\b/i.test(userStr)) {
            keep.add('browse'); keep.add('fetch_url'); keep.add('web_search')
          }
          if (/\b(git|commit|diff|branch)\b/i.test(userStr)) keep.add('git')
          if (/\b(desktop|click|type|launch|pc|screen)\b/i.test(userStr)) keep.add('computer')
          baseTools = new Map([...tools].filter(([k]) => keep.has(k)))
        }
        const turnTools = !needsTools ? new Map() : mcpTools.size > 0 ? new Map([...baseTools, ...mcpTools]) : baseTools
        const turnSchemas = !needsTools ? [] : (turnTools === tools ? toolSchemas : toOpenAITools(turnTools))

        let lastPrepEmit = 0
        let lastPrepName = ''
        let res
        try {
          res = await streamChat({
            config: cfg,
            messages: modelMessages,
            tools: turnSchemas,
            signal,
            onDelta: (d) => {
              if (d.type === 'text') {
                const draft = ensureStreamDraft()
                draft.content = String(draft.content || '') + (d.text || '')
                saveStreamDraft()
                run.emit('assistant_delta', { delta: d.text, step: steps })
              } else if (d.type === 'thinking') {
                const draft = ensureStreamDraft()
                draft.reasoning = String(draft.reasoning || '') + (d.text || '')
                saveStreamDraft()
                run.emit('thinking_delta', { delta: d.text, step: steps })
              } else if (d.type === 'tool_call') {
                const now = Date.now()
                if (d.name !== lastPrepName || now - lastPrepEmit >= 350) {
                  lastPrepName = d.name
                  lastPrepEmit = now
                  run.emit('tool_preparing', { name: d.name, bytes: d.bytes || 0, step: steps })
                }
              }
            },
            onRateLimitWait: (w) => {
              // Every free route is busy: the provider loop is parked in a
              // backoff wait and will cycle the pool again by itself. Surface
              // that as a waiting state, never as a dead run.
              run.emit('rate_limit_wait', { ...w, step: steps })
            },
            onRoute: (r) => {
              run.emit('route', { ...r, step: steps })
            },
          })
        } catch (err) {
          if (signal.aborted) {
            disposeStreamDraft(true, { aborted: true })
            repairSession(session)
            try { saveSession(session) } catch {}
            finalStatus = 'aborted'
            stopReason = 'aborted'
            break
          }
          if (isTooLongError(err) && cfg.autoCompact === true && tooLongRetries < 2) {
            // The next round shortens the chat to the limit we just learned.
            tooLongRetries++
            noteTooLong(cfg, err, estimateTokens(baseSystem, session.messages))
            continue
          }
          throw err
        }
        if (signal.aborted) {
          disposeStreamDraft(true, { aborted: true })
          repairSession(session)
          try { saveSession(session) } catch {}
          finalStatus = 'aborted'
          stopReason = 'aborted'
          break
        }
        if (res.route) run.route = res.route

        const newText = typeof res.content === 'string' ? res.content : ''
        const newReasoning = typeof res.reasoning === 'string' ? res.reasoning : ''
        const content = (carry?.content || '') + newText
        const reasoning = (carry?.reasoning || '') + newReasoning
        // Conversational turns never execute tools, even if the model tries.
        const rawCalls = cfg.conversational ? [] : (Array.isArray(res.toolCalls) ? res.toolCalls : [])

        if (res.cutOff && !rawCalls.length && (newText.trim() || newReasoning.trim())) {
          if (continuations < MAX_CONTINUATIONS) {
            continuations++
            carry = { content, reasoning }
            Object.assign(ensureStreamDraft(), { content, reasoning })
            saveStreamDraft(true)
            continue
          }
          stopReason = 'length'
          run.emit('notice', { message: 'This answer is still cut off after several automatic continuations. Send "continue" to get the rest.' })
        }
        carry = null

        if (rawCalls.length) {
          anyTools = true
          const toolCalls = rawCalls.map((tc) => {
            let name = String(tc.function?.name || '').trim()
            if (!name) name = 'unknown'
            let args = tc.function?.arguments
            if (typeof args !== 'string') {
              try { args = JSON.stringify(args ?? {}) } catch { args = '{}' }
            }
            return { id: tc.id || newId('call'), type: 'function', function: { name, arguments: args || '{}' } }
          })
          const assistantMsg = streamDraft || { role: 'assistant', content, tool_calls: toolCalls }
          delete assistantMsg.streaming
          delete assistantMsg.interrupted
          assistantMsg.content = content
          assistantMsg.tool_calls = toolCalls
          if (reasoning) assistantMsg.reasoning = reasoning
          else delete assistantMsg.reasoning
          if (!streamDraft) session.messages.push(assistantMsg)
          streamDraft = null
          saveSession(session)
          run.emit('assistant_message', {
            content,
            reasoning,
            tool_calls: toolCalls,
            has_tool_calls: true,
            step: steps,
          })

          for (const tc of toolCalls) {
            const name = tc.function.name
            const rawArgs = tc.function.arguments
            let args = {}
            let parseError = null
            try {
              args = rawArgs.trim() ? JSON.parse(rawArgs) : {}
              if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be a JSON object')
            } catch (err) {
              parseError = err
              args = {}
            }
            const tool = turnTools.get(name)
            // Only the last call of a cut-off reply can be incomplete.
            const callCutOff = Boolean(res.cutOff) && tc === toolCalls.at(-1) && (parseError || !Object.keys(args).length)
            run.emit('tool_start', { id: tc.id, name, args: parseError ? { _raw: truncate(rawArgs, 600) } : compactArgs(args), step: steps })
            let started = Date.now()
            let output = ''
            let ok = true
            let meta = {}

            if (signal.aborted) {
              output = 'Aborted before the tool ran.'
              ok = false
            } else if (callCutOff) {
              output = `Error: your reply was cut off before the arguments for ${name} were complete, so it did not run. Do the work in smaller steps, for example write a large file in several smaller parts.`
              ok = false
            } else if (parseError) {
              output = `Error: could not parse the arguments for ${name}: ${parseError.message}. Raw arguments: ${truncate(rawArgs, 500)}. Call the tool again with valid JSON.`
              ok = false
            } else if (!tool) {
              output = `Error: unknown tool "${name}". Available tools: ${[...tools.keys()].join(', ')}.`
              ok = false
            } else {
              const decision = await gateTool(run, tool, args)
              if (signal.aborted) {
                output = 'Aborted by the user.'
                ok = false
              } else if (!decision.allowed) {
                output = `Error: ${decision.reason}`
                ok = false
                meta = { denied: true }
              } else {
                run.status = 'running'
                started = Date.now()
                run.emit('status', { state: 'tool', step: steps, tool: name })
                const ctx = {
                  workspace: cfg.workspace,
                  config: cfg,
                  session,
                  run,
                  signal,
                  toolCallId: tc.id,
                  emitEvent: (ev) => { if (ev && ev.type) run.emit(ev.type, ev) },
                  delegate: (request) => delegateTask(run, cfg, request, signal),
                  spawnAgents: (request, toolCtx) => runSubAgents(run, session, cfg, request, toolCtx),
                  backup: (abs) => {
                    if (!run.backups.has(abs)) {
                      try {
                        run.backups.set(abs, fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null)
                      } catch {
                        run.backups.set(abs, null)
                      }
                    }
                  },
                  noteMove: (from, to) => {
                    run.moves.push({
                      from,
                      to,
                      fromRel: path.relative(cfg.workspace, from).split(path.sep).join('/'),
                    })
                  },
                }
                if (name === 'project_index' && (!args.mode || args.mode === 'summary') && run.projectIndexCache) {
                  output = run.projectIndexCache
                  meta = { cached: true, ok: true }
                  ok = true
                } else {
                  try {
                    const r = await tool.execute(args, ctx)
                    output = typeof r === 'string' ? r : String(r?.output ?? '')
                    meta = (r && typeof r === 'object' && r.meta) || {}
                    ok = meta.ok !== false && !r?.isError
                    if (meta.ok === undefined) ok = true
                    if (name === 'project_index' && (!args.mode || args.mode === 'summary') && ok && output) {
                      run.projectIndexCache = output
                    }
                  } catch (err) {
                    ok = false
                    output = `Error: ${err?.message || String(err)}`
                  }
                }
              }
            }

            const durationMs = Date.now() - started
            if (meta.ok === false) ok = false
            // `changes` carries full before/after text for the reviewable diff
            // tray; keep it out of the event/meta payloads (which are replayed
            // over SSE and persisted in session.meta).
            const { changes: rawChanges, ...displayMeta } = meta && typeof meta === 'object' ? meta : {}
            const metaOut = {
              ...displayMeta,
              name,
              args: compactArgs(args),
              ok,
              preview: truncate(output, 6000),
              durationMs,
              at: started,
            }
            if (ok && Array.isArray(rawChanges)) {
              const autoAccept = Boolean(cfg.autoAcceptEdits || cfg.filePermissions === 'auto_accept')
              if (autoAccept) {
                if (!Array.isArray(session.reviewedEdits)) session.reviewedEdits = []
                for (const ch of rawChanges) {
                  if (!ch || typeof ch.path !== 'string' || !ch.path) continue
                  const beforeOk = ch.before === null || typeof ch.before === 'string'
                  const afterOk = ch.after === null || typeof ch.after === 'string'
                  if (!beforeOk || !afterOk || ch.before === ch.after) continue
                  session.reviewedEdits.push({
                    id: newId('d'),
                    path: ch.path,
                    kind: ch.kind || (ch.before === null ? 'create' : ch.after === null ? 'delete' : 'update'),
                    status: 'accepted',
                    at: Date.now(),
                  })
                }
                if (session.reviewedEdits.length > 80) session.reviewedEdits = session.reviewedEdits.slice(-80)
              } else {
                if (!Array.isArray(session.pendingEdits)) session.pendingEdits = []
                for (const ch of rawChanges) {
                  if (!ch || typeof ch.path !== 'string' || !ch.path) continue
                  const beforeOk = ch.before === null || typeof ch.before === 'string'
                  const afterOk = ch.after === null || typeof ch.after === 'string'
                  if (!beforeOk || !afterOk || ch.before === ch.after) continue
                  // Collapse repeated edits to the same file within one turn only when
                  // content is identical; otherwise keep every step for ordered reject.
                  session.pendingEdits.push({
                    id: newId('d'),
                    path: ch.path,
                    before: ch.before,
                    after: ch.after,
                    kind: ch.kind || (ch.before === null ? 'create' : ch.after === null ? 'delete' : 'update'),
                    tool: name,
                    toolCallId: tc.id,
                    at: Date.now(),
                  })
                }
                if (session.pendingEdits.length > 80) session.pendingEdits = session.pendingEdits.slice(-80)
              }
            }

            run.emit('tool_end', {
              id: tc.id,
              name,
              ok,
              preview: metaOut.preview,
              durationMs,
              meta: metaOut,
              step: steps,
            })
            session.messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name,
              content: truncate(output || '(no output)', KUBE),
            })
            session.meta[tc.id] = metaOut
            session.stats.toolCalls = (session.stats.toolCalls || 0) + 1
            saveSession(session)

            if (signal.aborted) break
          }
          if (signal.aborted) {
            repairSession(session)
            saveSession(session)
            finalStatus = 'aborted'
            stopReason = 'aborted'
            break
          }
          continue
        }

        // Final assistant answer.
        if (!content.trim() && !reasoning.trim()) {
          disposeStreamDraft(false)
          throw new Error('The model returned an empty response. Try again, or switch to another model in Settings → Model.')
        }
        const assistantMsg = streamDraft || { role: 'assistant', content }
        delete assistantMsg.streaming
        delete assistantMsg.interrupted
        assistantMsg.content = content
        if (reasoning) assistantMsg.reasoning = reasoning
        else delete assistantMsg.reasoning
        // Record which model actually answered (may be a fallback route).
        assistantMsg.model = res.route?.model || cfg.model
        assistantMsg.provider = res.route?.provider || cfg.provider
        if (!streamDraft) session.messages.push(assistantMsg)
        streamDraft = null
        saveSession(session)
        run.emit('assistant_message', {
          content,
          reasoning,
          tool_calls: [],
          has_tool_calls: false,
          final: true,
          step: steps,
        })
        break
      }

      if (anyTools || run.backups.size || run.moves.length) {
        session.backups = [...run.backups.entries()].map(([abs, before]) => ({
          path: abs,
          rel: path.relative(cfg.workspace, abs).split(path.sep).join('/'),
          before,
        }))
        session.moves = run.moves
      }
      saveSession(session)
      finishRun(run, finalStatus, { steps, stopReason, route: run.route })
    } catch (err) {
      const message = err?.message || String(err)
      if (signal.aborted) {
        disposeStreamDraft(true, { aborted: true })
        repairSession(session)
        saveSession(session)
        finishRun(run, 'aborted', { steps, stopReason: 'aborted' })
        return
      }
      disposeStreamDraft(true, { error: true })
      repairSession(session)
      try { saveSession(session) } catch {}
      run.emit('error', { message })
      finishRun(run, 'error', { steps, error: message })
    }
  }

  function getRun(runId) {
    return runs.get(runId) || null
  }

  function getActiveRunForSession(sessionId) {
    const id = activeBySession.get(sessionId)
    const run = id ? runs.get(id) : null
    return run && !run.finishedAt ? publicRunSummary(run) : null
  }

  /**
   * Resolve once the run finishes (or when the caller's deadline passes).
   * Automation runs use this to record an outcome instead of polling. A
   * timeout resolves with status "timeout" and leaves the run alive so the
   * caller can decide whether to abort it.
   */
  function waitForRun(runId, { timeoutMs = 0 } = {}) {
    const run = runs.get(runId)
    if (!run) return Promise.resolve({ runId, status: 'error', error: 'Run not found or expired.' })
    const snapshot = () => {
      const end = [...run.events].reverse().find((ev) => ev.type === 'run_end')
      return {
        runId,
        status: run.status,
        error: end?.error || '',
        steps: end?.steps || 0,
        finishedAt: run.finishedAt,
      }
    }
    if (run.finishedAt) return Promise.resolve(snapshot())
    return new Promise((resolve) => {
      let settled = false
      let timer = null
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        run.listeners.delete(listener)
        resolve(value)
      }
      const listener = (ev) => {
        if (ev.type === 'run_end') finish({ runId, status: run.status, error: ev.error || '', steps: ev.steps || 0, finishedAt: run.finishedAt })
      }
      run.listeners.add(listener)
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish({ runId, status: 'timeout', error: `Run did not finish within ${Math.round(timeoutMs / 60_000)} minutes.`, steps: run.seq }), timeoutMs)
        timer.unref?.()
      }
    })
  }

  function abortRun(runId) {
    const run = runs.get(runId)
    if (!run || run.finishedAt) return false
    if (run.approval) run.approval.settle(false)
    run.abortController.abort()
    return true
  }

  function approve(runId, approvalId, approved, { always = false } = {}) {
    const run = runs.get(runId)
    if (!run || !run.approval || run.approval.id !== approvalId) return false
    if (approved && always) {
      run.cfg.approvalMode = 'auto'
      run.alwaysAllow = true
      try { setApprovalMode?.('auto') } catch {}
      run.emit('mode_changed', { approvalMode: 'auto' })
    }
    run.emit('approval_resolved', { id: approvalId, approved: Boolean(approved) })
    run.approval.settle(Boolean(approved))
    return true
  }

  function subscribe(runId, afterSeq, req, res) {
    const run = runs.get(runId)
    if (!run) {
      res.status(404).json({ error: 'Run not found or expired.' })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.write(': connected\n\n')
    const send = (ev) => {
      try { res.write(`id: ${ev.seq}\nevent: message\ndata: ${JSON.stringify(ev)}\n\n`) } catch {}
    }
    let lastSeq = Number(afterSeq) || 0
    // On automatic EventSource reconnects the browser sends Last-Event-ID; prefer it.
    const headerSeq = Number(req.headers['last-event-id'])
    if (Number.isFinite(headerSeq) && headerSeq > lastSeq) lastSeq = headerSeq
    for (const ev of run.events) {
      if (ev.seq > lastSeq) send(ev)
    }
    lastSeq = run.seq
    if (run.finishedAt) {
      res.end()
      return
    }
    let closed = false
    const heartbeat = setInterval(() => { if (!closed) { try { res.write(': ping\n\n') } catch {} } }, 15000)
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      run.listeners.delete(listener)
    }
    const listener = (ev) => {
      if (ev.seq <= lastSeq) return
      send(ev)
      if (ev.type === 'run_end') {
        cleanup()
        try { res.end() } catch {}
      }
    }
    run.listeners.add(listener)
    req.on('close', cleanup)
  }

  function broadcast(type, payload = {}) {
    for (const run of runs.values()) {
      if (!run.finishedAt) run.emit(type, payload)
    }
  }

  /**
   * Truncate a thread to `beforeIndex` messages (used by Edit and Regenerate).
   * Refuses while a run is active on the thread.
   */
  function rewindSession(sessionId, beforeIndex) {
    const session = getSession(sessionId)
    if (!session) throw httpError(404, 'Thread not found.')
    if (activeBySession.has(sessionId)) throw httpError(409, 'Stop the current run before editing earlier messages.')
    const idx = Number(beforeIndex)
    if (!Number.isInteger(idx) || idx < 0 || idx > session.messages.length) throw httpError(400, 'Invalid message index for rewind.')
    session.messages = session.messages.slice(0, idx)
    repairSession(session)
    session.backups = []
    session.moves = []
    // Drop pending reviews whose producing tool message was rewound away.
    const keptIds = new Set()
    for (const m of session.messages) if (m.role === 'assistant' && Array.isArray(m.tool_calls)) for (const tc of m.tool_calls) keptIds.add(tc.id)
    session.pendingEdits = (session.pendingEdits || []).filter((e) => keptIds.has(e.toolCallId))
    saveSession(session)
    return session
  }

  /** Rewind to just before a user message and start a fresh run with that text. */
  function regenerateRun(sessionId, { beforeIndex } = {}) {
    const session = getSession(sessionId)
    if (!session) throw httpError(404, 'Thread not found.')
    if (activeBySession.has(sessionId)) throw httpError(409, 'A run is already active on this thread.')
    let idx = beforeIndex === undefined || beforeIndex === null ? -1 : Number(beforeIndex)
    if (!Number.isInteger(idx) || idx < 0 || idx >= session.messages.length) {
      // Default: the last user message in the thread.
      for (let i = session.messages.length - 1; i >= 0; i--) {
        if (session.messages[i].role === 'user') { idx = i; break }
      }
    }
    if (idx < 0 || session.messages[idx]?.role !== 'user') throw httpError(400, 'No user message to regenerate from.')
    const text = String(session.messages[idx].content || '')
    rewindSession(sessionId, idx)
    return startRun(sessionId, text)
  }

  /**
   * Continue the last run from its persisted partial assistant message after a
   * stop or server restart, without discarding completed steps or adding a
   * synthetic user bubble.
   */
  function resumeInterrupted(sessionId) {
    const session = getSession(sessionId)
    if (!session) throw httpError(404, 'Thread not found.')
    if (activeBySession.has(sessionId)) throw httpError(409, 'A run is already active on this thread.')
    let interrupted = false
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i]
      if (m.role === 'user') break
      if (m.role === 'assistant' && m.interrupted) { interrupted = true; break }
    }
    if (!interrupted) throw httpError(400, 'No interrupted turn to resume.')
    return startRun(sessionId, '', { resume: true })
  }

  /**
   * Review agent edits from the diff tray. Accept keeps files as written;
   * reject restores the pre-edit content for each rejected edit in reverse
   * order, only when the file still matches that edit's result.
   */
  function reviewEdits(sessionId, { action, ids } = {}) {
    const session = getSession(sessionId)
    if (!session) throw httpError(404, 'Thread not found.')
    if (activeBySession.has(sessionId)) throw httpError(409, 'Wait for the current run to finish before reviewing edits.')
    const pending = Array.isArray(session.pendingEdits) ? session.pendingEdits : []
    const idSet = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null
    const targets = pending.filter((e) => !idSet || idSet.has(e.id))
    const decidedAt = Date.now()
    if (action === 'reject') {
      for (const edit of [...targets].reverse()) {
        try {
          const abs = resolveInWorkspace(session.workspace, edit.path)
          const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null
          if (edit.after === null) {
            // Edit deleted the file: put the old content back if still deleted.
            if (current === null && typeof edit.before === 'string') {
              fs.mkdirSync(path.dirname(abs), { recursive: true })
              fs.writeFileSync(abs, edit.before, 'utf8')
            }
          } else if (edit.before === null) {
            // Edit created the file: remove it only if untouched since.
            if (current === edit.after) fs.unlinkSync(abs)
          } else if (current === edit.after) {
            fs.mkdirSync(path.dirname(abs), { recursive: true })
            fs.writeFileSync(abs, edit.before, 'utf8')
          }
          edit.status = current === edit.after || (edit.after === null && current === null) ? 'rejected' : 'skipped'
        } catch {
          edit.status = 'skipped'
        }
      }
    } else if (action === 'accept') {
      for (const edit of targets) edit.status = 'accepted'
    } else {
      throw httpError(400, 'action must be "accept" or "reject".')
    }
    const reviewedIds = new Set(targets.map((e) => e.id))
    session.pendingEdits = pending.filter((e) => !reviewedIds.has(e.id))
    session.reviewedEdits = [
      ...(session.reviewedEdits || []),
      ...targets.map((e) => ({ id: e.id, path: e.path, kind: e.kind, tool: e.tool, status: e.status, at: decidedAt })),
    ].slice(-60)
    saveSession(session)
    return {
      session,
      reviewed: targets.map((e) => ({ id: e.id, path: e.path, status: e.status })),
    }
  }

  function undoLastTurn(sessionId) {
    const session = getSession(sessionId)
    if (!session) throw httpError(404, 'Thread not found.')
    const backups = Array.isArray(session.backups) ? session.backups : []
    const moves = Array.isArray(session.moves) ? session.moves : []
    const restored = []
    for (const mv of [...moves].reverse()) {
      try {
        if (fs.existsSync(mv.to) && !fs.existsSync(mv.from)) {
          fs.mkdirSync(path.dirname(mv.from), { recursive: true })
          fs.renameSync(mv.to, mv.from)
          restored.push(mv.fromRel || path.relative(path.dirname(mv.from), mv.from).split(path.sep).join('/'))
        }
      } catch { /* folder move could not be reversed */ }
    }
    for (const b of backups) {
      try {
        // A moved file's backup path no longer exists (the move was reversed
        // above); leave it where it was moved back to.
        if (moves.some((mv) => mv.from === b.path) && fs.existsSync(b.path)) continue
        if (b.before === null) {
          if (fs.existsSync(b.path)) fs.unlinkSync(b.path)
        } else {
          fs.mkdirSync(path.dirname(b.path), { recursive: true })
          fs.writeFileSync(b.path, b.before, 'utf8')
        }
        restored.push(b.rel || b.path)
      } catch {
        // Skip files that can no longer be restored.
      }
    }
    session.backups = []
    session.moves = []
    saveSession(session)
    return restored
  }

  return {
    preflight,
    startRun,
    getRun,
    getActiveRunForSession,
    abortRun,
    waitForRun,
    approve,
    subscribe,
    broadcast,
    undoLastTurn,
    rewindSession,
    regenerateRun,
    resumeInterrupted,
    reviewEdits,
  }
}

function deriveTitleSafe(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return 'New thread'
  return clean.length > 52 ? `${clean.slice(0, 52).trim()}…` : clean
}

import fs from 'node:fs'
import path from 'node:path'
import { fsTools, resolveInWorkspace, relPath } from './fs.js'
import { projectTools } from './project.js'
import { shellTools } from './shell.js'
import { webTools } from './web.js'
import { computerTools } from './computer.js'
import { generateImage } from '../image-gen.js'
import { truncate } from '../util.js'
import { listIntegrations, connectedIntegrationSummary, runIntegrationAction, integrationActionRisk } from '../integrations.js'
import {
  listAutomations, getAutomation, createAutomation, updateAutomation, deleteAutomation,
  runAutomation, runAutomationAndWait,
} from '../automations.js'

const BROWSER_ACTIONS = ['open', 'click', 'type', 'press', 'scroll', 'extract', 'links', 'screenshot', 'wait', 'back', 'forward', 'reload', 'eval', 'state', 'close']

/**
 * Build the full toolset. The browser tool is created per runtime so it can
 * call into the shared BrowserManager.
 */
export function createTools(browserManager) {
  const browserTool = {
    name: 'browse',
    risk: 'read',
    description:
      'Drive the built-in real browser (Chromium/Edge). The current page and a screenshot are streamed live to the Browser panel in the UI, so the user can watch. Actions: open {url}; click {selector|text}; type {selector?, text, submit?}; press {key}; scroll {direction, amount?}; extract {selector?} → visible text; links → all links; screenshot {full_page?}; wait {ms|selector}; back; forward; reload; eval {expression} → run JS in the page and return the JSON result (great for scraping structured data). Start with open before other actions.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: BROWSER_ACTIONS, description: 'Browser action to perform.' },
        url: { type: 'string', description: 'URL for open.' },
        selector: { type: 'string', description: 'CSS selector for click/type/extract/wait.' },
        text: { type: 'string', description: 'Text to click (click) or type (type).' },
        key: { type: 'string', description: 'Key for press, e.g. "Enter", "Tab", "Escape".' },
        submit: { type: 'boolean', description: 'Press Enter after typing (type).' },
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'Scroll direction.' },
        amount: { type: 'integer', description: 'Pixels to scroll (default 650).' },
        full_page: { type: 'boolean', description: 'Capture the full page (screenshot).' },
        ms: { type: 'integer', description: 'Milliseconds to wait (wait).' },
        expression: { type: 'string', description: 'JavaScript expression for eval.' },
      },
      required: ['action'],
    },
    async execute(args) {
      const res = await browserManager.act(args.action, args)
      return {
        output: res.output,
        meta: { browser: true, screenshot: res.state?.screenshot || null, url: res.state?.url || '', title: res.state?.title || '' },
      }
    },
  }

  const thinkTool = {
    name: 'think',
    risk: 'read',
    description:
      'Record a short private plan or reasoning note before acting. Shown to the user as a thought card. Does not change anything. Use it to plan multi-step work or check assumptions.',
    parameters: {
      type: 'object',
      properties: { thought: { type: 'string', description: 'Your reasoning or plan.' } },
      required: ['thought'],
    },
    async execute(args) {
      const thought = String(args.thought ?? '').trim()
      return {
        output: 'Thought recorded. Continue with the next action.',
        meta: { thought },
      }
    },
  }

  const todoTool = {
    name: 'todo_write',
    risk: 'read',
    description:
      'Create or update the visible task list for multi-step work. Send the complete list every time. Keep at most one item in_progress; mark items completed as soon as they are done and verified.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: 'The full, ordered task list: only the steps this request really needs (no fixed count, no generic filler), each naming the specific feature, file or behaviour.',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'Task description.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Task status.' },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    async execute(args, ctx) {
      const raw = Array.isArray(args.todos) ? args.todos : []
      let inProgress = false
      const todos = raw.slice(0, 40).map((t) => {
        let status = ['pending', 'in_progress', 'completed'].includes(t?.status) ? t.status : 'pending'
        if (status === 'in_progress') {
          if (inProgress) status = 'pending'
          else inProgress = true
        }
        return { content: String(t?.content ?? '').slice(0, 300) || 'Task', status }
      })
      ctx.session.todos = todos
      ctx.emitEvent?.({ type: 'todos', todos })
      const done = todos.filter((t) => t.status === 'completed').length
      return { output: `Task list updated (${done}/${todos.length} completed).`, meta: { todos } }
    },
  }

  const generateImageTool = {
    name: 'generate_image',
    risk: 'write',
    description:
      'Create a real raster image with an AI image model and save it into the workspace on disk (JPEG/PNG/WebP, 1024×1024). Use this for EVERY image request — photos, portraits, illustrations, anime, logos, posters, wallpapers, icons, concept art. Pass a vivid prompt: subject, setting, lighting, camera/lens, art style, mood, colors. Optional path (workspace-relative, e.g. "public/hero.jpg") names the output file; folders are created. NEVER hand-write SVG, HTML canvas or ASCII art as a substitute, and never claim an image was created unless this tool succeeded. Use the exact path this tool returns in code and links (the extension always matches the real image bytes). Daily limit: 5 images per user.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed description of the image to create (subject, setting, lighting, style, mood).' },
        path: { type: 'string', description: 'Optional workspace-relative file path to save to, e.g. "public/beautiful-girl.jpg". Directories are created.' },
        overwrite: { type: 'boolean', description: 'Overwrite the file if it already exists (defaults to true when path is given).' },
      },
      required: ['prompt'],
    },
    async execute(args, ctx = {}) {
      const prompt = String(args?.prompt ?? '').trim()
      if (!prompt) throw new Error('Describe the image to generate in prompt.')
      const workspace = ctx.workspace || ''
      let saveDir = workspace
      let fileName = ''
      const overwrite = args?.overwrite !== false
      if (workspace && args?.path) {
        const abs = resolveInWorkspace(workspace, String(args.path))
        saveDir = path.dirname(abs)
        fileName = path.basename(abs)
      }
      const art = await generateImage({
        prompt,
        userId: ctx.userId || 'local',
        config: ctx.config || {},
        signal: ctx.signal,
        saveDir,
        fileName,
        overwrite,
      })
      let bytes = 0
      try { bytes = fs.statSync(art.path).size } catch {}
      const rel = workspace ? relPath(workspace, art.path) : ''
      return {
        output: `Image saved to ${art.path}${rel && rel !== art.path ? ` (workspace: ${rel})` : ''} — ${art.model}${bytes ? `, ${bytes} bytes` : ''}.`,
        meta: { image: true, path: art.path, relativePath: rel, model: art.model, route: art.route, bytes, prompt: art.prompt, preview: rel || art.name },
      }
    },
  }

  const delegateTool = {
    name: 'delegate_task',
    risk: 'read',
    description:
      'Consult a specialist agent for a second perspective inside the same run. Personas: default, planner, builder, reviewer, researcher, debugger, security, or a custom agent from Settings. The specialist has no tools — pass the code, diff, error or facts it needs in `context`. Use it for one focused review, design call, root-cause hypothesis or security check; do not delegate work you can do directly.',
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Persona id to consult (defaults to reviewer).' },
        task: { type: 'string', description: 'The single question or review request.' },
        context: { type: 'string', description: 'Code, diff, error text or facts the specialist needs. It cannot read files itself.' },
      },
      required: ['task'],
    },
    async execute(args, ctx) {
      if (!ctx || typeof ctx.delegate !== 'function') throw new Error('Delegation is not available in this run.')
      return ctx.delegate({ agent: args.agent, task: args.task, context: args.context })
    },
  }

  const spawnAgentsTool = {
    name: 'spawn_agents',
    risk: 'read',
    description:
      'Start sub-agents that work IN PARALLEL, each with its own tools, and get back their reports. Use it to go faster when a task splits into independent parts: e.g. one researcher looking up docs on the web while explorers find the relevant code in different areas, or reviewers checking separate files. Roles: research (web search + fetch + read workspace), explore (find code: read/search/list), review (read-only review with file:line findings), code (implements a focused change; it edits files only in Auto mode and only when it is the single coder, otherwise it returns exact edits for you to apply). Give each agent one self-contained task with everything it needs — sub-agents cannot see this conversation. Up to 6 agents per call. Do not use it for a single quick lookup you can do yourself.',
    parameters: {
      type: 'object',
      properties: {
        agents: {
          type: 'array',
          description: 'The sub-agents to run in parallel.',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['research', 'explore', 'review', 'code'], description: 'What kind of worker this is.' },
              task: { type: 'string', description: 'One focused, self-contained job with the exact goal and where to look.' },
              context: { type: 'string', description: 'Facts, code or constraints the sub-agent needs (it cannot see the conversation).' },
            },
            required: ['role', 'task'],
          },
        },
      },
      required: ['agents'],
    },
    async execute(args, ctx) {
      if (!ctx || typeof ctx.spawnAgents !== 'function') throw new Error('Sub-agents are not available in this run.')
      return ctx.spawnAgents({ agents: args?.agents }, ctx)
    },
  }

  const integrationTool = {
    name: 'integration',
    dynamicRisk(args) {
      if (args?.action === 'run') return integrationActionRisk(args.integration, args.tool)
      return 'read'
    },
    description:
      'Use the services connected in Settings → Integrations (GitHub, Linear, Notion, Slack, Stripe, Sentry, PostHog, Resend, Vercel, Supabase, Google Workspace, HubSpot). Actions: list → which services are connected; actions {integration} → every action id, its parameters and its risk; run {integration, tool, params} → execute one action. Read the action schema before calling run; parameter names are exact.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'actions', 'run'], description: 'Operation to perform.' },
        integration: { type: 'string', description: 'Integration id, e.g. github, linear, slack.' },
        tool: { type: 'string', description: 'Action id for run, e.g. list_issues.' },
        params: { type: 'object', description: 'Arguments for the action, following its parameter schema.' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args.action || 'list')
      if (action === 'list') {
        const connected = connectedIntegrationSummary()
        return {
          output: connected.length
            ? JSON.stringify(connected.map((row) => ({ id: row.id, name: row.name, account: row.account, actions: row.actions.map((a) => a.id) })), null, 2)
            : 'No integrations are connected yet. Open Settings → Integrations to add one.',
          meta: { integrations: connected.length, preview: `${connected.length} connected` },
        }
      }
      const id = String(args.integration || '').trim()
      const row = listIntegrations().integrations.find((item) => item.id === id)
      if (!row) throw new Error(`Unknown integration "${id}". Call integration { action: "list" } first.`)
      if (action === 'actions') {
        if (!row.connected) throw new Error(`${row.name} is not connected. Connect it in Settings → Integrations.`)
        const actions = row.actions.map((a) => ({ id: a.id, name: a.name, description: a.description, risk: a.risk, parameters: a.parameters }))
        return {
          output: JSON.stringify(actions, null, 2),
          meta: { integration: id, actions: actions.length, preview: `${row.name} · ${actions.length} actions` },
        }
      }
      if (action === 'run') {
        const toolId = String(args.tool || '').trim()
        if (!toolId) throw new Error('Pass tool: the action id to run. Call integration { action: "actions" } to see them.')
        const params = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? args.params : {}
        const res = await runIntegrationAction(id, toolId, params)
        const output = JSON.stringify(res.data ?? null, null, 2)
        return {
          output: truncate(output, 30_000),
          meta: {
            integration: id,
            action: toolId,
            ok: true,
            durationMs: res.durationMs,
            preview: `${row.name} · ${toolId} · ${res.durationMs} ms`,
          },
        }
      }
      throw new Error(`Unknown integration action "${action}". Use list, actions or run.`)
    },
  }

  const automationTool = {
    name: 'automation',
    dynamicRisk(args) {
      const action = String(args?.action || 'list')
      if (action === 'list' || action === 'show') return 'read'
      if (action === 'delete') return 'destructive'
      return 'exec'
    },
    description:
      'Manage scheduled agent runs. Actions: list; show {id}; create {name, prompt, schedule, workspace?, model?, approvalMode?}; update {id, ...fields}; run {id, wait?} → starts now and, with wait, returns the finished summary; delete {id}. Schedules: { type: "manual" } | { type: "minutes", every } | { type: "hours", every } | { type: "daily", time: "09:00", days: [1,2,3,4,5] } | { type: "cron", expression: "0 9 * * 1-5" }.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'show', 'create', 'update', 'run', 'delete'], description: 'Operation to perform.' },
        id: { type: 'string', description: 'Automation id for show/update/run/delete.' },
        name: { type: 'string', description: 'Display name.' },
        prompt: { type: 'string', description: 'The message sent to the agent on every run.' },
        schedule: { type: 'object', description: 'Schedule object, shapes listed in the description.' },
        workspace: { type: 'string', description: 'Workspace folder; defaults to the current workspace.' },
        model: { type: 'string', description: 'Model id; defaults to the current model.' },
        agentMode: { type: 'string', description: 'Agent mode id.' },
        agent: { type: 'string', description: 'Agent persona id.' },
        thinkingLevel: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'max'] },
        skills: { type: 'array', description: 'Skill ids.', items: { type: 'string' } },
        approvalMode: { type: 'string', enum: ['auto', 'ask', 'readonly'] },
        enabled: { type: 'boolean', description: 'Whether the schedule fires.' },
        wait: { type: 'boolean', description: 'For run: block until the run finishes.' },
      },
      required: ['action'],
    },
    async execute(args) {
      const action = String(args.action || 'list')
      if (action === 'list') {
        const { automations, scheduler } = listAutomations()
        return {
          output: automations.length
            ? JSON.stringify(automations.map((row) => ({
                id: row.id, name: row.name, enabled: row.enabled, schedule: row.scheduleLabel,
                nextRunAt: row.nextRunAt, lastStatus: row.lastStatus, running: row.running,
              })), null, 2)
            : 'No automations yet. Create one with automation { action: "create", name, prompt, schedule }.',
          meta: { automations: automations.length, scheduler, preview: `${automations.length} automations` },
        }
      }
      const id = String(args.id || '').trim()
      if (!id) throw new Error('Automation id is required for show, update, run and delete.')
      if (action === 'show') {
        const row = getAutomation(id)
        return { output: JSON.stringify(row, null, 2), meta: { automation: id, preview: row.name } }
      }
      if (action === 'create') {
        const row = createAutomation({
          name: args.name,
          prompt: args.prompt,
          schedule: args.schedule,
          enabled: args.enabled,
          workspace: args.workspace,
          model: args.model,
          agentMode: args.agentMode,
          agent: args.agent,
          thinkingLevel: args.thinkingLevel,
          skills: args.skills,
          approvalMode: args.approvalMode,
        })
        return { output: JSON.stringify(row, null, 2), meta: { automation: row.id, preview: `${row.name} · ${row.scheduleLabel}` } }
      }
      if (action === 'update') {
        const patch = {}
        for (const key of ['name', 'prompt', 'schedule', 'enabled', 'workspace', 'model', 'agentMode', 'agent', 'thinkingLevel', 'skills', 'approvalMode']) {
          if (args[key] !== undefined) patch[key] = args[key]
        }
        const row = updateAutomation(id, patch)
        return { output: JSON.stringify(row, null, 2), meta: { automation: id, preview: `${row.name} · ${row.scheduleLabel}` } }
      }
      if (action === 'run') {
        if (args.wait === true) {
          const res = await runAutomationAndWait(id)
          return {
            output: truncate(JSON.stringify(res, null, 2), 20_000),
            meta: { automation: id, ok: res.run?.status === 'completed', preview: `${res.automation.name} · ${res.run?.status || 'started'}` },
          }
        }
        const res = runAutomation(id)
        return { output: JSON.stringify(res.run, null, 2), meta: { automation: id, preview: `${res.automation.name} · started` } }
      }
      if (action === 'delete') {
        const res = deleteAutomation(id)
        return { output: 'Automation deleted.', meta: { automation: id, ...res } }
      }
      throw new Error(`Unknown automation action "${action}".`)
    },
  }

  const all = [...fsTools, ...projectTools, ...shellTools, browserTool, ...webTools, ...computerTools, thinkTool, todoTool, generateImageTool, delegateTool, spawnAgentsTool, integrationTool, automationTool]
  return new Map(all.map((t) => [t.name, t]))
}

export function toOpenAITools(toolMap) {
  return [...toolMap.values()].map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
}

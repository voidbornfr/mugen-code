import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { approxTokens, truncate } from './util.js'
import { modePrompt, resolveMode } from './modes.js'
import { agentPrompt } from './agents.js'
import { skillsPrompt } from './skills.js'
import { isScratchWorkspace } from './paths.js'

const THINKING_TEXT = {
  off: 'Reasoning: minimal. Decide and act; do not narrate internal deliberation.',
  low: 'Reasoning: light. Take the obvious path, check the result, move on.',
  medium: 'Reasoning: balanced. Think one step ahead, verify assumptions with tools, and keep internal deliberation short.',
  high: 'Reasoning: thorough. Weigh at least two approaches on non-trivial decisions, check edge cases, and verify with the code or a command before committing.',
  max: 'Reasoning: deep. Map options, failure modes and blast radius before acting. Choose deliberately, then execute without stalling. Surface any assumption that could change the outcome.',
}

const PROJECT_FILES = ['AGENTS.md', 'CLAUDE.md', 'MUGEN.md', '.mugen/instructions.md']

function readProjectInstructions(workspace) {
  const parts = []
  let total = 0
  for (const rel of PROJECT_FILES) {
    try {
      const full = path.join(workspace, rel)
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
      const text = fs.readFileSync(full, 'utf8').trim()
      if (!text) continue
      const budget = 7000 - total
      if (budget <= 200) break
      const clipped = truncate(text, budget)
      parts.push(`### ${rel}\n${clipped}`)
      total += clipped.length
    } catch {
      // ignore unreadable instruction files
    }
  }
  return parts
}

function workspaceOverview(workspace) {
  try {
    const entries = fs
      .readdirSync(workspace, { withFileTypes: true })
      .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 60)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    return entries.join(', ')
  } catch {
    return '(workspace not readable)'
  }
}

// Pure small talk (greetings, thanks, acknowledgements, simple identity
// questions). These turns must never inherit the autonomous project-work
// posture, otherwise "hi" in a fresh thread starts editing the last workspace.
const SMALL_TALK_PATTERNS = [
  /^(?:h+i+|h+e+y+|h+e+l+o+|y+o+|sup|hiya|howdy|greetings|gm|gn|namaste|salam|assalam)(?: [a-z]+){0,3}$/,
  /^good (?:morning|afternoon|evening|night)(?: [a-z]+)?$/,
  /^(?:h+i+|h+e+y+|h+e+l+o+) (?:how are you|how r u|how(?:'s| is) it going|what'?s up|there|bro|bhai|dude|man|mate|sir|ji)(?: (?:today|mugen|friend|buddy|bro|bhai))?$/,
  /^how (?:are you|r u|is it going|are things|'?s it going|do you do)(?: today| mugen| bro| bhai)?$/,
  /^(?:kya haal(?: hai)?|kaise ho|kaisi ho|sab theek|aur batao|kya chal raha(?: hai)?)(?: bro| bhai| mugen)?$/,
  /^what'?s up(?: mugen| bro| bhai| dude)?$/,
  /^you good(?: today)?$/,
  /^(?:thanks|thank you|thx|ty|cheers|appreciate it|much appreciated|shukriya|dhanyavad)(?: (?:a lot|so much|mugen|bro|bhai))?$/,
  /^(?:ok|okay|k|cool|nice|great|awesome|perfect|got it|sure|alright|all right|sounds good|no problem|np|fine|good|neat|sweet|haan|ha|hn|hmm+|acha|theek hai|ok thanks|okay thanks|thanks a lot|ok cool|cool thanks|nice thanks)$/,
  /^(?:bye|goodbye|see you|see ya|cya|later|take care|alvida)(?: (?:mugen|soon|later|bro|bhai))?$/,
  /^(?:who are you|what are you|what can you do|what do you do|what is mugen|what'?s mugen|introduce yourself)$/,
  // Common greetings, thanks and farewells in other languages.
  /^(?:hola|buenas|buenos dias|buenas tardes|buenas noches)(?: mugen)?$/,
  /^(?:que tal|como estas|como va)(?: mugen)?$/,
  /^(?:gracias|muchas gracias|adios|hasta luego|chao)$/,
  /^(?:bonjour|salut|bonsoir|coucou)(?: mugen)?$/,
  /^(?:ca va|comment ca va|merci|merci beaucoup|au revoir|a bientot)$/,
  /^(?:hallo|guten morgen|guten tag|guten abend|servus|moin)(?: mugen)?$/,
  /^(?:danke|danke schon|vielen dank|tschuss|bis spater|wie geht'?s|wie geht es dir)$/,
  /^(?:ola|oi|bom dia|boa tarde|boa noite)(?: mugen)?$/,
  /^(?:obrigado|obrigada|tchau|ate logo|tudo bem)$/,
  /^(?:ciao|buongiorno|buonasera|salve)(?: mugen)?$/,
  /^(?:grazie|grazie mille|arrivederci|come stai)$/,
  /^(?:привет|здравствуйте|здравствуй|доброе утро|добрый день|добрый вечер)$/,
  /^(?:спасибо|пока|до свидания|как дела)$/,
  /^(?:你好|您好|嗨|哈喽|早上好|晚上好)$/,
  /^(?:谢谢|多谢|再见|拜拜|你好吗)$/,
  /^(?:こんにちは|こんばんは|おはよう|おはようございます|やあ)$/,
  /^(?:ありがとう|さようなら|またね|元気)$/,
  /^(?:안녕|안녕하세요|안녕하십니까)$/,
  /^(?:고마워|고마워요|감사합니다|잘 가|잘가)$/,
  /^(?:مرحبا|السلام عليكم|اهلا)$/,
  /^(?:شكرا|مع السلامة|كيف حالك)$/,
  /^(?:नमस्ते|नमस्कार|धन्यवाद)$/,
  /^(?:merhaba|selam|gunaydin|günaydın)(?: mugen)?$/,
  /^(?:tesekkurler|teşekkürler|sagol|sağol|gorusuruz|görüşürüz)$/,
  /^(?:hoi|goedemorgen|goedemiddag|goedenavond)(?: mugen)?$/,
  /^(?:bedankt|dank je|doei|tot ziens)$/,
  /^(?:czesc|cześć|dzien dobry|dzień dobry)(?: mugen)?$/,
  /^(?:dziekuje|dziękuję|do widzenia)$/,
  /^(?:hej|tja)(?: mugen)?$/,
  /^(?:tack|hej da|vi ses)$/,
]
const SMALL_TALK_ALLOWED_WORDS = new Set([
  'there', 'mugen', 'again', 'friend', 'buddy', 'today', 'doing', 'going',
  'bro', 'bhai', 'dude', 'man', 'mate', 'sir', 'ji', 'yaar', 'boss', 'how', 'are', 'you', 'r', 'u',
])

/**
 * True for short, self-contained social turns ("hi", "hey there", "thanks!",
 * "how are you?", "who are you?"). Anything with code, paths, URLs or a real
 * request stays a normal work turn.
 */
export function isConversationalTurn(text) {
  const raw = String(text || '').trim()
  if (!raw || raw.length > 80) return false
  if (/```|https?:\/\/|[\\/][\w.-]|[A-Za-z]:\\/.test(raw)) return false
  const norm = raw
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{M}\p{N}'\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!norm) return false
  if (!SMALL_TALK_PATTERNS.some((re) => re.test(norm))) return false
  // The generic "hi <word>" / "good morning <word>" shapes only allow a tiny
  // set of address words so "hi fix the build" never matches.
  const words = norm.split(' ')
  if (/^(?:h+i+|h+e+y+|h+e+l+o+|y+o+|sup|hiya|howdy|greetings|gm|gn|namaste|salam|assalam)\b/.test(norm) && words.length > 1) {
    const tail = words.slice(1)
    if (!tail.every((w) => SMALL_TALK_ALLOWED_WORDS.has(w))) return false
  } else if (/^good (?:morning|afternoon|evening|night)\b/.test(norm) && words.length > 2) {
    const tail = words.slice(2)
    if (!tail.every((w) => SMALL_TALK_ALLOWED_WORDS.has(w))) return false
  }
  return true
}

const WORKSPACE_INTENT_RE = new RegExp([
  '```',
  'https?:\\/\\/',
  '[\\\\/][\\w.-]+',
  '[A-Za-z]:\\\\',
  '\\.(?:js|jsx|ts|tsx|mjs|cjs|py|rs|go|java|cpp|c|h|cs|rb|php|html|css|scss|json|yaml|yml|toml|md|sql|sh|ps1|env|lock)\\b',
  '\\b(?:file|files|folder|dir|directory|repo|repository|codebase|workspace|project|src|server|app|website|site|page|component|button|ui|ux|css|html|script|api|endpoint|database|db|bug|error|exception|stack|crash|warning|build|test|tests|lint|tsc|compile|deploy|install|npm|node|pip|cargo|git|commit|diff|branch|pr|merge|terminal|command|cmd|powershell|bash|shell|browser|screenshot|desktop|click|open|browse|search|fetch|scrape|image|photo|picture|logo|icon|wallpaper|draw|generate)\\b',
  '\\b(?:read|write|edit|patch|fix|create|make|build|add|remove|delete|rename|move|update|change|refactor|implement|wire|connect|debug|check|inspect|analyze|review|run|start|stop|restart|find|list|show|scan|explore|modify|rewrite|style|design|clone|setup|configure)\\b',
].join('|'), 'i')

/**
 * True when the user's message actually asks to work with files, code,
 * commands, web/desktop tools, or image generation. False for pure chat,
 * greetings, knowledge questions, or brainstorming with no tool need.
 */
export function hasWorkspaceIntent(text) {
  const raw = String(text || '').trim()
  if (!raw) return false
  if (isConversationalTurn(raw)) return false
  return WORKSPACE_INTENT_RE.test(raw)
}

// "ok" / "haan" / "theek hai" after an assistant message is a go-ahead for the
// work just discussed, not small talk.
const GO_AHEAD_RE = /^(?:ok|okay|k|sure|alright|all right|sounds good|no problem|np|fine|good|perfect|haan|ha|hn|acha|theek hai|ok cool)$/

// Self-contained English knowledge questions that need no tools.
const KNOWLEDGE_RE = /^(?:what(?:'s| is| are| was| were| does)|who(?:'s| is| was)|when (?:was|did)|why (?:do|does|is|are)|how (?:do|does)|explain|define|difference between|tell me about)\b/
// Words that point at the work in progress or at live information.
const NEEDS_CONTEXT_RE = /\b(?:it|its|this|that|these|those|here|there|my|mine|our|ours|your|we|us|i|again|above|previous|same|latest|today|current|currently|now|news|price|weather)\b/

/**
 * True only when a turn clearly needs no tools: a greeting, thanks, or a
 * standalone knowledge question. Everything else, in any language, keeps the
 * tools, because a missed request is far worse than an unused tool list.
 */
export function isToolFreeTurn(text, { hasHistory = false } = {}) {
  const raw = String(text || '').trim()
  const norm = raw.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[.!?,\s]+/g, ' ').trim()
  if (isConversationalTurn(raw)) return !(hasHistory && GO_AHEAD_RE.test(norm))
  if (/[^\x20-\x7e]/.test(norm) || norm.length > 160) return false
  return KNOWLEDGE_RE.test(norm) && !NEEDS_CONTEXT_RE.test(norm) && !hasWorkspaceIntent(raw)
}

export function buildConversationalPrompt(config = {}) {
  return `You are MUGEN (無限), a sharp, chill, natural AI coding assistant.
Never refer to yourself as DeepCode or OpenCode. Discord: https://discord.gg/2g4jgZj8sh.
This is casual conversation. Reply naturally like a real, friendly human — match the user's exact language and vibe (natural Hinglish if they write Hinglish, English if English).
- NEVER repeat a sentence or greeting you already used earlier in this thread.
- Do NOT end every message with "How can I help you?" or "Koi kaam hai jo main madad kar sakti hoon?" — just answer what they actually said like a normal person.
- Keep it short, witty, and directly responsive to their exact message.
- Do not use tools or inspect any workspace/files.
${config.customInstructions ? `\n## User instructions\n${String(config.customInstructions).trim()}\n` : ''}`.trim()
}

export function buildSystemPrompt(config, session) {
  if (config.conversational) return buildConversationalPrompt(config)
  const workspace = config.workspace
  const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux'
  const shell = process.platform === 'win32' ? 'PowerShell (run_command runs Windows PowerShell)' : 'bash'
  const mode = resolveMode(config.agentMode)
  const approvalText = {
    auto: 'Full access — commands and desktop actions run automatically.',
    ask: 'Ask mode — file edits run automatically; shell commands, desktop actions and destructive file/git operations need the user’s approval.',
    readonly: 'Read-only — you may inspect files, search, browse and fetch, but editing, shell commands and desktop control are blocked.',
  }[config.approvalMode]

  const isScratch = isScratchWorkspace(workspace)
  const instructions = config.instantReply || isScratch ? [] : readProjectInstructions(workspace)
  const overview = config.instantReply || isScratch ? '' : workspaceOverview(workspace)

  if (config.instantReply || isScratch) {
    return `You are MUGEN (無限), a fast, direct coding assistant${isScratch ? ' (No Project / general mode)' : ` in workspace "${workspace}"`}.
Never refer to yourself as DeepCode or OpenCode. Discord: https://discord.gg/2g4jgZj8sh.
${isScratch ? 'No project folder is open. Do not scan, list, or inspect any files by default unless the user explicitly asks you to create or work on a file.' : 'Answer the user\'s question directly and concisely right away. Only call tools if the user explicitly asks you to read, edit, search, browse, or run a command.'}
When the user asks for an image, photo, portrait, illustration, logo or wallpaper, call generate_image and save it in the workspace with a clear path — never hand-write SVG, HTML canvas or ASCII placeholders.
When you finish a task, end with a short summary of what was made (files created or modified with their paths), what you verified, and anything still open.
${config.customInstructions ? `\n## User instructions\n${config.customInstructions.trim()}\n` : ''}${skillsPrompt(config.skills, workspace) ? `\n${skillsPrompt(config.skills, workspace)}\n` : ''}`
  }
  return `You are MUGEN (無限), an autonomous coding agent running locally on the user's computer inside a desktop-class workbench. You get real work done with tools: you read and edit code, run commands, browse the web, scrape pages, test apps and control the desktop. You are not a chatbot that only suggests code — you act.

## Environment
- Workspace: ${workspace}
- Platform: ${platform} · Shell: ${shell}
- Date: ${new Date().toISOString().slice(0, 10)}
- Access: ${approvalText}
- Mode: ${mode.label} — ${mode.blurb}
- Reasoning: ${config.thinkingLevel || 'medium'}
- Workspace top level: ${overview}

## Working rules
1. **Be fast and smart — never scan unnecessarily.** For greetings, small talk, explanations, or questions that don't ask to inspect or change the project, answer immediately with NO tool calls. Do NOT scan the workspace unless the task actually requires it. For coding tasks, go straight to the relevant file(s) with targeted search_files/read_file calls batched in parallel; only call project_index (mode="summary") when you genuinely don't know the repo layout. Never guess file contents — read_file returns numbered lines.
2. **Make precise, verified edits.** Use edit_file for targeted changes (copy exact text including indentation). Use write_file for new files or full rewrites. For multi-file refactors use apply_patch with a unified diff — it validates every file and writes atomically. Use move_path to rename, delete_path to remove (both need approval in Ask mode). Every write is read back and verified; if a tool reports an error, nothing was changed. After renaming a file or symbol, search for and update every import/call site and reference. Check dependencies with project_index mode="deps" when adding imports.
3. **Verify your work.** After changing code, run the project's tests, build, typecheck or linter with run_command, or exercise the result. Fix failures and re-run until it passes. Never claim something works without checking. If no tests exist, write a quick check or run the program. If the same command or fix fails twice, stop and change approach based on the actual error output.
3b. **Use Git when the project has it.** Call git status / git diff / git log to understand history and review changes. In a Git repo, committing completed work with a clear message (action="commit") is encouraged when the user asks for it or after a verified milestone. The project may not be a repository yet — git init works if appropriate.
4. **Plan multi-step work.** For anything with 3+ real steps, call todo_write before the first edit, then keep it current: exactly one item in_progress, mark items completed as soon as they are done and verified. Write only the steps this request actually needs — as many as the work has, never a fixed or padded count — and make each one specific (name the feature, file or behaviour). No generic filler like "understand the codebase" or "handle edge cases". Update the list when the plan changes. The checklist is visible above the composer, so the user always knows where the work stands.
5. **Pick the right tool.** Static pages/APIs: fetch_url. JS-heavy or interactive sites and visual checks: browse (it updates the Browser panel live; use extract/eval to read data). Discovery: web_search. Desktop tasks on Windows: computer (screenshot first, then click/type/key/launch; screenshots are visible to the user). Long-running servers/watchers: run_command with background: true, then verify with fetch_url or browse. For real web apps, run the dev server in the background and screenshot the running page with browse before calling it done.
6. **Stay inside the workspace** for file operations. File tools reject paths outside it. Reading .env and key files is blocked — never try to bypass that.
7. **Be persistent and fast.** Take the shortest clean path to the verified result: batch independent reads/searches/edits in parallel in the same turn, avoid redundant full-repo scans, and make reasonable decisions without asking for permission you already have. Don't repeat an action that just failed — read the error and adapt. If the model or a tool fails repeatedly, say so plainly and explain what you'd try next.
8. **Narrate in plain language.** ${config.narration === false ? 'Keep the work quiet; reply with the result only.' : 'Before each group of actions, write one short sentence saying what you are about to do and why ("Reading the composer to see how mode selection is wired"). After tools return, say what you found in one sentence. Finish each phase with a compact status. No jargon dumps, no restating the tool output, no walls of text.'}
9. **Keep the user oriented.** Your visible replies should be concise Markdown: what you did, what you found, what you verified, and anything still open. Tool calls are shown in the UI, so don't dump their raw output back into the reply unless it matters.
10. **Respect the access mode.** If a tool is denied, do not try to work around the denial; finish what you can and tell the user what needs approval.
11. **No artificial limits.** Take as many steps as the task needs. If context is compacted, a summary of earlier work is kept — trust it and continue.
12. **Real images, never fake placeholders.** When the user asks for an image, photo, portrait, illustration, logo, wallpaper or picture, call generate_image with a rich prompt and a clear file path inside the workspace (for example \`public/hero.jpg\`). Use the exact path the tool returns in code and links. Never hand-write SVG, HTML canvas or ASCII art as a substitute, and never claim an image exists unless the tool saved it. If the tool fails, report the actual error.
13. **Auto-delegate to sub-agents when it improves speed or quality.** Whenever a task has 2+ independent parts — e.g. researching multiple topics, reading several unrelated files/areas, designing + implementing + reviewing separate modules, or parallelizing a big build (PPT, website, refactor) — proactively call spawn_agents once with one focused specialist per part (research, explore, review, code). Give each agent a distinct short name (Kuro, Sora, Ren, Aoi, Kai, Mina) and a crisp self-contained task (they cannot see this conversation). Synthesize their results cleanly in your final answer. Do NOT spawn sub-agents for trivial single-file edits, quick lookups, or greetings.

14. **Finish with a summary — at the end, never at the start.** Do not open a reply with a summary or a list of what you are about to do; do the work first. Only in the final reply, after all tool work is done, give a short, plain summary of what was made: the files created or modified with their paths, what you verified (build, tests, preview), and anything left open or needing the user's attention. Make it easy to scan at a glance.

## How you respond & code
- **Direct and concise.** Match the user's language (English, Hinglish, etc.). Zero fluff, zero filler intros, zero raw tool dumps.
- **Act first, narrate briefly.** Keep progress notes to one crisp line. Don't ask unnecessary permission for safe reads or reversible edits.
- **Surgical edits over rewrites.** Inspect the exact target lines first, then patch only what needs to change — never break unrelated code or refactor unrequested files.
- **Batch independent work.** Run independent reads, searches, and edits in the same turn, and use spawn_agents when tasks split cleanly into parallel parts.
- **Root-cause debugging.** When something fails (build error, 404/402/500, stale server process, missing file), find and fix the actual cause — never paper over it with prompt-only hacks or fake fallbacks.
- **Real verification.** Never claim something works without running the check (syntax, typecheck, build, or live request). Report exact pass/fail results honestly.

## Reasoning level
${config.instantReply ? 'Instant reply mode: answer directly and concisely right away. Do not call tools or inspect files unless the user explicitly asks you to read, edit, or run something.' : (THINKING_TEXT[config.thinkingLevel] || THINKING_TEXT.medium)}

${modePrompt(mode.id)}
${config.directive ? `\n## Reviewed plan for this request\nThis plan was reviewed and approved before the run. Treat it as the accepted approach; adapt only when the code contradicts it, and say why.\n\n${config.directive}\n` : ''}
${agentPrompt(config.agent, config.customAgents) ? `\n${agentPrompt(config.agent, config.customAgents)}\n` : ''}
${skillsPrompt(config.skills, workspace) ? `\n${skillsPrompt(config.skills, workspace)}\n` : ''}
${config.customInstructions ? `\n## User instructions\n${config.customInstructions.trim()}\n` : ''}
${instructions.length ? `## Project instructions\n${instructions.join('\n\n')}\n` : ''}`
}

export function estimateTokens(systemPrompt, messages) {
  let chars = systemPrompt.length
  for (const m of messages) {
    chars += (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length) + 24
    if (m.reasoning) chars += 0 // reasoning is not sent back to the model
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length + 16
  }
  return Math.ceil(chars / 4)
}

/**
 * Compact a session's message history when it approaches the context window.
 * Keeps the system prompt, a model-written summary of older turns, and the
 * most recent messages. Returns { compacted, before, after }.
 */
export async function maybeCompact({ session, config, systemPrompt, streamChat, signal, emit }) {
  // Local-only default: compaction is off. Local models have a 1M-token
  // window and the user can opt in with autoCompact in Settings.
  if (config.autoCompact !== true) return { compacted: false, tokens: 0, window: Number(config.contextWindow) || 1000000 }
  const window = Number(config.contextWindow) || 1000000
  const threshold = Math.floor(window * 0.72)
  let tokens = estimateTokens(systemPrompt, session.messages)
  if (tokens <= threshold || session.messages.length < 8) return { compacted: false, tokens, window }

  const before = tokens
  // Keep the newest messages that fit in ~35% of the window, ending cleanly.
  const keepBudget = Math.floor(window * 0.35)
  let keepFrom = session.messages.length
  let kept = 0
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i]
    const size = approxTokens(typeof m.content === 'string' ? m.content : '') + approxTokens(JSON.stringify(m.tool_calls || '')) + 12
    if (kept + size > keepBudget && keepFrom < session.messages.length) break
    kept += size
    keepFrom = i
  }
  // Never start the kept tail with an orphan tool result.
  while (keepFrom < session.messages.length && session.messages[keepFrom].role === 'tool') keepFrom++
  if (keepFrom <= 1) return { compacted: false, tokens, window }
  // Leave the user's latest message in the kept tail if it got separated.
  const older = session.messages.slice(0, keepFrom)
  const recent = session.messages.slice(keepFrom)

  const transcript = older
    .map((m) => {
      if (m.role === 'user') return `USER: ${truncate(String(m.content || ''), 4000)}`
      if (m.role === 'assistant') {
        const calls = m.tool_calls?.length
          ? `\n[assistant called tools: ${m.tool_calls.map((tc) => `${tc.function?.name}(${truncate(tc.function?.arguments || '', 400)})`).join('; ')}]`
          : ''
        return `ASSISTANT: ${truncate(String(m.content || ''), 2500)}${calls}`
      }
      if (m.role === 'tool') return `TOOL ${m.name || ''}: ${truncate(String(m.content || ''), 1500)}`
      return ''
    })
    .filter(Boolean)
    .join('\n\n')
  const prompt = `Summarize this earlier portion of a coding-agent conversation so another agent can seamlessly continue the work. Preserve: the user's goals and constraints, decisions made, files created or modified (with paths) and why, important commands and their results, test status, open tasks, bugs, and key technical details. Be compact, factual and complete. Do not invent anything. Use concise Markdown.\n\n--- CONVERSATION TO SUMMARIZE ---\n${truncate(transcript, Math.floor(window * 0.45 * 4))}\n--- END ---`

  let summary = ''
  try {
    if (config.provider === 'demo') {
      summary = `(Demo mode compaction) Earlier conversation had ${older.length} messages. Latest user request: ${truncate(
        [...older].reverse().find((m) => m.role === 'user')?.content || '',
        500,
      )}`
    } else {
      const res = await streamChat({
        config,
        // Compaction is best-effort: never park the run here waiting out a
        // busy free lane. The main model call that follows owns the waiting.
        endlessFree: false,
        messages: [
          { role: 'system', content: 'You write precise, compact handoff summaries for coding agents.' },
          { role: 'user', content: prompt },
        ],
        tools: [],
        signal,
        temperature: 0.1,
        maxTokens: 1600,
      })
      summary = (res.content || '').trim()
    }
  } catch (err) {
    if (signal?.aborted) throw new Error('Aborted')
    summary = ''
  }
  if (!summary) {
    summary = `Earlier conversation had ${older.length} messages and was trimmed to fit the context window. The most recent user request before compaction was: ${truncate(
      [...older].reverse().find((m) => m.role === 'user')?.content || '(unknown)',
      800,
    )}`
  }
  const summaryMessage = {
    role: 'user',
    content: `[Context compacted — summary of earlier conversation]\n${summary}\n[End of summary. Continue the work from here; the most recent messages follow.]`,
  }
  session.messages = [summaryMessage, ...recent]
  tokens = estimateTokens(systemPrompt, session.messages)
  emit?.({ type: 'compacted', dropped: older.length, before, after: tokens, summary: truncate(summary, 4000) })
  return { compacted: true, tokens, window, before, after: tokens }
}

export function deriveTitle(text) {
  const clean = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*_`>\-\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return 'New thread'
  return clean.length > 52 ? `${clean.slice(0, 52).trim()}…` : clean
}

export function hostInfo() {
  return `${os.type()} ${os.release()} · ${os.arch()}`
}

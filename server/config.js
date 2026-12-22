import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { CONFIG_FILE, MUGEN_HOME, ensureHome } from './paths.js'
import { normalizeRelayUrls } from './cloudflare-relay.js'
import { detectExitIpRoutes, EXIT_IP_MODES } from './exit-ip.js'

/** Proxy list from an array or a newline/comma string → validated proxy URLs (max 32). */
export function normalizeProxyList(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[\n,]+/)
  const out = []
  for (const item of raw) {
    const s = String(item || '').trim()
    if (!s) continue
    try {
      const u = new URL(s)
      if (!['socks5:', 'socks5h:', 'http:', 'https:'].includes(u.protocol) || !u.hostname) continue
    } catch { continue }
    if (!out.includes(s)) out.push(s)
    if (out.length >= 32) break
  }
  return out
}
import { DEFAULT_MUGEN_MODEL, getMugenModel, mugenIdForRoute } from './mugen-models.js'
import { DEFAULT_MODE, MODE_IDS } from './modes.js'

/**
 * Provider presets. All of them speak the OpenAI Chat Completions protocol.
 * `demo` is an offline, deterministic scripted provider used for tests and for
 * trying the interface without connecting a real model.
 *
 * Order matters: the first entry is the default lane shown in the picker.
 */
export const PROVIDERS = {
  'opencode-cli': {
    id: 'opencode-cli',
    label: 'MUGEN CLI',
    tagline: 'Local agent binary · unlimited · no key',
    baseUrl: '',
    defaultModel: 'opencode/big-pickle',
    needsKey: false,
    unlimited: true,
    online: true,
    free: true,
    cli: true,
    hint: 'Runs the bundled agent binary on this PC. No MUGEN API key, no login, no Cloudflare relay, no cloud traffic. All inference is local to this machine; MUGEN adds no usage caps of any kind.',
  },
  'mugen-free': {
    id: 'mugen-free',
    label: 'MUGEN Free',
    tagline: 'Keyless free models · no key · no signup',
    baseUrl: 'https://api.kilo.ai/api/gateway',
    defaultModel: 'kilo-auto/free',
    needsKey: false,
    unlimited: false,
    online: true,
    free: true,
    hint: 'Free online coding models through the public, keyless Kilo Code gateway. Nothing to install, no account or API key. The shared free lane is rate-limited by the gateway; MUGEN retries and falls back automatically and adds no caps of its own.',
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama',
    tagline: 'Local · unlimited · private',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:7b',
    needsKey: false,
    unlimited: true,
    hint: 'Runs on your own hardware. No usage caps, no keys, no data leaving your machine.',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    tagline: 'Free :free models · your key',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat-v3-0324:free',
    needsKey: true,
    unlimited: false,
    hint: 'Has models with a :free suffix. Free tiers are rate-limited by OpenRouter; no message limits are imposed by MUGEN.',
  },
  freebuff: {
    id: 'freebuff',
    label: 'Freebuff API',
    tagline: 'OpenAI-compatible · your key',
    baseUrl: 'https://www.codebuff.com/api/v1',
    defaultModel: 'deepseek/deepseek-v4-flash',
    needsKey: true,
    unlimited: false,
    hint: 'Freebuff’s documented OpenAI-compatible endpoint. Create a key at freebuff.com/account/api. Usage follows your Freebuff plan and terms.',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode Zen',
    tagline: 'Official gateway · your key',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    defaultModel: '',
    needsKey: true,
    unlimited: false,
    hint: 'OpenCode’s own model gateway. Its promotional free models are limited to the official OpenCode client; from MUGEN, add your own Zen API key and use the models your account can access.',
  },
  groq: {
    id: 'groq',
    label: 'Groq',
    tagline: 'Free tier · fast cloud inference',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    needsKey: true,
    unlimited: false,
    freeTier: true,
    hint: 'Bring a Groq API key. Groq publishes a free tier with rate limits; MUGEN imposes no additional caps.',
  },
  cerebras: {
    id: 'cerebras',
    label: 'Cerebras',
    tagline: 'Free tier · fastest tokens/s',
    baseUrl: 'https://api.cerebras.ai/v1',
    defaultModel: 'llama-3.3-70b',
    needsKey: true,
    unlimited: false,
    freeTier: true,
    hint: 'Bring a Cerebras API key. Cerebras publishes a free tier with generous daily token limits; MUGEN adds no caps of its own.',
  },
  google: {
    id: 'google',
    label: 'Google Gemini',
    tagline: 'Free tier · AI Studio key',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    needsKey: true,
    unlimited: false,
    freeTier: true,
    hint: 'Bring a Google AI Studio key. Gemini has an OpenAI-compatible endpoint and a free tier with per-minute limits.',
  },
  mistral: {
    id: 'mistral',
    label: 'Mistral',
    tagline: 'Free tier · La Plateforme key',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    needsKey: true,
    unlimited: false,
    freeTier: true,
    hint: 'Bring a Mistral La Plateforme key. A free experiment tier is available with rate limits.',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    tagline: 'Low-cost API · your key',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    needsKey: true,
    unlimited: false,
    hint: 'Bring a DeepSeek API key. Usage is billed per token by DeepSeek.',
  },
  xai: {
    id: 'xai',
    label: 'xAI',
    tagline: 'Grok API · your key',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-3-mini',
    needsKey: true,
    unlimited: false,
    hint: 'Bring an xAI API key. Usage is billed per token by xAI.',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    tagline: 'Claude · your key',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    needsKey: true,
    unlimited: false,
    hint: 'Bring an Anthropic API key. Claude is called through Anthropic’s OpenAI-compatible compatibility layer; usage is billed by Anthropic.',
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    tagline: 'Official API',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    needsKey: true,
    unlimited: false,
    hint: 'Bring your own OpenAI key.',
  },
  together: {
    id: 'together',
    label: 'Together AI',
    tagline: 'Open weights · fast inference',
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    needsKey: true,
    unlimited: false,
    hint: 'Bring a Together AI API key for Llama, Qwen, DeepSeek and other open-weight models.',
  },
  fireworks: {
    id: 'fireworks',
    label: 'Fireworks AI',
    tagline: 'Fast serverless · your key',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    defaultModel: 'accounts/fireworks/models/deepseek-v3',
    needsKey: true,
    unlimited: false,
    hint: 'Bring a Fireworks AI API key for ultra-fast open-weight coding models.',
  },
  nvidia: {
    id: 'nvidia',
    label: 'NVIDIA NIM',
    tagline: 'Free tier · build.nvidia.com',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    defaultModel: 'meta/llama-3.3-70b-instruct',
    needsKey: true,
    unlimited: false,
    freeTier: true,
    hint: 'Bring an NVIDIA NIM API key from build.nvidia.com (free developer credits included).',
  },
  github: {
    id: 'github',
    label: 'GitHub Models',
    tagline: 'Free tier · GitHub PAT',
    baseUrl: 'https://models.inference.ai.azure.com',
    defaultModel: 'gpt-4o',
    needsKey: true,
    unlimited: false,
    freeTier: true,
    hint: 'Use a GitHub Personal Access Token with models:read scope for free developer-tier inference.',
  },
  perplexity: {
    id: 'perplexity',
    label: 'Perplexity',
    tagline: 'Search-grounded · Sonar API',
    baseUrl: 'https://api.perplexity.ai',
    defaultModel: 'sonar-pro',
    needsKey: true,
    unlimited: false,
    hint: 'Bring a Perplexity Sonar API key for web-grounded reasoning.',
  },
  lmstudio: {
    id: 'lmstudio',
    label: 'LM Studio',
    tagline: 'Local · unlimited · private',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: '',
    needsKey: false,
    unlimited: true,
    hint: 'Connects to LM Studio’s local server on port 1234. No API key or cloud required.',
  },
  custom: {
    id: 'custom',
    label: 'Custom',
    tagline: 'Any OpenAI-compatible endpoint',
    baseUrl: 'http://127.0.0.1:8000/v1',
    defaultModel: '',
    needsKey: false,
    unlimited: false,
    hint: 'Point MUGEN at LM Studio, vLLM, llama.cpp server, a proxy, or any compatible API.',
  },
  demo: {
    id: 'demo',
    label: 'Demo',
    tagline: 'Offline · scripted · no model',
    baseUrl: '',
    defaultModel: 'mugen-demo',
    needsKey: false,
    unlimited: false,
    hint: 'A deterministic scripted agent for trying the UI and running tests. It is not an AI model.',
  },
}

export const DEFAULT_CONFIG = {
  provider: 'opencode-cli',
  baseUrl: PROVIDERS['opencode-cli'].baseUrl,
  apiKey: '',
  model: PROVIDERS['opencode-cli'].defaultModel,
  // Unified MUGEN catalog id (server/mugen-models.js) for the keyless free
  // lanes. Kept alongside provider/model so the merged list can restore the
  // user's chosen MUGEN model even when the stored raw route is edited.
  mugenModel: DEFAULT_MUGEN_MODEL,
  temperature: 0.2,
  contextWindow: 1000000,
  maxSteps: 10000,
  commandTimeoutMs: 120000,
  approvalMode: 'ask', // ask | auto | readonly
  workspace: process.env.MUGEN_WORKSPACE || path.join(MUGEN_HOME, 'scratch'),
  browserHeadless: true,
  onboarded: false,
  autoFallback: false,
  // Local-only bundled agent: never park a run waiting on a cloud rate limit.
  // The OpenCode CLI runs on this machine; MUGEN adds no usage caps of any kind.
  endlessFree: false,
  // Never end a turn on the step cap either: when maxSteps is reached the
  // window slides and the turn keeps going instead of pausing for a "continue".
  endlessSteps: true,
  // Automatic exit-IP rotation for the free lanes: when the free OpenCode CLI
  // answers with a usage/IP limit, the exit route rotates (Cloudflare WARP by
  // default, then saved proxies, then Tor) and the same session resumes.
  exitIpRotation: true,
  exitIpMode: 'auto',
  exitIpProxies: [],
  exitIpWarpPath: '',
  exitIpTorPath: '',
  // Cloudflare relay disabled by default — everything is local.
  cfRelayEnabled: false,
  cfRelayUrls: [],
  cfRelayKey: '',
  cfRelayDirectFallback: false,
  // Agent behaviour. The mode is the working posture (build, plan, review...),
  // the agent is the persona, skills are optional instruction packs, and the
  // thinking level tunes how much deliberation the model is asked to show.
  agentMode: 'build',
  agent: 'default',
  thinkingLevel: 'medium', // off | low | medium | high | max
  skills: [],
  customAgents: [],
  promptEnhance: true,
  askQuestions: true,
  showTodos: true,
  narration: true,
  customInstructions: '',
  autoCompact: true,
  instantReply: false,
  autoAcceptEdits: true,
  filePermissions: 'auto_accept', // auto_accept | review | ask_each
  discordRpc: true,
  discordClientId: '',
  recentWorkspaces: [],
  customProviders: [],
  density: 'comfortable', // compact | comfortable
  motion: true,
  // Full IDE layout (explorer, tabs, editor, terminal, extensions, agent dock)
  // instead of the chat-first shell. Persisted so a reload stays in the mode.
  ideMode: false,
  // Appearance / theming. `theme` picks a preset palette or "custom"; the
  // color fields drive the "custom" palette (and are kept when switching
  // presets so a custom palette is never lost). Background media accepts an
  // https URL or an uploaded /api/appearance/media/<file> URL.
  theme: 'monochrome', // monochrome | midnight | violet | ember | forest | ocean | rose | custom
  accentColor: '#ffffff',
  backgroundColor: '#000000',
  panelColor: '#0a0a0a',
  textColor: '#ffffff',
  transparency: 0, // 0-100: how much the background shows through panels
  backgroundImage: '',
  backgroundVideo: '',
  backgroundDim: 55, // 0-100 dim overlay over background media
  backgroundBlur: 0, // px blur on background media (0-40)
  // Backup credentials for other cloud providers, keyed by provider id. Used by
  // the router when the primary provider fails or is rate-limited. Never leaves
  // the server: publicConfig() returns masked hints only.
  providerKeys: {},
  // Optional Cloudflare relay for OpenCode CLI inference traffic. Disabled by
  // default; when enabled, OPENCODE_CONFIG_CONTENT points the CLI at the local
  // relay which rotates across cfRelayUrls (Cloudflare Workers).
  cfRelayEnabled: false,
  cfRelayUrls: [],
  cfRelayKey: '',
  cfRelayDirectFallback: false,
  // One-time marker: configs saved while MUGEN Free was the default are moved
  // to the OpenCode CLI default lane once; an explicit later choice sticks.
  defaultLaneMigrated: false,
}

let cache = null

/**
 * Derive the unified MUGEN catalog id for a provider/model pair. Only the two
 * keyless MUGEN lanes (OpenCode CLI bridge, MUGEN Free/Kilo) have catalog
 * entries; every other provider keeps an empty mugenModel.
 */
function deriveMugenModel(cfg, preferredId = '') {
  if (cfg.provider !== 'opencode-cli' && cfg.provider !== 'mugen-free') return ''
  const byRoute = mugenIdForRoute(cfg.provider, cfg.model)
  if (byRoute) return byRoute
  const explicit = getMugenModel(preferredId)
  if (explicit && explicit.routes.some((r) => r.provider === cfg.provider)) return explicit.id
  if (cfg.provider === 'opencode-cli' && cfg.model === DEFAULT_CONFIG.model) return DEFAULT_MUGEN_MODEL
  return ''
}

function writeConfigFile(cfg) {
  ensureHome()
  const tmp = `${CONFIG_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8')
  fs.renameSync(tmp, CONFIG_FILE)
}

/**
 * Normalise the agent-behaviour block. Accepts partial or hand-edited values and
 * always returns a shape the runtime can trust.
 */
const THINKING_LEVELS = ['off', 'low', 'medium', 'high', 'max']

function normalizeAgentSettings(cfg) {
  cfg.agentMode = MODE_IDS.includes(cfg.agentMode) ? cfg.agentMode : DEFAULT_MODE
  cfg.thinkingLevel = THINKING_LEVELS.includes(cfg.thinkingLevel) ? cfg.thinkingLevel : 'medium'
  cfg.skills = Array.isArray(cfg.skills)
    ? [...new Set(cfg.skills.filter((id) => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/i.test(id)))].slice(0, 8)
    : []
  cfg.agent = typeof cfg.agent === 'string' && cfg.agent.trim() ? cfg.agent.trim().slice(0, 60) : 'default'
  cfg.customAgents = Array.isArray(cfg.customAgents)
    ? cfg.customAgents
        .filter((a) => a && typeof a === 'object' && typeof a.name === 'string' && a.name.trim())
        .slice(0, 20)
        .map((a, index) => {
          const id = typeof a.id === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/i.test(a.id)
            ? a.id
            : `agent-${index + 1}`
          return {
            id,
            name: a.name.trim().slice(0, 60),
            role: String(a.role || 'Specialist').slice(0, 60),
            blurb: String(a.blurb || '').slice(0, 160),
            instructions: String(a.instructions || '').slice(0, 6000),
          }
        })
        .filter((a, i, all) => all.findIndex((x) => x.id === a.id) === i)
    : []
  cfg.promptEnhance = cfg.promptEnhance !== false
  cfg.askQuestions = cfg.askQuestions !== false
  cfg.showTodos = cfg.showTodos !== false
  cfg.narration = cfg.narration !== false
  cfg.customInstructions = typeof cfg.customInstructions === 'string' ? cfg.customInstructions.slice(0, 8000) : ''
  cfg.autoCompact = cfg.autoCompact !== false
  cfg.instantReply = Boolean(cfg.instantReply)
  const fp = ['auto_accept', 'review', 'ask_each'].includes(cfg.filePermissions)
    ? cfg.filePermissions
    : 'auto_accept'
  cfg.filePermissions = fp
  cfg.autoAcceptEdits = fp === 'auto_accept'
  cfg.discordRpc = cfg.discordRpc !== false
  cfg.discordClientId = typeof cfg.discordClientId === 'string' ? cfg.discordClientId.trim().slice(0, 32) : ''
  cfg.recentWorkspaces = Array.isArray(cfg.recentWorkspaces)
    ? cfg.recentWorkspaces.map((w) => String(w || '').trim()).filter(Boolean).slice(0, 6)
    : []
  cfg.motion = cfg.motion !== false
  cfg.density = cfg.density === 'compact' ? 'compact' : 'comfortable'
  cfg.ideMode = cfg.ideMode === true
  normalizeAppearanceSettings(cfg)
  return cfg
}

const THEME_IDS = ['monochrome', 'midnight', 'violet', 'ember', 'forest', 'ocean', 'rose', 'custom']
// Image generation now uses free keyless providers (see server/image-gen.js).
// Drop the old Cloudflare Workers AI image fields, including any saved token.
const LEGACY_IMAGE_KEYS = ['cfAiAccountId', 'cfAiToken', 'cfAiModel', 'cfImageWorkerUrl']

function normalizeImageGenSettings(cfg) {
  for (const key of LEGACY_IMAGE_KEYS) delete cfg[key]
}

function normalizeHexColor(value, fallback) {
  let s = String(value || '').trim()
  if (/^#[0-9a-f]{3}$/i.test(s)) s = '#' + s.slice(1).split('').map((c) => c + c).join('')
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : fallback
}

/** Only local uploaded media or a plain http(s) URL — no css()/script injection. */
function normalizeMediaRef(value) {
  const s = String(value || '').trim()
  if (!s || s.length > 2000) return ''
  if (/^\/api\/appearance\/media\/[A-Za-z0-9._-]+$/.test(s)) return s
  if (/^https?:\/\/[^\s"'()<>]+$/i.test(s)) return s
  return ''
}

function normalizeBoundedInt(value, lo, hi, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, Math.round(n)))
}

function normalizeAppearanceSettings(cfg) {
  cfg.theme = THEME_IDS.includes(cfg.theme) ? cfg.theme : 'monochrome'
  cfg.accentColor = normalizeHexColor(cfg.accentColor, '#ffffff')
  cfg.backgroundColor = normalizeHexColor(cfg.backgroundColor, '#000000')
  cfg.panelColor = normalizeHexColor(cfg.panelColor, '#0a0a0a')
  cfg.textColor = normalizeHexColor(cfg.textColor, '#ffffff')
  cfg.transparency = normalizeBoundedInt(cfg.transparency, 0, 100, 0)
  cfg.backgroundImage = normalizeMediaRef(cfg.backgroundImage)
  cfg.backgroundVideo = normalizeMediaRef(cfg.backgroundVideo)
  cfg.backgroundDim = normalizeBoundedInt(cfg.backgroundDim, 0, 100, 55)
  cfg.backgroundBlur = normalizeBoundedInt(cfg.backgroundBlur, 0, 40, 0)
}

export function loadConfig({ fresh = false } = {}) {
  if (cache && !fresh) return cache
  ensureHome()
  let stored = {}
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
  } catch {
    stored = {}
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = {}
  const cfg = { ...DEFAULT_CONFIG, ...stored }
  normalizeAgentSettings(cfg)
  if (!cfg.workspace || /[\\/]AppData[\\/]Roaming[\\/]DeepCode[\\/]home[\\/]\.mugen[\\/]scratch$/i.test(cfg.workspace)) {
    cfg.workspace = DEFAULT_CONFIG.workspace
  }
  if (!fs.existsSync(cfg.workspace)) {
    const storedWorkspace = typeof stored.workspace === 'string' ? stored.workspace.trim() : ''
    // Never create a workspace folder here. A saved path that is momentarily
    // absent is usually mid-rename (project move); mkdir would resurrect the
    // old folder and switch the active workspace back to it. Only a missing
    // default (fresh home) falls back to the user's home folder.
    cfg.workspace = storedWorkspace
      ? path.resolve(storedWorkspace)
      : (fs.existsSync(DEFAULT_CONFIG.workspace) ? DEFAULT_CONFIG.workspace : os.homedir())
  }

  // Legacy migration: older configs defaulted to MUGEN Free. Move them to the
  // OpenCode CLI default lane once (keeping an opencode/* model if one was
  // picked), then leave later explicit choices alone.
  let migrated = false
  if (stored.provider === 'mugen-free' && stored.defaultLaneMigrated !== true) {
    const priorModel = typeof stored.model === 'string' ? stored.model.trim() : ''
    cfg.provider = 'opencode-cli'
    cfg.baseUrl = PROVIDERS['opencode-cli'].baseUrl
    cfg.apiKey = ''
    cfg.model = priorModel.startsWith('opencode/') ? priorModel : PROVIDERS['opencode-cli'].defaultModel
    cfg.defaultLaneMigrated = true
    migrated = true
  }
  if (!PROVIDERS[cfg.provider]) cfg.provider = 'opencode-cli'

  // Relay field normalisation (also covers hand-edited config.json files).
  cfg.cfRelayEnabled = cfg.cfRelayEnabled === true
  cfg.cfRelayUrls = normalizeRelayUrls(cfg.cfRelayUrls)
  cfg.cfRelayKey = typeof cfg.cfRelayKey === 'string' ? cfg.cfRelayKey.trim() : ''
  cfg.cfRelayDirectFallback = cfg.cfRelayDirectFallback === true
  // Remove legacy Cloudflare AI image fields (also covers hand-edited configs).
  normalizeImageGenSettings(cfg)
  // Exit-IP rotation fields (also covers hand-edited config.json files).
  cfg.exitIpRotation = cfg.exitIpRotation !== false
  cfg.exitIpMode = EXIT_IP_MODES.includes(cfg.exitIpMode) ? cfg.exitIpMode : 'auto'
  cfg.exitIpProxies = normalizeProxyList(cfg.exitIpProxies)
  cfg.exitIpWarpPath = String(cfg.exitIpWarpPath || '').trim()
  cfg.exitIpTorPath = String(cfg.exitIpTorPath || '').trim()
  if (cfg.provider === 'mugen-free') cfg.defaultLaneMigrated = true
  cfg.mugenModel = deriveMugenModel(cfg, typeof stored.mugenModel === 'string' ? stored.mugenModel : '')

  cache = cfg
  if (migrated) {
    try { writeConfigFile(cfg) } catch { /* migration will be retried on next save */ }
  }
  return cfg
}

export function saveConfig(patch) {
  const current = loadConfig({ fresh: true })
  const next = { ...current }

  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (patch[key] !== undefined) next[key] = patch[key]
  }

  // Type / range normalisation.
  next.temperature = clamp(Number(next.temperature), 0, 2, 0.2)
  next.contextWindow = Math.round(clamp(Number(next.contextWindow), 4000, 2_000_000, 128000))
  next.maxSteps = Math.round(clamp(Number(next.maxSteps), 1, 500, 80))
  next.commandTimeoutMs = Math.round(clamp(Number(next.commandTimeoutMs), 1000, 3_600_000, 120000))
  if (!['ask', 'auto', 'readonly'].includes(next.approvalMode)) next.approvalMode = 'ask'
  next.browserHeadless = Boolean(next.browserHeadless)
  next.onboarded = Boolean(next.onboarded)
  next.autoFallback = patch.autoFallback === undefined ? current.autoFallback !== false : Boolean(patch.autoFallback)
  next.endlessFree = patch.endlessFree === undefined ? current.endlessFree !== false : Boolean(patch.endlessFree)
  next.endlessSteps = patch.endlessSteps === undefined ? current.endlessSteps !== false : Boolean(patch.endlessSteps)
  next.exitIpRotation = patch.exitIpRotation === undefined ? current.exitIpRotation !== false : Boolean(patch.exitIpRotation)
  next.exitIpMode = EXIT_IP_MODES.includes(next.exitIpMode) ? next.exitIpMode : 'auto'
  next.exitIpProxies = normalizeProxyList(next.exitIpProxies)
  next.exitIpWarpPath = String(next.exitIpWarpPath || '').trim()
  next.exitIpTorPath = String(next.exitIpTorPath || '').trim()
  normalizeAgentSettings(next)

  // Backup provider keys: merge by provider id; '' deletes, masked values are ignored.
  const storedKeys = current.providerKeys && typeof current.providerKeys === 'object' ? current.providerKeys : {}
  next.providerKeys = { ...storedKeys }
  if (patch.providerKeys && typeof patch.providerKeys === 'object' && !Array.isArray(patch.providerKeys)) {
    for (const [pid, raw] of Object.entries(patch.providerKeys)) {
      if (!Object.prototype.hasOwnProperty.call(PROVIDERS, pid)) continue
      const preset = PROVIDERS[pid]
      if (pid === 'demo' || pid === 'mugen-free' || !preset.needsKey) continue
      if (raw === null || raw === '') { delete next.providerKeys[pid]; continue }
      if (typeof raw !== 'string' || raw.includes('•')) continue
      next.providerKeys[pid] = raw.trim()
    }
  } else if (patch.providerKeys === null) {
    next.providerKeys = {}
  }

  if (typeof patch.apiKey === 'string' && patch.apiKey.includes('•')) {
    // Masked value came back unchanged — keep the stored key.
    next.apiKey = current.apiKey
  }

  // Cloudflare relay fields. URLs accept an array or a string (newline/comma
  // separated). A masked key coming back from the UI keeps the stored key; ''
  // or null clears it.
  if (patch.cfRelayUrls !== undefined) next.cfRelayUrls = normalizeRelayUrls(patch.cfRelayUrls)
  if (patch.cfRelayKey === null || patch.cfRelayKey === '') {
    next.cfRelayKey = ''
  } else if (typeof patch.cfRelayKey === 'string' && patch.cfRelayKey.includes('•')) {
    next.cfRelayKey = current.cfRelayKey || ''
  } else if (typeof patch.cfRelayKey === 'string') {
    next.cfRelayKey = patch.cfRelayKey.trim()
  } else {
    next.cfRelayKey = current.cfRelayKey || ''
  }
  next.cfRelayEnabled = Boolean(next.cfRelayEnabled)
  next.cfRelayDirectFallback = Boolean(next.cfRelayDirectFallback)
  next.cfRelayUrls = normalizeRelayUrls(next.cfRelayUrls)
  next.cfRelayKey = String(next.cfRelayKey || '').trim()

  normalizeImageGenSettings(next)

  if (next.provider !== 'custom' && !PROVIDERS[next.provider]) next.provider = 'opencode-cli'
  if (next.provider === 'mugen-free') next.defaultLaneMigrated = true

  // Selecting a unified MUGEN catalog entry sets the lane, raw model and URL
  // together. Unknown ids are ignored (the raw model still wins below).
  const selectedEntry = patch.mugenModel !== undefined && patch.mugenModel !== null && patch.mugenModel !== ''
    ? getMugenModel(patch.mugenModel)
    : null
  if (selectedEntry) {
    next.mugenModel = selectedEntry.id
    next.provider = selectedEntry.primary.provider
    next.model = selectedEntry.primary.model
    if (patch.baseUrl === undefined) next.baseUrl = PROVIDERS[next.provider]?.baseUrl ?? ''
    if (selectedEntry.primary.provider !== current.provider && (patch.apiKey === undefined || patch.apiKey === null)) next.apiKey = ''
    if (next.provider === 'mugen-free') next.defaultLaneMigrated = true
  }

  // When switching providers, default to that provider's URL/model and clear the
  // old provider's key unless a new key was explicitly supplied.
  if (!selectedEntry && patch.provider && patch.provider !== current.provider) {
    const preset = PROVIDERS[next.provider]
    if (patch.baseUrl === undefined) next.baseUrl = preset?.baseUrl ?? ''
    if (patch.model === undefined) next.model = preset?.defaultModel ?? ''
    if (patch.apiKey === undefined || patch.apiKey === null) next.apiKey = ''
  }

  if (typeof next.baseUrl !== 'string') next.baseUrl = ''
  next.baseUrl = next.baseUrl.trim().replace(/\/+$/, '')
  next.apiKey = String(next.apiKey || '').trim()
  next.model = String(next.model || '').trim()
  next.workspace = String(next.workspace || current.workspace).trim()

  if (selectedEntry) {
    next.mugenModel = selectedEntry.id
  } else if (patch.mugenModel === undefined) {
    // Any raw provider/model change re-derives the unified id. Unrelated saves
    // (approvalMode, relay fields, ...) keep the stored selection.
    if (patch.provider !== undefined || patch.model !== undefined) {
      next.mugenModel = deriveMugenModel(next)
    } else {
      next.mugenModel = deriveMugenModel(next, typeof current.mugenModel === 'string' ? current.mugenModel : '')
    }
  } else if (patch.mugenModel === null || patch.mugenModel === '') {
    next.mugenModel = ''
  } else {
    next.mugenModel = deriveMugenModel(next)
  }

  cache = next
  ensureHome()
  writeConfigFile(next)
  return next
}

export function resetConfigCache() {
  cache = null
}

/** Config safe to send to the browser: API keys never leave the server. */
export function publicConfig(cfg = loadConfig()) {
  const preset = PROVIDERS[cfg.provider] || PROVIDERS.custom
  return {
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    mugenModel: cfg.mugenModel || '',
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyHint: cfg.apiKey ? maskKey(cfg.apiKey) : '',
    temperature: cfg.temperature,
    contextWindow: cfg.contextWindow,
    maxSteps: cfg.maxSteps,
    commandTimeoutMs: cfg.commandTimeoutMs,
    approvalMode: cfg.approvalMode,
    workspace: cfg.workspace,
    browserHeadless: cfg.browserHeadless,
    onboarded: cfg.onboarded,
    preset: preset.id,
    autoFallback: cfg.autoFallback !== false,
    endlessFree: cfg.endlessFree !== false,
    endlessSteps: cfg.endlessSteps !== false,
    exitIpRotation: cfg.exitIpRotation !== false,
    exitIpMode: EXIT_IP_MODES.includes(cfg.exitIpMode) ? cfg.exitIpMode : 'auto',
    exitIpProxies: normalizeProxyList(cfg.exitIpProxies),
    exitIpRoutes: detectExitIpRoutes(cfg),
    agentMode: cfg.agentMode || 'build',
    agent: cfg.agent || 'default',
    thinkingLevel: cfg.thinkingLevel || 'medium',
    skills: Array.isArray(cfg.skills) ? cfg.skills : [],
    customAgents: Array.isArray(cfg.customAgents) ? cfg.customAgents : [],
    promptEnhance: cfg.promptEnhance !== false,
    askQuestions: cfg.askQuestions !== false,
    showTodos: cfg.showTodos !== false,
    narration: cfg.narration !== false,
    customInstructions: typeof cfg.customInstructions === 'string' ? cfg.customInstructions : '',
    autoCompact: cfg.autoCompact !== false,
    instantReply: Boolean(cfg.instantReply),
    autoAcceptEdits: Boolean(cfg.autoAcceptEdits || cfg.filePermissions === 'auto_accept'),
    filePermissions: ['auto_accept', 'review', 'ask_each'].includes(cfg.filePermissions) ? cfg.filePermissions : (cfg.autoAcceptEdits ? 'auto_accept' : 'review'),
    discordRpc: cfg.discordRpc !== false,
    discordClientId: typeof cfg.discordClientId === 'string' ? cfg.discordClientId : '',
    recentWorkspaces: Array.isArray(cfg.recentWorkspaces) ? cfg.recentWorkspaces : [],
    density: cfg.density === 'compact' ? 'compact' : 'comfortable',
    motion: cfg.motion !== false,
    ideMode: cfg.ideMode === true,
    theme: cfg.theme || 'monochrome',
    accentColor: cfg.accentColor || '#ffffff',
    backgroundColor: cfg.backgroundColor || '#000000',
    panelColor: cfg.panelColor || '#0a0a0a',
    textColor: cfg.textColor || '#ffffff',
    transparency: Number.isFinite(Number(cfg.transparency)) ? Math.min(100, Math.max(0, Number(cfg.transparency))) : 0,
    backgroundImage: cfg.backgroundImage || '',
    backgroundVideo: cfg.backgroundVideo || '',
    backgroundDim: Number.isFinite(Number(cfg.backgroundDim)) ? Math.min(100, Math.max(0, Number(cfg.backgroundDim))) : 55,
    backgroundBlur: Number.isFinite(Number(cfg.backgroundBlur)) ? Math.min(40, Math.max(0, Number(cfg.backgroundBlur))) : 0,
    cfRelayEnabled: Boolean(cfg.cfRelayEnabled),
    cfRelayUrls: normalizeRelayUrls(cfg.cfRelayUrls),
    hasCfRelayKey: Boolean(cfg.cfRelayKey),
    cfRelayKeyHint: cfg.cfRelayKey ? maskKey(cfg.cfRelayKey) : '',
    cfRelayDirectFallback: Boolean(cfg.cfRelayDirectFallback),
    backupKeyHints: Object.fromEntries(
      Object.entries(cfg.providerKeys || {})
        .filter(([pid, key]) => Boolean(key) && Boolean(PROVIDERS[pid]))
        .map(([pid, key]) => [pid, maskKey(key)]),
    ),
    customProviders: (Array.isArray(cfg.customProviders) ? cfg.customProviders : []).map((cp) => ({
      id: cp.id,
      name: cp.name,
      baseUrl: cp.baseUrl,
      defaultModel: cp.defaultModel || '',
      hasApiKey: Boolean(cp.apiKey),
      apiKeyHint: cp.apiKey ? maskKey(cp.apiKey) : '',
    })),
  }
}

export function saveCustomProvider({ id, name, baseUrl, apiKey, defaultModel }) {
  const cleanName = String(name || '').trim().slice(0, 64)
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!cleanName) throw Object.assign(new Error('Provider name is required.'), { status: 400 })
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) throw Object.assign(new Error('Valid http(s) Base URL is required.'), { status: 400 })
  const cfg = loadConfig()
  const list = Array.isArray(cfg.customProviders) ? [...cfg.customProviders] : []
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'provider'
  const existing = id ? list.find((p) => p.id === id) : null
  const entryId = existing ? existing.id : `cp-${slug}-${Date.now().toString(36).slice(-4)}`
  const entry = {
    id: entryId,
    name: cleanName,
    baseUrl: cleanUrl,
    apiKey: apiKey !== undefined ? String(apiKey).trim() : (existing?.apiKey || ''),
    defaultModel: String(defaultModel || '').trim(),
  }
  const nextList = [...list.filter((p) => p.id !== entryId), entry]
  const next = saveConfig({ customProviders: nextList })
  return { entry, config: next }
}

export function activateCustomProvider(id) {
  const cfg = loadConfig()
  const cp = (Array.isArray(cfg.customProviders) ? cfg.customProviders : []).find((p) => p.id === id)
  if (!cp) throw Object.assign(new Error('Custom provider not found.'), { status: 404 })
  return saveConfig({
    provider: 'custom',
    baseUrl: cp.baseUrl,
    apiKey: cp.apiKey || '',
    model: cp.defaultModel || cfg.model || '',
  })
}

export function deleteCustomProvider(id) {
  const cfg = loadConfig()
  const list = Array.isArray(cfg.customProviders) ? cfg.customProviders : []
  const nextList = list.filter((p) => p.id !== id)
  if (nextList.length === list.length) throw Object.assign(new Error('Custom provider not found.'), { status: 404 })
  return saveConfig({ customProviders: nextList })
}

export function maskKey(key) {
  if (!key) return ''
  if (key.length <= 8) return '••••••••'
  return `${key.slice(0, 3)}••••••••${key.slice(-4)}`
}

export function isConfigured(cfg = loadConfig()) {
  const preset = PROVIDERS[cfg.provider] || PROVIDERS.custom
  if (cfg.provider === 'demo') return true
  if (cfg.provider === 'opencode-cli') return Boolean(cfg.model)
  if (preset.needsKey && !cfg.apiKey) return false
  if (cfg.provider !== 'demo' && !cfg.baseUrl) return false
  if (!cfg.model) return false
  return true
}

function clamp(n, lo, hi, fallback) {
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, n))
}

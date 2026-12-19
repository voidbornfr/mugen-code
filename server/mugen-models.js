/**
 * Unified MUGEN model catalog.
 *
 * MUGEN has two keyless free lanes: the bundled OpenCode CLI bridge and the
 * public Kilo Code gateway (MUGEN Free). This module merges both into a single
 * list of MUGEN-branded models with stable ids ("mugen/<slug>"). Models that
 * exist on both lanes carry every route so a rate-limited or unavailable lane
 * can fall over to its twin without changing the user's selection.
 */
import {
  OPENCODE_CLI_PROVIDER, OPENCODE_CLI_DEFAULT_MODEL,
  openCodeCliStatus, openCodeCooldown, prettyCliModel,
} from './opencode-cli.js'
import {
  FREE_ONLINE_PROVIDER, FREE_ONLINE_DEFAULT_MODEL, CURATED_FREE_MODELS, FREE_TOOL_CALL_ONLY, fetchFreeModels,
} from './free-online.js'

export const MUGEN_MODEL_PREFIX = 'mugen/'
export const DEFAULT_MUGEN_MODEL = 'mugen/big-pickle'
export const MUGEN_CATALOG_NOTE =
  'Every free lane MUGEN can reach, merged into one list. Pick a model once — MUGEN picks the healthiest route and falls back automatically when a lane is busy.'

const KILO_BY_ID = new Map(CURATED_FREE_MODELS.map((m) => [m.id, m]))
const OC = OPENCODE_CLI_PROVIDER
const KILO = FREE_ONLINE_PROVIDER

/**
 * Curated merge order. OpenCode's free-lane models come first (its default
 * Big Pickle leads), followed by the Kilo-only entries. Duplicate models keep
 * both routes; the first route is the primary lane.
 */
const MUGEN_CURATED_DEFS = [
  {
    slug: 'big-pickle', name: 'Big Pickle',
    blurb: 'Balanced everyday coding model with dependable tool calls.',
    tags: ['coding', 'default'],
    routes: [[OC, 'opencode/big-pickle']],
  },
  {
    slug: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214',
    blurb: 'Fast DeepSeek coding model tuned for quick edits and iteration.',
    tags: ['fast', 'coding'],
    routes: [[OC, 'opencode/deepseek-v4.1-flash-free']],
  },
  {
    slug: 'muse-ember-1.1', name: 'Muse Ember 1.1',
    blurb: 'Creative long-context model for larger rewrites and design work.',
    tags: ['long-context', 'writing'],
    // OpenCode only: the gateway retired the Kilo free tier for this model
    // (404 model_not_found, replacement is paywalled), so there is no twin.
    routes: [[OC, 'opencode/muse-ember-1.1-free']],
  },
  {
    slug: 'subq-savant-1.4', name: 'SubQ Savant 1.4',
    blurb: 'Analytical coding model for careful reasoning and reviews.',
    tags: ['reasoning', 'coding'],
    routes: [[OC, 'opencode/subq-savant-1.4-free']],
  },
  {
    slug: 'flint-1.1', name: 'Flint 1.1',
    blurb: 'Compact reasoning model with a clear, direct style.',
    tags: ['reasoning'],
    routes: [[OC, 'opencode/flint-v1.1-free'], [KILO, 'recursive/flint-v1.1:free']],
  },
  {
    slug: 'tidepool-alpha', name: 'Tidepool Alpha',
    blurb: 'Experimental coding model for exploration and prototypes.',
    tags: ['experimental'],
    routes: [[OC, 'opencode/tidepool-alpha-free']],
  },
  {
    slug: 'hy4-flash', name: 'Hy4 flash',
    blurb: 'Lightweight flash model built for fast turnaround.',
    tags: ['fast'],
    routes: [[OC, 'opencode/hy4-flash-free']],
  },
  {
    slug: 'iceman', name: 'Iceman',
    blurb: 'Steady general-purpose model for everyday tasks.',
    tags: ['general'],
    routes: [[OC, 'opencode/iceman-free']],
  },
  {
    slug: 'nemotron-3.5-super-vl', name: 'Nemotron 3.5 Super VL',
    blurb: 'Flagship Nemotron with vision, strong reasoning and reliable tool calls.',
    tags: ['flagship', 'vision'],
    routes: [[OC, 'opencode/nemotron-3.5-super-vl-free'], [KILO, 'nvidia/nemotron-3.5-super-vl:free']],
  },
  {
    slug: 'mimo-v2.6-flash', name: 'MiMo-V2.6-Flash',
    blurb: 'Agile flash model for fast, focused edits.',
    tags: ['fast'],
    routes: [[OC, 'opencode/mimo-v2.6-flash-free']],
  },
  {
    slug: 'nemotron-3.5-lightning', name: 'Nemotron 3.5 Lightning',
    blurb: 'Fastest first token of the free fleet — ideal for quick edits and everyday coding.',
    tags: ['fast', 'reasoning'],
    routes: [[OC, 'opencode/nemotron-3.5-lightning-free'], [KILO, 'nvidia/nemotron-3.5-lightning:free']],
  },
  {
    slug: 'mugen-auto', name: 'MUGEN Auto',
    blurb: 'Smart router — picks whichever free model is healthiest right now. Best default.',
    tags: ['auto', 'recommended'],
    routes: [[KILO, 'kilo-auto/free']],
  },
  {
    slug: 'openrouter-free-router', name: 'OpenRouter Free Router',
    blurb: 'Routes each request to a pool of zero-cost models.',
    tags: ['router'],
    routes: [[KILO, 'openrouter/free']],
  },
  {
    slug: 'solar-mini-4.5', name: 'Solar Mini 4.5',
    blurb: 'Snappy, concise model that calls tools without over-thinking.',
    tags: ['fast', 'tools'],
    routes: [[KILO, 'upstage/solar-mini-4-5-free']],
  },
  {
    slug: 'nemotron-3-ultra', name: 'Nemotron 3 Ultra',
    blurb: 'Heavyweight model for hard problems — slower, more deliberate.',
    tags: ['flagship', 'deep'],
    routes: [[KILO, 'nvidia/nemotron-3-ultra-550b-a55b:free']],
  },
  {
    slug: 'scaledown-toolcall', name: 'ScaleDown Toolcall',
    blurb: 'Tuned for precise function calling and agent tool use.',
    tags: ['tools'],
    routes: [[KILO, 'scaledown/toolcall:free']],
  },
  {
    slug: 'glyph-cluster', name: 'Glyph Cluster',
    blurb: 'Stealth reasoning model — thoughtful, a little slower.',
    tags: ['reasoning'],
    routes: [[KILO, 'stealth/glyph-cluster']],
  },
  {
    slug: 'nemotron-3-nano-omni', name: 'Nemotron 3 Nano Omni',
    blurb: 'Small omni-modal reasoning model.',
    tags: ['reasoning'],
    routes: [[KILO, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free']],
  },
]

// Free-lane fallback order used when a Kilo route fails. Proven-live, fast
// models lead so the first attempt usually answers; the shared Auto router and
// the models that routinely answer 429/503 sit behind them; a tool-call-only
// model is last because a request with no tools can never use it.
//
// Every id here was probed with a real streaming request against the gateway.
// A retired or renamed id must never be listed: it answers 404 on every run and
// burns a cycle out of the pool before anything live is reached.
const KILO_FALLBACK_ORDER = [
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'openrouter/free',
  'stealth/glyph-cluster',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'recursive/flint-v1.1:free',
  'kilo-auto/free',
  'upstage/solar-mini-4-5-free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'scaledown/toolcall:free',
]

function routeLane(provider) {
  return provider === OC ? 'opencode' : 'kilo'
}

function routeKey(provider, model) {
  return `${provider}|${model}`
}

function humanizeModelId(id) {
  const base = String(id || '')
    .replace(/:free$/i, '')
    .split('/').pop() || String(id || '')
  // Live gateway ids carry a -free suffix; the catalog already shows a Free
  // badge, so the display name should not repeat it.
  const clean = base.replace(/-free$/i, '')
  return clean.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/^opencode\//, '')
    .replace(/:free$/i, '')
    .replace(/-free$/i, '')
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'model'
}

function entryContextLength(def) {
  if (def.contextLength) return def.contextLength
  let best = null
  for (const [provider, model] of def.routes) {
    if (provider !== KILO) continue
    const kilo = KILO_BY_ID.get(model)
    if (kilo?.ctx) best = Math.max(best || 0, kilo.ctx)
  }
  return best
}

function buildCuratedEntries() {
  return MUGEN_CURATED_DEFS.map((def) => {
    const routes = def.routes.map(([provider, model]) => ({ provider, model, lane: routeLane(provider) }))
    const primary = routes[0]
    return {
      id: `${MUGEN_MODEL_PREFIX}${def.slug}`,
      name: def.name,
      label: def.name,
      free: true,
      curated: true,
      blurb: def.blurb,
      tags: [...def.tags],
      contextLength: entryContextLength(def),
      provider: primary.provider,
      model: primary.model,
      primary: { ...primary },
      routes,
      routeCount: routes.length,
      merged: routes.length > 1,
    }
  })
}

export const MUGEN_CURATED_MODELS = buildCuratedEntries()

const CURATED_BY_ID = new Map(MUGEN_CURATED_MODELS.map((m) => [m.id, m]))
const CURATED_BY_ROUTE = new Map()
for (const entry of MUGEN_CURATED_MODELS) {
  for (const route of entry.routes) CURATED_BY_ROUTE.set(routeKey(route.provider, route.model), entry)
}

/** Format a MUGEN display name as a route label ("MUGEN · Big Pickle"). */
export function mugenRouteLabel(name) {
  const clean = String(name || '').trim() || 'MUGEN model'
  return /^MUGEN(\s|$)/.test(clean) ? clean : `MUGEN · ${clean}`
}

/** Friendly MUGEN name for any underlying provider/model pair. */
export function prettyMugenModelName(provider, model) {
  const known = CURATED_BY_ROUTE.get(routeKey(provider, model))
  if (known) return known.name
  if (provider === OC) return prettyCliModel(model)
  if (provider === KILO) {
    const kilo = CURATED_FREE_MODELS.find((m) => m.id === model)
    if (kilo) return kilo.name
    return humanizeModelId(model)
  }
  return humanizeModelId(model)
}

/** Friendly route label for any lane. */
export function mugenLaneLabel(provider, model) {
  return mugenRouteLabel(prettyMugenModelName(provider, model))
}

/** Static curated lookup by unified id. Live-only models are in the full catalog. */
export function getMugenModel(id) {
  const key = String(id || '').trim()
  if (!key) return null
  const direct = CURATED_BY_ID.get(key)
  if (direct) return direct
  if (!key.startsWith(MUGEN_MODEL_PREFIX)) return CURATED_BY_ID.get(`${MUGEN_MODEL_PREFIX}${key}`) || null
  return null
}

/** Unified id for a raw provider/model route (curated entries only). */
export function mugenIdForRoute(provider, model) {
  return CURATED_BY_ROUTE.get(routeKey(provider, model))?.id || ''
}

function entryRouteMatches(entry, provider, model) {
  return entry.routes.some((r) => (r.provider === provider || !provider) && (!model || r.model === model || r.provider !== provider))
}

/**
 * Resolve which curated MUGEN entry a config refers to. Prefers an exact
 * provider/model match (so editing the raw model in Settings wins), then the
 * stored `mugenModel` id when its primary lane agrees with the config.
 */
export function resolveMugenEntry(config) {
  if (!config || typeof config !== 'object') return null
  const provider = config.provider
  const model = String(config.model || '').trim()
  const explicit = getMugenModel(config.mugenModel)
  if (provider !== OC && provider !== KILO) return null
  const byRoute = model ? CURATED_BY_ROUTE.get(routeKey(provider, model)) : null
  if (byRoute) return byRoute
  if (explicit) {
    // A stored unified id survives a raw model edit on a lane that model can
    // use (for example a live OpenCode id that is not in the curated table).
    if (explicit.routes.some((r) => r.provider === provider)) return explicit
    if (!model) return explicit
  }
  return null
}

/** Config patch selecting a curated MUGEN entry. */
export function mugenSelectionPatch(entry) {
  if (!entry) return {}
  return {
    mugenModel: entry.id,
    provider: entry.primary.provider,
    model: entry.primary.model,
  }
}

/**
 * Fallback routes after the OpenCode CLI primary lane.
 *
 * The selected model's Kilo twin (if it has one) leads, then the whole
 * verified keyless pool in health order — a single dead end is what used to
 * leave a run waiting instead of answering. `opts.tools` gates the
 * tool-call-only models out of a request that carries no tools.
 * Returns plain route descriptors.
 */
export function mugenFallbackCandidates(config, opts = {}) {
  const entry = resolveMugenEntry(config)
  const out = []
  const seen = new Set()
  if (config?.provider) seen.add(routeKey(config.provider, String(config.model || '')))
  const allowToolCallOnly = !Array.isArray(opts.tools) || opts.tools.length > 0
  const add = (provider, model, label, mugenModel = '') => {
    const key = routeKey(provider, model)
    if (seen.has(key) || !model) return
    if (!allowToolCallOnly && FREE_TOOL_CALL_ONLY.has(model)) return
    seen.add(key)
    out.push({ provider, model, label, mugenModel, fallback: true })
  }
  if (entry) {
    for (const r of entry.routes) {
      if (r.provider === OC) continue
      add(r.provider, r.model, mugenRouteLabel(entry.name), entry.id)
    }
  }
  for (const id of KILO_FALLBACK_ORDER) {
    add(KILO, id, mugenLaneLabel(KILO, id), mugenIdForRoute(KILO, id))
  }
  return out
}

/** First fallback route for the selected OpenCode CLI model. */
export function mugenFallbackTarget(config, opts = {}) {
  const first = mugenFallbackCandidates(config, opts)[0]
  if (first) return first
  return {
    provider: KILO,
    model: FREE_ONLINE_DEFAULT_MODEL,
    label: mugenRouteLabel(prettyMugenModelName(KILO, FREE_ONLINE_DEFAULT_MODEL)),
    mugenModel: mugenIdForRoute(KILO, FREE_ONLINE_DEFAULT_MODEL),
    fallback: true,
  }
}

const FAST_KILO_MODELS = new Set([
  'nvidia/nemotron-3.5-lightning:free',
  'upstage/solar-mini-4-5-free',
])

/** Fastest route for Instant mode when escaping a slower CLI lane. */
export function mugenInstantTarget(config) {
  const entry = resolveMugenEntry(config)
  if (entry) {
    const fastTwin = entry.routes.find((r) => r.provider === KILO && FAST_KILO_MODELS.has(r.model))
    if (fastTwin) {
      return {
        provider: KILO,
        model: fastTwin.model,
        label: mugenRouteLabel(entry.name),
        mugenModel: entry.id,
        fallback: true,
      }
    }
  }
  const fastModel = 'nvidia/nemotron-3.5-lightning:free'
  return {
    provider: KILO,
    model: fastModel,
    label: mugenRouteLabel(prettyMugenModelName(KILO, fastModel)),
    mugenModel: mugenIdForRoute(KILO, fastModel),
    fallback: true,
  }
}

/** Route candidates for a MUGEN Free primary (selected model first). */
export function mugenFreeRouteOrder(model, opts = {}) {
  const allowToolCallOnly = !Array.isArray(opts.tools) || opts.tools.length > 0
  const ids = [model || FREE_ONLINE_DEFAULT_MODEL, ...KILO_FALLBACK_ORDER]
  const seen = new Set()
  const out = []
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    // The selected model is always kept even when it needs tools: it is the
    // user's explicit choice and will be reported honestly if it cannot answer.
    if (out.length > 0 && !allowToolCallOnly && FREE_TOOL_CALL_ONLY.has(id)) continue
    seen.add(id)
    out.push({
      provider: KILO,
      model: id,
      label: mugenLaneLabel(KILO, id),
      mugenModel: mugenIdForRoute(KILO, id),
      fallback: out.length > 0,
    })
  }
  return out
}

function uniqueSlug(base, used) {
  let slug = base || 'model'
  let n = 2
  while (used.has(slug)) {
    slug = `${base}-${n++}`
  }
  used.add(slug)
  return slug
}

/**
 * What a model can actually take or produce. Derived from the id, tags and
 * blurb so the picker can show it on hover without a second metadata call.
 * Every MUGEN free model is a chat/coding model, so code and tool use are the
 * baseline; the rest are added only when the model name says so.
 */
const MEDIA_CAPS = [
  { cap: 'image', re: /(^|[^a-z])(flux|stable[- ]?diffusion|sdxl|imagen|dall[- ]?e|gpt[- ]?image|seedream|recraft|ideogram|midjourney|photon|image[- ]?gen)/i },
  { cap: 'video', re: /(^|[^a-z])(veo|sora|kling|runway|hailuo|wan[- ]?video|video[- ]?gen|luma)/i },
  { cap: 'audio', re: /(^|[^a-z])(whisper|tts|text[- ]?to[- ]?speech|musicgen|suno|elevenlabs|audio)/i },
]

function capsForModel(base) {
  const text = [
    base.name, base.blurb, ...(base.tags || []),
    ...(base.routes || []).map((r) => r.model),
  ].filter(Boolean).join(' ').toLowerCase()
  const caps = new Set(['code', 'tools'])
  if (/\bvision\b|\bvl\b|omni|multimodal|image/.test(text)) caps.add('vision')
  if (/\breason|think|deepseek[- ]?r|qwen[- ]?q|o[134](?:-|\b)|nemotron|savant|flint|glyph/.test(text)) caps.add('reasoning')
  if (/\blong[- ]?context|1m\b|200k|128k/.test(text)) caps.add('long-context')
  if (/(pdf|document|paper)/.test(text)) caps.add('pdf')
  for (const rule of MEDIA_CAPS) if (rule.re.test(text)) caps.add(rule.cap)
  if (caps.has('vision')) caps.add('pdf')
  if (Number(base.contextLength) >= 128_000) caps.add('long-context')
  return [...caps]
}

/**
 * Compose the unified catalog from already-fetched lane status. Pure enough
 * for unit tests: pass fake OpenCode status, Kilo status and cooldown.
 */
export function composeMugenCatalog(ocStatus, freeStatus, cooldown = null) {
  const oc = ocStatus || {}
  const free = freeStatus || {}
  const cd = cooldown || { active: false }
  const lanes = {
    opencode: {
      available: Boolean(oc.available),
      online: Boolean(oc.online),
      version: oc.version || null,
      models: Array.isArray(oc.models) ? oc.models.length : 0,
      error: oc.error || null,
      cooling: Boolean(cd.active),
      cooldownUntil: Number(cd.until) || 0,
      cooldownRemainingMs: Number(cd.remainingMs) || 0,
      cooldownMinutes: Number(cd.remainingMinutes) || 0,
    },
    kilo: {
      online: Boolean(free.online),
      models: Array.isArray(free.models) ? free.models.length : 0,
    },
  }

  const freeModels = Array.isArray(free.models) ? free.models : []
  const freeById = new Map(freeModels.filter((m) => m && typeof m.id === 'string').map((m) => [m.id, m]))
  const ocModels = Array.isArray(oc.models) ? oc.models : []
  const ocById = new Map(ocModels.filter((m) => m && typeof m.id === 'string').map((m) => [m.id, m]))
  const usedSlugs = new Set(MUGEN_CURATED_MODELS.map((m) => m.id.slice(MUGEN_MODEL_PREFIX.length)))
  const claimed = new Set()
  for (const entry of MUGEN_CURATED_MODELS) {
    for (const r of entry.routes) claimed.add(routeKey(r.provider, r.model))
  }

  const decorate = (base, curated) => {
    const routes = base.routes.map((r) => ({ ...r }))
    let contextLength = base.contextLength ?? null
    for (const r of routes) {
      if (r.provider === KILO) {
        const live = freeById.get(r.model)
        const ctx = Number(live?.contextLength)
        if (Number.isFinite(ctx) && ctx > 0) contextLength = Math.max(contextLength || 0, ctx)
      } else if (r.provider === OC) {
        const live = ocById.get(r.model)
        const ctx = Number(live?.contextLength)
        if (Number.isFinite(ctx) && ctx > 0) contextLength = Math.max(contextLength || 0, ctx)
      }
    }
    const ready = routes.some((r) => {
      if (r.provider === OC) return lanes.opencode.available && lanes.opencode.online && !lanes.opencode.cooling
      return lanes.kilo.online
    })
    return {
      ...base,
      label: base.name,
      free: true,
      curated,
      caps: base.caps || capsForModel(base),
      routes,
      routeCount: routes.length,
      merged: routes.length > 1,
      contextLength,
      ready,
    }
  }

  const models = MUGEN_CURATED_MODELS.map((m) => decorate(m, true))

  // Live OpenCode extras that are not in the curated table.
  for (const m of ocModels) {
    if (!m || typeof m.id !== 'string' || !m.id.startsWith('opencode/')) continue
    const key = routeKey(OC, m.id)
    if (claimed.has(key)) continue
    claimed.add(key)
    const name = String(m.label || prettyCliModel(m.id) || humanizeModelId(m.id))
    const slug = uniqueSlug(slugify(m.id), usedSlugs)
    models.push(decorate({
      id: `${MUGEN_MODEL_PREFIX}${slug}`,
      name,
      free: true,
      blurb: 'Live free coding model discovered on the MUGEN network.',
      tags: ['live', 'coding'],
      contextLength: Number(m.contextLength) || null,
      provider: OC,
      model: m.id,
      primary: { provider: OC, model: m.id, lane: 'opencode' },
      routes: [{ provider: OC, model: m.id, lane: 'opencode' }],
    }, false))
  }

  // Live Kilo extras that are not in the curated table.
  for (const m of freeModels) {
    if (!m || typeof m.id !== 'string') continue
    const key = routeKey(KILO, m.id)
    if (claimed.has(key)) continue
    claimed.add(key)
    const name = String(m.name || m.label || humanizeModelId(m.id))
    const slug = uniqueSlug(slugify(m.id), usedSlugs)
    models.push(decorate({
      id: `${MUGEN_MODEL_PREFIX}${slug}`,
      name,
      free: true,
      blurb: String(m.blurb || 'Zero-cost model discovered on the MUGEN free network.').slice(0, 180),
      tags: Array.isArray(m.tags) && m.tags.length ? [...m.tags] : ['live'],
      contextLength: Number(m.contextLength) || null,
      provider: KILO,
      model: m.id,
      primary: { provider: KILO, model: m.id, lane: 'kilo' },
      routes: [{ provider: KILO, model: m.id, lane: 'kilo' }],
    }, false))
  }

  return {
    at: Date.now(),
    defaultModel: DEFAULT_MUGEN_MODEL,
    note: MUGEN_CATALOG_NOTE,
    lanes,
    count: models.length,
    models,
  }
}

let catalogCache = { at: 0, key: '', value: null }

function offlineOcStatus() {
  return {
    available: false,
    online: false,
    version: null,
    error: 'OpenCode CLI status unavailable.',
    models: [],
  }
}

function offlineFreeStatus() {
  return {
    provider: KILO,
    online: false,
    models: CURATED_FREE_MODELS.map((m) => ({
      id: m.id, name: m.name, label: m.name, contextLength: m.ctx, blurb: m.blurb, tags: m.tags, free: true,
    })),
  }
}

/** Fetch both lanes and return the merged catalog. Brief 15s cache unless refresh. */
export async function buildMugenCatalog({ refresh = false } = {}) {
  if (!refresh && catalogCache.value && Date.now() - catalogCache.at < 15_000) return catalogCache.value
  const [ocRes, freeRes] = await Promise.allSettled([
    openCodeCliStatus({ refresh }),
    fetchFreeModels({ refresh }),
  ])
  const oc = ocRes.status === 'fulfilled' ? ocRes.value : offlineOcStatus()
  const free = freeRes.status === 'fulfilled' ? freeRes.value : offlineFreeStatus()
  const value = composeMugenCatalog(oc, free, openCodeCooldown())
  catalogCache = { at: Date.now(), key: refresh ? 'refresh' : 'cached', value }
  return value
}

/** Clear the catalog cache (used after settings changes / tests). */
export function resetMugenCatalogCache() {
  catalogCache = { at: 0, key: '', value: null }
}

/** Find an entry in a full catalog by id, slug, name or 1-based index. */
export function findCatalogEntry(catalog, query) {
  const raw = String(query || '').trim()
  if (!catalog || !Array.isArray(catalog.models) || !raw) return null
  const lower = raw.toLowerCase()
  const byId = catalog.models.find((m) => m.id.toLowerCase() === lower || m.id.toLowerCase() === `${MUGEN_MODEL_PREFIX}${lower}`)
  if (byId) return byId
  const n = Number(raw)
  if (Number.isInteger(n) && n >= 1 && n <= catalog.models.length) return catalog.models[n - 1]
  const byName = catalog.models.find((m) => m.name.toLowerCase() === lower)
  if (byName) return byName
  return catalog.models.find((m) => m.name.toLowerCase().includes(lower)) || null
}

export { OPENCODE_CLI_DEFAULT_MODEL, FREE_ONLINE_DEFAULT_MODEL }

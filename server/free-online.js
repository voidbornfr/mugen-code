/**
 * MUGEN Free — free online models with no account, no API key and no local
 * model to install or run.
 *
 * It uses the PUBLIC, keyless lane of the Kilo Code gateway
 * (https://api.kilo.ai/api/gateway), an OpenAI-compatible endpoint that lets
 * anyone call zero-priced community models. We only ever send requests the
 * gateway documents for anonymous use: no scraping of other apps, no borrowed
 * sessions, no spoofed clients.
 *
 * The free lane is shared and rate-limited by the gateway itself; MUGEN adds
 * no caps of its own and retries/falls back automatically.
 */

import { describeModel, noteModelInfo } from './model-info.js'

export const FREE_ONLINE_PROVIDER = 'mugen-free'
export const FREE_ONLINE_BASE = 'https://api.kilo.ai/api/gateway'
export const FREE_ONLINE_DEFAULT_MODEL = 'kilo-auto/free'

/** Verified keyless models, in display order. Context lengths are hints and are refreshed from the gateway when reachable. */
export const CURATED_FREE_MODELS = [
  {
    id: 'kilo-auto/free',
    name: 'Auto Free',
    ctx: 256000,
    blurb: 'Smart router — picks whichever free model is healthiest right now. Best default.',
    tags: ['auto', 'recommended'],
  },
  {
    id: 'nvidia/nemotron-3.5-lightning:free',
    name: 'Nemotron 3.5 Lightning',
    ctx: 1000000,
    blurb: 'Fastest first token of the free fleet — ideal for quick edits and everyday coding.',
    tags: ['fast', 'reasoning'],
  },
  {
    id: 'nvidia/nemotron-3.5-super-vl:free',
    name: 'Nemotron 3.5 Super VL',
    ctx: 1000000,
    blurb: 'Flagship Nemotron with vision, strong reasoning and reliable tool calls.',
    tags: ['flagship', 'vision'],
  },
  {
    id: 'openrouter/free',
    name: 'OpenRouter Free Router',
    ctx: 200000,
    blurb: 'Routes each request to OpenRouter’s pool of zero-cost models.',
    tags: ['router'],
  },
  {
    id: 'upstage/solar-mini-4-5-free',
    name: 'Solar Mini 4.5',
    ctx: 524288,
    blurb: 'Snappy, concise model that calls tools without over-thinking.',
    tags: ['fast', 'tools'],
  },
  {
    id: 'recursive/flint-v1.1:free',
    name: 'Flint 1.1',
    ctx: 262144,
    blurb: 'Compact reasoning model with a clear, direct style.',
    tags: ['reasoning'],
  },
  {
    id: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    name: 'Nemotron 3 Ultra',
    ctx: 1000000,
    blurb: '550B-parameter heavyweight for hard problems — slower, more deliberate.',
    tags: ['flagship', 'deep'],
  },
  {
    id: 'scaledown/toolcall:free',
    name: 'ScaleDown Toolcall',
    ctx: 1000000,
    blurb: 'Tuned for precise function calling and agent tool use.',
    tags: ['tools'],
    // The gateway answers HTTP 400 ("requires a non-empty 'tools' array") for
    // any chat request that carries no tools, so this id can only ever answer a
    // request that actually sends tools.
    toolCallOnly: true,
  },
  {
    id: 'stealth/glyph-cluster',
    name: 'Glyph Cluster',
    ctx: 256000,
    blurb: 'Stealth reasoning model — thoughtful, a little slower.',
    tags: ['reasoning'],
  },
  {
    id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    name: 'Nemotron 3 Nano Omni',
    ctx: 256000,
    blurb: 'Small omni-modal reasoning model.',
    tags: ['reasoning'],
  },
  // `meta/muse-ember-1.1:free` used to sit here. The gateway retired the free
  // tier (404 model_not_found; the unsuffixed id answers 401 PAID_MODEL_AUTH_REQUIRED),
  // so it is gone rather than parked: a listed id must be able to answer.
]

for (const m of CURATED_FREE_MODELS) {
  noteModelInfo({ provider: FREE_ONLINE_PROVIDER, model: m.id }, { contextLength: m.ctx })
}

/** Ids that only answer a request carrying a `tools` array. */
export const FREE_TOOL_CALL_ONLY = new Set(
  CURATED_FREE_MODELS.filter((m) => m.toolCallOnly).map((m) => m.id),
)

export const FREE_ONLINE_NOTE =
  'Free online models through the public, keyless Kilo Code gateway — nothing to install, no account or API key. ' +
  'The free lane is shared and rate-limited by the gateway; prompts may be used to improve models. ' +
  'MUGEN never scrapes other apps or borrows their private sessions.'

export function freeBaseUrl() {
  return (process.env.MUGEN_FREE_BASE || FREE_ONLINE_BASE).replace(/\/+$/, '')
}

function curatedModels(liveById = new Map()) {
  return CURATED_FREE_MODELS.map((m) => {
    const live = liveById.get(m.id)
    return {
      id: m.id,
      name: m.name,
      label: m.name,
      contextLength: Number(live?.context_length) || m.ctx,
      blurb: m.blurb,
      tags: m.tags,
      free: true,
      curated: true,
    }
  })
}

function isZeroPriced(m) {
  const p = m?.pricing
  if (!p) return false
  const relevant = [p.prompt, p.completion].filter((v) => v !== undefined)
  return relevant.length > 0 && relevant.every((v) => Number(v) === 0)
}

let cache = null
const CACHE_MS = 5 * 60 * 1000

export function resetFreeModelsCache() {
  cache = null
}

/**
 * List the free online models. Refreshes from the gateway when reachable
 * (5 minute cache) and falls back to the verified curated list when offline.
 */
export async function fetchFreeModels({ refresh = false, timeoutMs = 7000 } = {}) {
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value
  const curated = curatedModels()
  let online = false
  let extras = []
  try {
    const res = await fetch(`${freeBaseUrl()}/models`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
    if (res.ok) {
      const json = await res.json()
      const data = Array.isArray(json?.data) ? json.data : []
      if (data.length) {
        online = true
        for (const m of data) {
          if (typeof m?.id === 'string') noteModelInfo({ provider: FREE_ONLINE_PROVIDER, model: m.id }, describeModel(m))
        }
        const liveById = new Map(data.map((m) => [m.id, m]))
        const merged = curated.map((c) => {
          const live = liveById.get(c.id)
          return live ? { ...c, contextLength: Number(live.context_length) || c.contextLength } : c
        })
        const known = new Set(CURATED_FREE_MODELS.map((m) => m.id))
        const seen = new Set()
        for (const m of data) {
          if (!m || typeof m.id !== 'string') continue
          if (known.has(m.id) || seen.has(m.id)) continue
          if (m.id.startsWith('~')) continue
          const flagged = m.isFree === true || /[:/]free$/i.test(m.id)
          if (!flagged || !isZeroPriced(m)) continue
          // Zero-priced models without a :free marker may still need sign-in; only trust explicit free lanes.
          if (m.isFree !== true && !/[:/]free$/i.test(m.id)) continue
          seen.add(m.id)
          const label = String(m.name || m.id)
            .replace(/\s*\(free\)\s*$/i, '')
            .replace(/^Z\.ai\s*[:—-]\s*/i, '')
            .replace(/^([^:]+):\s*/, '$1 — ')
          extras.push({
            id: m.id,
            name: label,
            label,
            contextLength: Number(m.context_length) || null,
            blurb: String(m.description || '').replace(/\s+/g, ' ').trim().slice(0, 130),
            tags: ['more'],
            free: true,
            curated: false,
          })
          if (extras.length >= 40) break
        }
        const value = {
          provider: FREE_ONLINE_PROVIDER,
          online: true,
          fetchedAt: Date.now(),
          defaultModel: FREE_ONLINE_DEFAULT_MODEL,
          note: FREE_ONLINE_NOTE,
          models: [...merged, ...extras],
        }
        cache = { at: Date.now(), value }
        return value
      }
    }
  } catch {
    // Offline or gateway unreachable — curated list still works.
  }
  const value = {
    provider: FREE_ONLINE_PROVIDER,
    online,
    fetchedAt: Date.now(),
    defaultModel: FREE_ONLINE_DEFAULT_MODEL,
    note: FREE_ONLINE_NOTE,
    models: curated,
  }
  return value
}

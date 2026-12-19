/**
 * Local model engine discovery.
 *
 * Truly unlimited, free, private models come from running the model on your
 * own machine. MUGEN probes the common local servers on localhost so the user
 * can connect one with a single click instead of hunting for ports and URLs.
 * Nothing leaves the machine during discovery.
 */

export const LOCAL_ENGINES = [
  { id: 'ollama', provider: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', nativeTags: 'http://127.0.0.1:11434/api/tags', hint: 'If Ollama is running, just pick a model.' },
  { id: 'lmstudio', provider: 'custom', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', provider: 'custom', label: 'llama.cpp server', baseUrl: 'http://127.0.0.1:8080/v1' },
  { id: 'vllm', provider: 'custom', label: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1' },
  { id: 'jan', provider: 'custom', label: 'Jan', baseUrl: 'http://127.0.0.1:1337/v1' },
  { id: 'gpt4all', provider: 'custom', label: 'GPT4All', baseUrl: 'http://127.0.0.1:4891/v1' },
  { id: 'koboldcpp', provider: 'custom', label: 'KoboldCpp', baseUrl: 'http://127.0.0.1:5001/v1' },
]

function cleanModels(list) {
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const id = typeof raw === 'string' ? raw : raw?.id || raw?.name
    if (!id || typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      contextLength: typeof raw === 'object' ? raw.context_length || raw.contextLength || raw?.details?.context_length || null : null,
    })
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** Probe a single engine. Never throws; resolves null when nothing answers. */
export async function probeEngine(engine, timeoutMs = 900) {
  const signal = () => AbortSignal.timeout(timeoutMs)
  if (engine.nativeTags) {
    try {
      const res = await fetch(engine.nativeTags, { signal: signal() })
      if (res.ok) {
        const json = await res.json()
        return {
          id: engine.id, provider: engine.provider, label: engine.label, baseUrl: engine.baseUrl,
          reachable: true, unlimited: true, models: cleanModels(json.models || []),
        }
      }
    } catch {
      // fall through to the OpenAI-compatible endpoint
    }
  }
  try {
    const res = await fetch(`${engine.baseUrl}/models`, { headers: { Accept: 'application/json' }, signal: signal() })
    if (!res.ok) return null
    const json = await res.json()
    const data = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
    return {
      id: engine.id, provider: engine.provider, label: engine.label, baseUrl: engine.baseUrl,
      reachable: true, unlimited: true, models: cleanModels(data),
    }
  } catch {
    return null
  }
}

/** Probe every known local engine in parallel and return the ones that answer. */
export async function detectLocalEngines({ timeoutMs = 900, engines = LOCAL_ENGINES } = {}) {
  const results = await Promise.all(engines.map((e) => probeEngine(e, timeoutMs)))
  return results.filter(Boolean)
}

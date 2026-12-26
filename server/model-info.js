/**
 * What MUGEN knows about each model: how much text it can take, whether it
 * reads images and which thinking levels it accepts. Filled from the model
 * lists the providers publish and from what they answer.
 */
const known = new Map()

const keyOf = ({ provider, baseUrl, model }) =>
  `${provider}|${provider === 'mugen-free' ? '' : String(baseUrl || '').trim().replace(/\/+$/, '')}|${model}`

export function getModelInfo(route) {
  return known.get(keyOf(route)) || {}
}

export function noteModelInfo(route, facts) {
  const next = { ...getModelInfo(route) }
  for (const [name, value] of Object.entries(facts)) if (value !== undefined) next[name] = value
  known.set(keyOf(route), next)
}

/** Read the facts out of one entry of an OpenAI-compatible model list. */
export function describeModel(raw) {
  const sizes = [
    raw.context_length, raw.contextLength, raw.context_window, raw.max_context_length, raw.max_model_len,
    raw.top_provider?.context_length,
  ].map(Number).filter((n) => Number.isFinite(n) && n > 0)
  const inputs = raw.architecture?.input_modalities
  let efforts
  const variants = Object.values(raw.opencode?.variants || {}).map((v) => v?.reasoning?.effort).filter(Boolean)
  if (variants.length) efforts = variants
  else if (Array.isArray(raw.reasoning?.supported_efforts)) efforts = raw.reasoning.supported_efforts
  else if (Array.isArray(raw.supported_parameters)) {
    // Listed without levels: "high" is accepted wherever reasoning is.
    efforts = raw.supported_parameters.some((p) => p === 'reasoning' || p === 'reasoning_effort') ? ['high'] : []
  }
  return {
    contextLength: sizes.length ? Math.min(...sizes) : undefined,
    images: Array.isArray(inputs) ? inputs.includes('image') : undefined,
    efforts,
  }
}

/** The user's context setting, never more than the model can really take. */
export function contextWindowFor(config) {
  const setting = Number(config.contextWindow) || 1_000_000
  const limit = getModelInfo(config).contextLength
  return limit ? Math.min(setting, limit) : setting
}

const TOO_LONG = /context (?:length|window|size)|maximum context|too many tokens|prompt is too long|input is too long|reduce the length of the messages/i

/** True when a provider refused a request because the chat is too long. */
export function isTooLongError(err) {
  return (err?.status === 400 || err?.status === 413) && TOO_LONG.test(String(err?.message || ''))
}

/** Remember the real limit after such a refusal. `sentTokens` is our own estimate. */
export function noteTooLong(route, err, sentTokens) {
  const stated = Number(/(?:maximum context length|context (?:length|window|size))\D{0,40}?(\d{4,7})/i.exec(String(err?.message || ''))?.[1])
  const sizes = [stated, sentTokens, getModelInfo(route).contextLength].filter((n) => Number.isFinite(n) && n > 0)
  noteModelInfo(route, { contextLength: Math.min(...sizes) })
}

/** Which level to use for High and Max, best match first. */
export const EFFORT_ORDER = {
  high: ['high', 'xhigh', 'max'],
  max: ['max', 'xhigh', 'high'],
}

/** Levels worth trying for High or Max on this route, best first. */
export function effortsFor(level, route) {
  const order = EFFORT_ORDER[level]
  if (!order) return []
  const { efforts } = getModelInfo(route)
  if (efforts) return order.filter((e) => efforts.includes(e)).slice(0, 1)
  // Unlisted: these two document a level above "high"; "high" works elsewhere.
  return level === 'max' && (route.provider === 'openai' || route.provider === 'xai') ? ['xhigh', 'high'] : ['high']
}

const IMAGE_MODELS = /(?:^|\/)(?:gemini-\d|gpt-4o|gpt-4\.1|gpt-[5-9]|claude-|grok-4)|llava|pixtral|vision|[-.\d]vl(?:$|[-:.])/i

/** True when this model reads images: as listed by its provider, else by name. */
export function takesImages(route) {
  return getModelInfo(route).images ?? IMAGE_MODELS.test(String(route.model || ''))
}

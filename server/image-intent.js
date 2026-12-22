/**
 * Detect a plain "make me an image" request in a chat turn.
 *
 * The OpenCode CLI lane runs its own agent with its own image tool, which
 * needs paid OpenCode credentials ("Invalid credential"). MUGEN answers these
 * turns itself with the free keyless generator in image-gen.js instead.
 *
 * Only clear image requests match. Anything that also looks like coding work
 * (a website, component, file edit...) is left to the agent.
 */

const IMAGE_NOUN = /\b(image|images|img|picture|pictures|pic|pics|photo|photos|photograph|portrait|illustration|drawing|painting|wallpaper|artwork|logo|poster|icon|avatar|selfie|sketch|render|tasveer|tasvir|photu|foto)\b/i
const MAKE_VERB = /\b(make|create|generate|gen|draw|paint|render|design|produce|give|show|imagine|bana|banao|banado|bnao|bna|chahiye)\b/i
// "draw a cat" / "paint a sunset" are image requests even without a noun.
const ART_VERB_START = /^\s*(please\s+|pls\s+|can you\s+|could you\s+)?(draw|paint|sketch|illustrate)\b/i
const CODE_HINT = /\b(website|web ?site|web ?page|landing|html|css|jsx|tsx|react|vue|svelte|component|app|application|code|function|script|repo|project|file|folder|directory|readme|button|page|section|navbar|header|footer|hero|src\/|public\/|\.html|\.css|\.js|\.ts|\.py|svg|canvas|ascii|api|endpoint|database|test|bug|fix|refactor|deploy|build|compile)\b/i
const QUESTION_ABOUT = /^\s*(where|why|what|how|did|does|is|was|which|when)\b/i

/**
 * @returns {{ prompt: string } | null} the prompt to send to the generator.
 */
export function detectImageRequest(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim()
  if (!raw || raw.length > 1200) return null
  if (CODE_HINT.test(raw)) return null
  if (QUESTION_ABOUT.test(raw) && !MAKE_VERB.test(raw)) return null
  const asksForImage = (IMAGE_NOUN.test(raw) && MAKE_VERB.test(raw)) || ART_VERB_START.test(raw)
  if (!asksForImage) return null
  return { prompt: cleanImagePrompt(raw) }
}

/** Strip the request wrapper ("please make an image of") and keep the subject. */
export function cleanImagePrompt(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim()
  s = s.replace(/^(hey|hi|ok|okay)[,!\s]+/i, '')
  s = s.replace(/^(please|pls|plz|kindly)\s+/i, '')
  s = s.replace(/^(can|could|would|will)\s+you\s+(please\s+)?/i, '')
  s = s.replace(/^(i\s+(want|need|would like)\s+(you\s+to\s+)?)/i, '')
  s = s.replace(/^(make|create|generate|gen|draw|paint|render|design|produce|give|show|imagine)\s+(me\s+)?/i, '')
  s = s.replace(/^(an?|the|one|some)\s+/i, '')
  s = s.replace(/^(\w+\s+)?(image|picture|pic|photo|photograph|illustration|drawing|painting|wallpaper|artwork|portrait)s?\s+(of|showing|with)\s+/i, (m, adj) => (adj ? adj : ''))
  s = s.replace(/[\s?.!]+$/, '').trim()
  return s || String(text || '').trim()
}

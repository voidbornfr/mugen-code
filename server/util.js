export function truncate(text, max = 20000, { head = 0.65 } = {}) {
  const str = typeof text === 'string' ? text : String(text ?? '')
  if (str.length <= max) return str
  const marker = `\n\n… [truncated ${str.length - max} characters] …\n\n`
  const budget = Math.max(0, max - marker.length)
  const headLen = Math.floor(budget * head)
  const tailLen = budget - headLen
  return str.slice(0, headLen) + marker + (tailLen > 0 ? str.slice(-tailLen) : '')
}

export function approxTokens(text) {
  if (!text) return 0
  return Math.ceil(String(text).length / 4)
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function looksBinary(buf) {
  const len = Math.min(buf.length, 8000)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©',
}

export function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]*);/gi, (m, code) => {
    if (code[0] === '#') {
      const isHex = code[1] === 'x' || code[1] === 'X'
      const n = parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      if (Number.isFinite(n) && n > 0 && n < 0x110000) {
        try { return String.fromCodePoint(n) } catch { return m }
      }
      return m
    }
    const v = ENTITIES[code.toLowerCase()]
    return v !== undefined ? v : m
  })
}

/** Very small dependency-free readability pass for HTML → text. */
export function htmlToText(html) {
  let s = String(html || '')
  const titleMatch = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : ''
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<(script|style|noscript|svg|canvas|template|iframe|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  s = s.replace(/<(br|hr)\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|section|article|header|footer|main|aside|li|ul|ol|h[1-6]|tr|table|blockquote|pre|form)>/gi, '\n')
  s = s.replace(/<(h[1-6])\b[^>]*>/gi, '\n## ')
  s = s.replace(/<li\b[^>]*>/gi, '\n- ')
  s = s.replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text: s }
}

export function parseJsonSafe(text, fallback = null) {
  try { return JSON.parse(text) } catch { return fallback }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

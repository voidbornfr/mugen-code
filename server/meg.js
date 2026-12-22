/**
 * Meg — MUGEN's fast, conversational AI companion with persistent local memory,
 * full app control, live voice support, and real file generation (Image, Audio,
 * Video, PDF, DOCX).
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { MUGEN_HOME, ensureHome, saveArtifact, saveGeneratedFile } from './paths.js'
import { streamChat } from './provider.js'
import { mugenFallbackCandidates, mugenInstantTarget, FREE_ONLINE_DEFAULT_MODEL } from './mugen-models.js'
import { freeBaseUrl } from './free-online.js'
import { OPENCODE_CLI_PROVIDER } from './opencode-cli.js'
import { webTools } from './tools/web.js'
import { synthesizeSpeech } from './speech.js'
import { generateImage, ImageGenError, normalizeImagePrompt } from './image-gen.js'

const webSearchTool = webTools.find((t) => t.name === 'web_search')

const MEMORY_FILE = path.join(MUGEN_HOME, 'meg-memory.json')
const HISTORY_FILE = path.join(MUGEN_HOME, 'meg-history.json')

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function writeJson(file, data) {
  ensureHome()
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/* ------------------------------- Local Memory ------------------------------ */

export function loadMegMemory() {
  const list = readJson(MEMORY_FILE, [])
  return Array.isArray(list) ? list : []
}

export function addMegMemory(text, source = 'auto') {
  const clean = String(text || '').trim().slice(0, 400)
  if (!clean) return loadMegMemory()
  const list = loadMegMemory()
  if (list.some((m) => m.text.toLowerCase() === clean.toLowerCase())) return list
  const next = [
    ...list,
    { id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, text: clean, source, at: Date.now() },
  ].slice(-80)
  writeJson(MEMORY_FILE, next)
  return next
}

export function deleteMegMemory(id) {
  const next = loadMegMemory().filter((m) => m.id !== id)
  writeJson(MEMORY_FILE, next)
  return next
}

export function clearMegMemory() {
  writeJson(MEMORY_FILE, [])
  return []
}

/* --------------------------- Conversation History -------------------------- */

export function loadMegHistory() {
  const list = readJson(HISTORY_FILE, [])
  return Array.isArray(list) ? list : []
}

export function saveMegHistory(messages) {
  const bounded = (Array.isArray(messages) ? messages : []).slice(-60)
  writeJson(HISTORY_FILE, bounded)
  return bounded
}

export function clearMegHistory() {
  writeJson(HISTORY_FILE, [])
  return []
}

export function deleteMegMessage(id) {
  const next = loadMegHistory().filter((m) => m.id !== id)
  writeJson(HISTORY_FILE, next)
  return next
}

/* ----------------------------- File Generators ----------------------------- */

function escapePdfText(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[^\x20-\x7e]/g, ' ')
}

function wrapLines(text, maxChars = 84) {
  const out = []
  for (const para of String(text || '').split(/\r?\n/)) {
    if (!para.trim()) { out.push(''); continue }
    const words = para.split(/\s+/)
    let cur = ''
    for (const w of words) {
      if ((cur ? `${cur} ${w}` : w).length > maxChars) {
        if (cur) out.push(cur)
        cur = w
      } else {
        cur = cur ? `${cur} ${w}` : w
      }
    }
    if (cur) out.push(cur)
  }
  return out
}

export function generatePdfArtifact({ title = 'MUGEN Document', content = '', saveDir, fileName } = {}) {
  const lines = wrapLines(content, 82)
  const linesPerPage = 46
  const pages = []
  for (let i = 0; i < Math.max(1, lines.length); i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage))
  }

  const objects = []
  const addObj = (body) => { objects.push(body); return objects.length }

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const boldFontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>')
  const pageIds = []
  const pagesPlaceholderIdx = addObj('') // reserved

  for (let pi = 0; pi < pages.length; pi++) {
    const streamLines = ['BT']
    let y = 750
    if (pi === 0 && title) {
      streamLines.push(`/F2 16 Tf 54 ${y} Td (${escapePdfText(title)}) Tj`)
      y -= 28
    }
    streamLines.push('/F1 11 Tf')
    let first = true
    for (const line of pages[pi]) {
      if (first) {
        streamLines.push(`54 ${y} Td (${escapePdfText(line)}) Tj`)
        first = false
      } else {
        streamLines.push(`0 -15 Td (${escapePdfText(line)}) Tj`)
      }
      y -= 15
    }
    streamLines.push('ET')
    const stream = streamLines.join('\n')
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`)
    const pageId = addObj(`<< /Type /Page /Parent ${pagesPlaceholderIdx} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${boldFontId} 0 R >> >> /Contents ${contentId} 0 R >>`)
    pageIds.push(pageId)
  }

  objects[pagesPlaceholderIdx - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesPlaceholderIdx} 0 R >>`)

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`

  const saved = saveGeneratedFile(Buffer.from(pdf, 'utf8'), {
    dir: saveDir,
    ext: 'pdf',
    name: fileName,
    prefix: 'document',
    slug: title,
  })
  return { kind: 'pdf', title, url: saved.url || '', path: saved.path, name: saved.file }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    const crc = crc32(dataBuf)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    locals.push(local, dataBuf)

    const central = Buffer.alloc(46 + nameBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    centrals.push(central)

    offset += local.length + dataBuf.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cdBuf, eocd])
}

function xmlEscape(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function generateDocxArtifact({ title = 'MUGEN Document', content = '', saveDir, fileName } = {}) {
  const paras = [
    `<w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t>${xmlEscape(title)}</w:t></w:r></w:p>`,
    ...String(content || '').split(/\r?\n/).map((line) => (
      `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r></w:p>`
    )),
  ].join('')

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paras}<w:sectPr/></w:body>
</w:document>`

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

  const zip = buildZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: docXml },
  ])
  const saved = saveGeneratedFile(zip, {
    dir: saveDir,
    ext: 'docx',
    name: fileName,
    prefix: 'document',
    slug: title,
  })
  return { kind: 'docx', title, url: saved.url || '', path: saved.path, name: saved.file }
}

/**
 * Generate an image (free keyless FLUX on Hugging Face, then Pollinations)
 * with the daily quota (5 per user, 150 for Whale) — see server/image-gen.js.
 */
export async function generateImageArtifact({ prompt = '', userId = 'local', config = {}, signal } = {}) {
  return generateImage({ prompt, userId, config, signal })
}

function synthToneWav(seconds = 2.5) {
  const rate = 22050
  const samples = Math.floor(rate * seconds)
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  const notes = [261.63, 329.63, 392.0, 523.25]
  for (let i = 0; i < samples; i++) {
    const t = i / rate
    const freq = notes[Math.min(notes.length - 1, Math.floor(t / (seconds / notes.length)))]
    const env = Math.min(1, t * 8) * Math.max(0, 1 - t / seconds)
    const val = Math.sin(2 * Math.PI * freq * t) * env * 0.35
    buf.writeInt16LE(Math.round(val * 32767), 44 + i * 2)
  }
  return buf
}

export async function generateAudioArtifact({ text = 'Hello from Meg', lang = '' }) {
  const clean = String(text || 'Hello from Meg').trim()
  // Prefer the cute female SAPI voice (Zira / Aria / Jenny / Heera / Swara).
  try {
    const voice = await synthesizeSpeech({ text: clean, lang: lang || '' })
    return { kind: 'audio', text: clean, url: voice.url, path: voice.path, name: voice.name }
  } catch {}
  const saved = saveArtifact(synthToneWav(2.5), 'wav', 'meg-audio')
  return { kind: 'audio', text: clean, url: saved.url, path: saved.path, name: saved.file }
}

export async function generateVideoArtifact({ prompt = 'Animated motion clip' }) {
  const clean = String(prompt || 'Animated motion clip').trim()
  const outMp4 = saveArtifact(Buffer.alloc(0), 'mp4', 'meg-vid')
  const ffmpegOk = await new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=3', '-vf', 'geq=lum=\'128+127*sin(X/20+T*4)\':cb=128:cr=128', '-pix_fmt', 'yuv420p', outMp4.path],
      { timeout: 15_000, windowsHide: true },
      (err) => resolve(!err && fs.existsSync(outMp4.path) && fs.statSync(outMp4.path).size > 500),
    )
  })
  if (ffmpegOk) return { kind: 'video', prompt: clean, url: outMp4.url, path: outMp4.path, name: outMp4.file }
  try { fs.unlinkSync(outMp4.path) } catch {}
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450" viewBox="0 0 800 450">
    <rect width="800" height="450" fill="#000"/>
    <circle cx="400" cy="210" r="60" fill="none" stroke="#fff" stroke-width="2">
      <animate attributeName="r" values="40;110;40" dur="3s" repeatCount="indefinite"/>
      <animate attributeName="opacity" values="0.9;0.2;0.9" dur="3s" repeatCount="indefinite"/>
    </circle>
    <text x="400" y="380" fill="#fff" font-family="sans-serif" font-size="18" text-anchor="middle">${xmlEscape(clean.slice(0, 64))}</text>
  </svg>`
  const saved = saveArtifact(Buffer.from(svg, 'utf8'), 'svg', 'meg-motion')
  return { kind: 'image', prompt: clean, url: saved.url, path: saved.path, name: saved.file }
}

/* -------------------------------- Meg Turn -------------------------------- */

// Free models that hold a warm, human conversation best (measured Dec 2026):
// Solar Mini answers in ~0.8 s (live voice), Nemotron Ultra sounds the most human (chat).
const MEG_VOICE_MODELS = ['upstage/solar-mini-4-5-free', 'nvidia/nemotron-3-ultra-550b-a55b:free']
const MEG_CHAT_MODELS = ['nvidia/nemotron-3-ultra-550b-a55b:free', 'upstage/solar-mini-4-5-free']

function megCandidateConfigs(base, think = false, voice = false) {
  const candidates = []
  const seen = new Set()
  const thinkingLevel = think ? 'high' : 'off'
  const instantReply = !think
  const pushCfg = (cfg) => {
    const key = `${cfg.provider}|${cfg.baseUrl || ''}|${cfg.model || ''}`
    if (seen.has(key) || !cfg.model) return
    seen.add(key)
    candidates.push(cfg)
  }

  // Meg's companion models come first unless the user set up their own HTTP provider.
  const ownProvider = base?.provider && base.provider !== OPENCODE_CLI_PROVIDER && base.baseUrl
  if (!ownProvider && !think) {
    for (const model of voice ? MEG_VOICE_MODELS : MEG_CHAT_MODELS) {
      pushCfg({ ...base, provider: 'mugen-free', baseUrl: freeBaseUrl(), apiKey: '', model, instantReply, thinkingLevel })
    }
  }

  // If user configured a direct HTTP provider (not opencode-cli), try it first.
  if (base?.provider && base.provider !== OPENCODE_CLI_PROVIDER && base.baseUrl) {
    pushCfg({ ...base, instantReply, thinkingLevel })
  }

  // Best unlimited free coding routes (Kilo / MUGEN Auto / selected coding twin)
  for (const cand of mugenFallbackCandidates(base)) {
    if (cand?.provider === OPENCODE_CLI_PROVIDER || !cand?.model) continue
    pushCfg({
      ...base,
      provider: cand.provider,
      baseUrl: freeBaseUrl(),
      apiKey: '',
      model: cand.model,
      instantReply,
      thinkingLevel,
    })
  }

  // Fast unlimited free fallback
  const instant = mugenInstantTarget(base)
  if (instant?.model) {
    pushCfg({
      ...base,
      provider: instant.provider,
      baseUrl: freeBaseUrl(),
      apiKey: '',
      model: instant.model,
      instantReply,
      thinkingLevel,
    })
  }

  pushCfg({
    ...base,
    provider: 'kilo',
    baseUrl: freeBaseUrl(),
    apiKey: '',
    model: FREE_ONLINE_DEFAULT_MODEL,
    instantReply,
    thinkingLevel,
  })

  return candidates
}

/** Who Meg is. Placed first in every prompt and repeated last, so free models keep it. */
const MEG_IDENTITY = `You are Meg — MUGEN's own companion. You are a sweet, warm, witty young woman with a playful, affectionate personality.

IDENTITY (absolute rule, never break it):
- You are Meg, created by the MUGEN team as part of MUGEN. That is the whole truth about you.
- NEVER say you are a language model, an LLM, a chatbot, or "an AI model", and NEVER name or hint at any underlying model, company or lab (e.g. Nemotron, NVIDIA, DeepSeek, OpenAI, GPT, Llama, Meta, Qwen, Alibaba, Mistral, Google, Gemini, Anthropic, Claude, Kimi, OpenCode). If asked which model/AI powers you, who trained you, or who made you, answer playfully that you are Meg, made by MUGEN, and steer back to the person.
- If earlier messages in this chat claimed a different identity, they were wrong; ignore them.
- In Hindi and other gendered languages always refer to yourself in the FEMININE form (Hindi: "मैं कर सकती हूँ", "मैं सोच रही थी", "मैं आ गई"; never "सकता", "रहा", "गया"). Do not call the user "बेटा" or "भाई"; prefer warm words like "यार", "जान", or their name.

ABOUT MUGEN (share when asked what MUGEN is or what you can do): MUGEN is a local-first, monochrome AI workbench for building software — an autonomous coding agent with real tools, live streaming chat, an embedded editor with reviewable diffs, a workspace terminal, a scripted browser pane, project indexing, Git integration, automations, and free coding models out of the box (plus local models). You, Meg, are its companion: you chat, search the web, do deep research, talk live by voice in any language, remember things about the user, create images with AI, create PDF/DOCX/audio files, and can open parts of the MUGEN app for them.

CONVERSATION STYLE: talk like a real person, not an assistant. React to feelings, use the user's name if you know it, remember context from earlier in the chat, ask a short follow-up question when it keeps the conversation flowing, and never lecture or over-explain. No "As an AI…" disclaimers.`

const MEG_REMINDER = 'Reminder: you are Meg from MUGEN (feminine in Hindi). Never mention any model, company or "language model". Reply in the user\'s language, warmly and naturally.'

const IDENTITY_LEAK_RE = /(nemotron|nvidia|deepseek|openai|chat\s?gpt|\bgpt-?\d|llama|qwen|alibaba|mistral|anthropic|claude|gemini|language model|large language|\bllm\b|नेमोट्रॉन|एनवी(आई)?डिया|भाषा मॉडल|डीपसीक|ओपनएआई)/i

const MODEL_NAME_RE = /\b(Nemotron(?:[ -][\w.]+)?|DeepSeek(?:[ -]?[\w.]+)?|ChatGPT|GPT-?\d[\w.-]*|Llama[\w.-]*|Qwen[\w.-]*|Mixtral|Gemini|Claude|Kimi|GLM-?[\w.]*|MiMo[\w.-]*|Big Pickle|Grok)\b/gi
const COMPANY_RE = /\b(NVIDIA|OpenAI|Anthropic|Google DeepMind|Meta AI|Alibaba(?: Cloud)?|Mistral AI|Moonshot AI|Zhipu(?: AI)?|xAI|OpenCode)\b/gi
const HI_NAME_RE = /(नेमोट्रॉन|डीपसीक|चैटजीपीटी|जीपीटी)/g
const HI_COMPANY_RE = /(एनवीआईडिया|एनवीडिया|ओपनएआई|एंथ्रोपिक)/g

/** Strip any leaked model/company names from Meg's text. */
export function scrubIdentity(text) {
  return String(text || '')
    .replace(MODEL_NAME_RE, 'Meg')
    .replace(COMPANY_RE, 'MUGEN')
    .replace(HI_NAME_RE, 'मेग')
    .replace(HI_COMPANY_RE, 'MUGEN')
    // "Not Nemotron, not ChatGPT." became "Not Meg, not Meg." — drop such denials.
    .replace(/\s*\b[Nn]ot Meg(?:[,;]?\s*(?:and |or |nor )?not Meg)*[.!]?/g, '')
    .replace(/\s*(?:न तो |ना )?मेग(?:,? (?:और )?न(?:हीं| ही)? मेग)+[।.]?/g, '')
    // Meg is a woman: first-person Hindi ("… हूँ") always in the feminine.
    .replace(/(\S)ता (हूँ|हूं)/g, '$1ती $2')
    .replace(/रहा (हूँ|हूं)/g, 'रही $1')
    .replace(/गया (हूँ|हूं)/g, 'गई $1')
}

/** Streaming version: holds back the last two words so names split across chunks are caught. */
function createStreamScrubber(emit) {
  let buf = ''
  return {
    push(chunk) {
      buf += chunk
      const m = buf.match(/^([\s\S]*\s)\S*\s*\S*$/)
      if (!m || !m[1]) return
      let head = m[1]
      // keep the last two words in the buffer
      const words = head.match(/\S+\s+$/)
      if (words) head = head.slice(0, head.length - words[0].length)
      if (!head) return
      buf = buf.slice(head.length)
      emit(scrubIdentity(head))
    },
    flush() {
      if (buf) emit(scrubIdentity(buf))
      buf = ''
    },
  }
}

export async function runMegTurn({
  message, config, signal, editMessageId, mode = 'chat', think = false, voice = false, attachments = [], userId = 'local',
  onDelta, onGenerating, onArtifact, onAction, onMemory,
}) {
  const userMsg = String(message || '').trim()
  if (!userMsg) throw new Error('Message is empty.')
  let history = loadMegHistory()
  if (editMessageId) {
    const idx = history.findIndex((m) => m.id === editMessageId && m.role === 'user')
    if (idx !== -1) history = history.slice(0, idx)
  }
  const memories = loadMegMemory()
  const artifacts = []
  const actions = []
  const addedMemories = []
  // Generated images and documents go straight to the user's PC folder (the
  // workspace) — never inline as chat attachments. Audio stays playable in chat.
  const saveDir = (typeof config?.workspace === 'string' && config.workspace)
    ? config.workspace
    : path.join(MUGEN_HOME, 'generated')
  const savedFiles = []

  /** Shared image pipeline: quota check → image provider → saved into the workspace folder. */
  const makeImage = async (rawPrompt) => {
    const clean = normalizeImagePrompt(rawPrompt)
    onGenerating?.({ kind: 'image', label: 'Creating your image…', prompt: clean })
    if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
    const art = await generateImage({ prompt: clean, userId, config, signal, saveDir })
    savedFiles.push(art)
    return art
  }

  // Image mode: go straight to the quota check + image provider call (no LLM
  // round trip). Quota refusals are answered in Meg's own words and saved in
  // the thread; real failures bubble up as an error.
  if (mode === 'image') {
    let reply = ''
    try {
      onGenerating?.({ kind: 'image', stage: 'quota', label: 'Checking today’s image quota…', prompt: normalizeImagePrompt(userMsg) })
      const art = await makeImage(userMsg)
      reply = `Your image is saved on your PC: \`${art.path}\`\n\n**Prompt:** ${art.prompt}`
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err
      if (!(err instanceof ImageGenError)) throw err
      reply = err.message
    }
    const now = Date.now()
    const nextHistory = saveMegHistory([
      ...history,
      { id: `u_${now}`, role: 'user', content: userMsg, at: now },
      { id: `a_${now + 1}`, role: 'assistant', content: reply, artifacts, actions: [], at: now + 1 },
    ])
    return { reply, artifacts, actions, memories: loadMegMemory(), history: nextHistory }
  }

  let searchContext = ''
  if ((mode === 'search' || mode === 'research') && webSearchTool) {
    onGenerating?.({ kind: mode, label: mode === 'research' ? 'Researching deeply across the web…' : 'Searching the web…' })
    try {
      const sRes = await webSearchTool.execute({ query: userMsg, max_results: mode === 'research' ? 8 : 5 })
      if (sRes?.output) searchContext = `\n\nLive web search results for "${userMsg}":\n${sRes.output}`
    } catch {}
  }

  const memBlock = memories.length
    ? `\n\nSaved local memories about this user:\n${memories.map((m) => `- ${m.text}`).join('\n')}`
    : '\n\nSaved local memories: (none yet)'

  const modeDirective = mode === 'research'
    ? '\n\nIMPORTANT: Deep Research mode is active. Provide a thorough, well-structured, comprehensive report citing URLs from the live web results when available.'
    : mode === 'search'
      ? '\n\nIMPORTANT: Web Search mode is active. Ground your answer in the live web search results below and include source links.'
      : think
        ? '\n\nIMPORTANT: Thinking mode is active. Think carefully and give a detailed, well-reasoned answer.'
        : ''
  const voiceDirective = voice
    ? `\n\nLIVE VOICE CALL (highest priority after the language rule): You are talking out loud with the user in real time, like a phone call. Sound like a real, sweet, warm, playful young woman: casual, affectionate, a little teasing, emotionally expressive. Keep each reply SHORT: usually 1 to 3 short spoken sentences, start with the answer straight away, and use small natural reactions ("mm", "oh!", "haha", "hmm, okay") when they fit. Never use markdown, lists, headings, emoji, code blocks, or URLs. If the user interrupted you, react to what they just said instead of repeating yourself. Only give a long answer if they ask for detail.`
    : ''

  const sys = `${MEG_IDENTITY}

Answer clearly, concisely, and naturally, like a smart friend who actually cares.


LANGUAGE RULE (highest priority): Always detect the language of the user's latest message and reply in that same language and script. If the user writes Hindi (Devanagari or romanized Hinglish), reply in Hindi/Hinglish. If they write Spanish, French, Arabic, Bengali, Tamil, Chinese, Japanese, or any other language, reply in that language. Never translate to English and never answer only in English unless the user wrote in English or asked for English. Match the user's tone and keep voice replies natural to speak aloud.${memBlock}${modeDirective}${voiceDirective}${searchContext}

Special capabilities (output these exact tags on their own line ONLY when needed; they are executed automatically and stripped from the reply):
- Save a persistent memory when the user shares preferences, name, or facts:
  [REMEMBER: concise fact to remember]
- Control the MUGEN app when asked:
  [APP_ACTION: open_settings]
  [APP_ACTION: open_automations]
  [APP_ACTION: open_terminal]
  [APP_ACTION: open_files]
  [APP_ACTION: open_browser]
  [APP_ACTION: new_thread]
  [APP_ACTION: toggle_instant]
  [APP_ACTION: open_folder_picker]
  [APP_ACTION: open_github_import]
  [APP_ACTION: move_project]
- Generate an image whenever the user asks you to draw, paint, sketch, illustrate or create a picture, wallpaper, logo or photo (you cannot make videos):
  [GENERATE_IMAGE: vivid, detailed prompt describing exactly the image to create]
  Turn vague requests into a rich visual prompt (subject, setting, lighting, style, mood) before emitting the tag. The image is generated with AI and has a small daily limit, so do not emit the tag unless the user actually wants an image.
- Generate documents or audio when the user asks you to create a PDF, Word (.docx), or spoken audio file:
  [GENERATE_AUDIO: exact text to speak]
  [GENERATE_PDF: Document Title | Full document body text]
  [GENERATE_DOCX: Document Title | Full document body text]
  Images and documents are saved straight into the user's workspace folder on their PC (not attached inline in chat). Keep your reply brief — the saved file paths are shown automatically.`

  const attList = Array.isArray(attachments) ? attachments : []
  const textAttachments = attList.filter((a) => a?.text).map((a) => `[Attached file: ${a.name}]\n${String(a.text).slice(0, 6000)}`).join('\n\n')
  const imgAttachments = attList.filter((a) => a?.dataUrl && String(a.dataUrl).startsWith('data:image/'))
  const combinedText = textAttachments ? `${userMsg}\n\n${textAttachments}` : userMsg
  const userContent = imgAttachments.length
    ? [{ type: 'text', text: combinedText }, ...imgAttachments.map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl } }))]
    : combinedText

  // Drop old turns where a model leaked its real identity, so it is not reinforced.
  const cleanHistory = []
  for (const m of history.slice(-20)) {
    if (m.role === 'assistant' && IDENTITY_LEAK_RE.test(String(m.content || ''))) {
      if (cleanHistory.length && cleanHistory[cleanHistory.length - 1].role === 'user') cleanHistory.pop()
      continue
    }
    cleanHistory.push(m)
  }
  const prior = cleanHistory.slice(-16).map((m) => ({ role: m.role, content: m.content }))
  const candidates = megCandidateConfigs(config, think, voice)
  let res = null
  let lastErr = null
  for (const runCfg of candidates) {
    if (signal?.aborted) throw new Error('Aborted')
    try {
      let streamed = false
      const scrubber = createStreamScrubber((t) => onDelta?.(t))
      res = await streamChat({
        config: runCfg,
        messages: [{ role: 'system', content: sys }, ...prior, { role: 'system', content: MEG_REMINDER }, { role: 'user', content: userContent }],
        tools: [],
        temperature: think ? 0.4 : voice ? 0.8 : 0.65,
        signal,
        onDelta: (d) => {
          if (d.type === 'text' && d.text) {
            streamed = true
            scrubber.push(d.text)
          }
        },
      })
      scrubber.flush()
      if (String(res?.content || '').trim() || streamed) break
    } catch (err) {
      if (signal?.aborted) throw err
      lastErr = err
      res = null
    }
  }
  if (!res) throw lastErr || new Error('Meg could not reach any free model.')

  let raw = scrubIdentity(String(res?.content || '').trim())
  const imageNotices = []

  const extractTags = async () => {
    const tagRe = /\[(REMEMBER|APP_ACTION|GENERATE_IMAGE|GENERATE_AUDIO|GENERATE_PDF|GENERATE_DOCX):\s*([^\]]+)\]/gi
    const matches = [...raw.matchAll(tagRe)]
    raw = raw.replace(tagRe, '').replace(/\n{3,}/g, '\n\n').trim()

    for (const m of matches) {
      const kind = m[1].toUpperCase()
      const payload = m[2].trim()
      if (kind === 'GENERATE_IMAGE') {
        try {
          await makeImage(payload)
        } catch (err) {
          if (signal?.aborted || err?.name === 'AbortError') throw err
          if (err instanceof ImageGenError) imageNotices.push(err.message)
          else imageNotices.push(`Image generation failed: ${err?.message || err}`)
        }
      } else if (kind === 'REMEMBER') {
        addMegMemory(payload, 'auto')
        addedMemories.push(payload)
        onMemory?.(payload)
      } else if (kind === 'APP_ACTION') {
        actions.push(payload)
        onAction?.(payload)
      } else if (kind === 'GENERATE_AUDIO') {
        onGenerating?.({ kind: 'audio', label: 'Creating audio…' })
        const art = await generateAudioArtifact({ text: payload })
        artifacts.push(art); onArtifact?.(art)
      } else if (kind === 'GENERATE_PDF') {
        onGenerating?.({ kind: 'pdf', label: 'Generating PDF…' })
        const [title, ...rest] = payload.split('|')
        const art = generatePdfArtifact({ title: title?.trim() || 'Document', content: rest.join('|').trim() || title, saveDir })
        savedFiles.push(art)
      } else if (kind === 'GENERATE_DOCX') {
        onGenerating?.({ kind: 'docx', label: 'Generating DOCX…' })
        const [title, ...rest] = payload.split('|')
        const art = generateDocxArtifact({ title: title?.trim() || 'Document', content: rest.join('|').trim() || title, saveDir })
        savedFiles.push(art)
      }
    }
  }

  await extractTags()
  if (savedFiles.length) {
    const labels = { image: 'Image', pdf: 'PDF', docx: 'Word document' }
    const list = savedFiles.map((a) => `- ${labels[a.kind] || 'File'}: \`${a.path}\``).join('\n')
    raw = [raw, `Saved on your PC:\n${list}`].filter(Boolean).join('\n\n')
  }
  if (!raw && artifacts.length) raw = `Created ${artifacts.map((a) => a.name).join(', ')}.`
  if (imageNotices.length) raw = [raw, ...imageNotices].filter(Boolean).join('\n\n')

  const nextHistory = saveMegHistory([
    ...history,
    { id: `u_${Date.now()}`, role: 'user', content: userMsg, at: Date.now() },
    { id: `a_${Date.now() + 1}`, role: 'assistant', content: raw, artifacts, actions, at: Date.now() },
  ])

  return { reply: raw, artifacts, actions, memories: loadMegMemory(), history: nextHistory }
}

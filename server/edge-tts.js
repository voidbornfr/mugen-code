/**
 * Neural speech through the Microsoft Edge read-aloud service (no API key).
 * Gives Meg a soft, cute female voice: Ana for English, Swara for Hindi,
 * Maisie for British English, and a sweet female voice for other languages.
 */
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'

// [language pattern, voice, pitch, rate] — first match wins.
const VOICES = [
  { match: /^(en-us|en-ca)/i, voice: 'en-US-AnaNeural', pitch: '+5Hz', rate: 0.04 },
  { match: /^(en-gb|en-au|en-nz)/i, voice: 'en-GB-MaisieNeural', pitch: '+4Hz', rate: 0.03 },
  { match: /^en-in/i, voice: 'en-IN-NeerjaNeural', pitch: '+8Hz', rate: 0.04 },
  { match: /^(hi|hi-in|hinglish)/i, voice: 'hi-IN-SwaraNeural', pitch: '+8Hz', rate: 0.02 },
  { match: /^bn/i, voice: 'bn-IN-TanishaaNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^ta/i, voice: 'ta-IN-PallaviNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^te/i, voice: 'te-IN-ShrutiNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^mr/i, voice: 'mr-IN-AarohiNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^ur/i, voice: 'ur-PK-UzmaNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^es/i, voice: 'es-ES-ElviraNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^fr/i, voice: 'fr-FR-DeniseNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^de/i, voice: 'de-DE-KatjaNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^ar/i, voice: 'ar-SA-ZariyahNeural', pitch: '+4Hz', rate: 0.02 },
  { match: /^zh/i, voice: 'zh-CN-XiaoxiaoNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^ja/i, voice: 'ja-JP-NanamiNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^pt/i, voice: 'pt-BR-FranciscaNeural', pitch: '+6Hz', rate: 0.02 },
  { match: /^ru/i, voice: 'ru-RU-SvetlanaNeural', pitch: '+6Hz', rate: 0.02 },
]

/**
 * Meg's live-call voices: a soft, sweet, natural female voice per language, so
 * Hindi sounds natively Hindi and English sounds natively English. Slightly
 * lower rate and a little lift in pitch make her sound warmer and cuter.
 */
export const MEG_LIVE_VOICE = { voice: 'en-US-AvaMultilingualNeural', pitch: '+4%', rate: '-6%' }
const MEG_HINDI_VOICE = { voice: 'hi-IN-SwaraNeural', pitch: '+7%', rate: '-4%' }
const MEG_HINGLISH_VOICE = { voice: 'en-IN-NeerjaExpressiveNeural', pitch: '+5%', rate: '-5%' }
const HINGLISH_WORDS = /\b(hai|hain|kya|nahi|nahin|mujhe|tum|tumhe|aap|kaise|kaisi|kyun|haan|accha|acha|theek|yaar|matlab|bolo|batao|karo|raha|rahi|hoon|mera|meri|tera|teri|kuch|bahut|abhi|chalo|suno|dekho|pyaar|jaan|tumhara|tumhari)\b/gi

/** The best live voice for this exact piece of text. */
export function pickLiveVoice(text = '') {
  const s = String(text || '')
  const lang = detectTextLang(s)
  if (lang === 'hi-IN') return MEG_HINDI_VOICE
  if (lang !== 'en-US') return { ...pickNeuralVoice(lang), pitch: '+5%', rate: '-4%' }
  const words = Math.max(1, s.split(/\s+/).length)
  if ((s.match(HINGLISH_WORDS)?.length || 0) / words >= 0.15) return MEG_HINGLISH_VOICE
  return MEG_LIVE_VOICE
}

/** Best-guess BCP-47 language from the script/words of a piece of text. */
export function detectTextLang(text = '') {
  const s = String(text || '')
  if (/[ऀ-ॿ]/.test(s)) return 'hi-IN'
  if (/[ঀ-৿]/.test(s)) return 'bn-IN'
  if (/[஀-௿]/.test(s)) return 'ta-IN'
  if (/[ఀ-౿]/.test(s)) return 'te-IN'
  if (/[؀-ۿ]/.test(s)) return /[ٹڈڑںھہے]/.test(s) ? 'ur-PK' : 'ar-SA'
  if (/[぀-ヿ]/.test(s)) return 'ja-JP'
  if (/[一-鿿]/.test(s)) return 'zh-CN'
  if (/[가-힯]/.test(s)) return 'ko-KR'
  if (/[Ѐ-ӿ]/.test(s)) return 'ru-RU'
  return 'en-US'
}

/**
 * Stream MP3 audio for `text` straight into a writable (an HTTP response), so
 * playback starts while the rest is still being synthesized.
 */
export async function streamNeural({ text, lang = '', voice, out, timeoutMs = 20_000 }) {
  const clean = String(text || '').trim()
  if (!clean) throw new Error('No text to speak.')
  if (!voice) voice = pickLiveVoice(clean)
  const attempt = async (pick) => {
    const tts = new MsEdgeTTS({ connectionTimeoutMs: 8_000, synthesisTimeoutMs: timeoutMs })
    let wrote = 0
    try {
      await tts.setMetadata(pick.voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
      const result = tts.toStream(clean, { rate: pick.rate, pitch: pick.pitch })
      const stream = result?.audioStream || result
      await new Promise((resolve, reject) => {
        let settled = false
        const finish = (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (err) reject(err)
          else resolve()
        }
        const timer = setTimeout(() => finish(new Error('Neural voice timed out.')), timeoutMs)
        stream.on('data', (c) => { wrote += c.length; out.write(c) })
        stream.on('end', () => finish())
        stream.on('close', () => finish())
        stream.on('error', (err) => finish(err))
        out.on?.('close', () => finish())
      })
    } finally {
      try { tts.close() } catch {}
    }
    return wrote
  }
  let wrote = 0
  try { wrote = await attempt(voice) } catch {}
  // Fall back to a language-specific voice only if nothing was sent yet.
  if (wrote < 200) wrote = await attempt(pickNeuralVoice(lang || detectTextLang(clean)))
  if (wrote < 200) throw new Error('Neural voice returned no audio.')
  return wrote
}

export function pickNeuralVoice(lang = 'en-US') {
  const code = String(lang || 'en-US').trim().toLowerCase()
  if (code === 'hinglish') return { voice: 'hi-IN-SwaraNeural', pitch: '+8Hz', rate: 0.02 }
  return VOICES.find((v) => v.match.test(code)) || VOICES[0]
}

/**
 * Synthesize text to an MP3 buffer with a cute female Edge neural voice.
 * Returns { audio, voice } or throws when the service is unreachable.
 */
export async function synthesizeNeural({ text, lang = 'en-US', timeoutMs = 20_000 } = {}) {
  const clean = String(text || '').trim()
  if (!clean) throw new Error('No text to speak.')
  try {
    return await synthesizeWith(clean, pickLiveVoice(clean), timeoutMs)
  } catch {
    return synthesizeWith(clean, pickNeuralVoice(lang), timeoutMs)
  }
}

async function synthesizeWith(clean, pick, timeoutMs) {
  const tts = new MsEdgeTTS({
    connectionTimeoutMs: Math.min(12_000, timeoutMs),
    synthesisTimeoutMs: timeoutMs,
  })
  try {
    await tts.setMetadata(pick.voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
    const out = tts.toStream(clean, { rate: pick.rate, pitch: pick.pitch })
    const stream = out?.audioStream || out
    const chunks = await new Promise((resolve, reject) => {
      const parts = []
      let settled = false
      const finish = (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(Buffer.concat(parts))
      }
      const timer = setTimeout(() => finish(new Error('Neural voice timed out.')), timeoutMs)
      stream.on('data', (c) => parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
      stream.on('end', () => finish())
      stream.on('close', () => finish())
      stream.on('error', (err) => finish(new Error(`Neural voice failed: ${err?.message || err}`)))
    })
    if (!chunks || chunks.length < 500) throw new Error('Neural voice returned no audio.')
    return { audio: chunks, voice: pick.voice }
  } finally {
    try { tts.close() } catch {}
  }
}

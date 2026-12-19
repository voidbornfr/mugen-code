/**
 * Real human voice for Meg through ElevenLabs (optional, needs the user's own
 * API key; the free plan works). Streams MP3 so Meg starts talking at once.
 * When no key is set, or ElevenLabs fails, callers fall back to Edge voices.
 */
import fs from 'node:fs'
import path from 'node:path'
import { MUGEN_HOME, ensureHome } from './paths.js'

const FILE = path.join(MUGEN_HOME, 'meg-voice.json')
const API = 'https://api.elevenlabs.io/v1'

/** Young, warm, playful female voice from the ElevenLabs premade library. */
export const DEFAULT_ELEVEN_VOICE = { id: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica' }

export function loadVoiceSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    return {
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
      voiceId: typeof raw.voiceId === 'string' && raw.voiceId.trim() ? raw.voiceId.trim() : DEFAULT_ELEVEN_VOICE.id,
      voiceName: typeof raw.voiceName === 'string' && raw.voiceName ? raw.voiceName : DEFAULT_ELEVEN_VOICE.name,
    }
  } catch {
    return { apiKey: '', voiceId: DEFAULT_ELEVEN_VOICE.id, voiceName: DEFAULT_ELEVEN_VOICE.name }
  }
}

export function saveVoiceSettings(patch = {}) {
  ensureHome()
  const cur = loadVoiceSettings()
  const next = { ...cur }
  if (patch.apiKey === null || patch.apiKey === '') next.apiKey = ''
  else if (typeof patch.apiKey === 'string' && !patch.apiKey.includes('•')) next.apiKey = patch.apiKey.trim()
  if (typeof patch.voiceId === 'string' && patch.voiceId.trim()) next.voiceId = patch.voiceId.trim()
  if (typeof patch.voiceName === 'string') next.voiceName = patch.voiceName.trim().slice(0, 80)
  fs.writeFileSync(FILE, JSON.stringify(next, null, 2))
  return next
}

/** What the UI may see: never the key itself. */
export function publicVoiceSettings(s = loadVoiceSettings()) {
  return {
    engine: s.apiKey ? 'elevenlabs' : 'edge',
    hasKey: Boolean(s.apiKey),
    keyHint: s.apiKey ? `••••${s.apiKey.slice(-4)}` : '',
    voiceId: s.voiceId,
    voiceName: s.voiceName,
  }
}

/** Voices in the user's ElevenLabs account (premade + added from the library). */
export async function listElevenVoices(apiKey = loadVoiceSettings().apiKey) {
  if (!apiKey) throw Object.assign(new Error('Add an ElevenLabs API key first.'), { status: 400 })
  const res = await fetch(`${API}/voices`, { headers: { 'xi-api-key': apiKey } })
  if (!res.ok) {
    const msg = res.status === 401 ? 'That ElevenLabs API key was rejected.' : `ElevenLabs error ${res.status}.`
    throw Object.assign(new Error(msg), { status: res.status === 401 ? 401 : 502 })
  }
  const data = await res.json()
  return (data.voices || []).map((v) => ({
    id: v.voice_id,
    name: v.name,
    gender: v.labels?.gender || '',
    accent: v.labels?.accent || '',
    description: v.labels?.description || v.labels?.descriptive || '',
    preview: v.preview_url || '',
  }))
}

/**
 * Stream speech for `text` into `out`. Throws before writing anything if
 * ElevenLabs refuses (bad key, quota used up), so the caller can fall back.
 */
export async function streamEleven({ text, out, lang = '', settings = loadVoiceSettings(), signal }) {
  if (!settings.apiKey) throw new Error('No ElevenLabs key.')
  const body = {
    text,
    model_id: 'eleven_flash_v2_5',
    voice_settings: { stability: 0.38, similarity_boost: 0.85, style: 0.4, use_speaker_boost: true, speed: 0.97 },
  }
  const code = String(lang || '').slice(0, 2).toLowerCase()
  if (code && code !== 'en') body.language_code = code
  const res = await fetch(
    `${API}/text-to-speech/${encodeURIComponent(settings.voiceId)}/stream?output_format=mp3_44100_128&optimize_streaming_latency=3`,
    {
      method: 'POST',
      headers: { 'xi-api-key': settings.apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify(body),
      signal,
    },
  )
  if (!res.ok || !res.body) {
    let detail = ''
    try { detail = (await res.text()).slice(0, 200) } catch {}
    throw new Error(`ElevenLabs ${res.status} ${detail}`)
  }
  const reader = res.body.getReader()
  let wrote = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (value?.length) { wrote += value.length; out.write(Buffer.from(value)) }
  }
  return wrote
}

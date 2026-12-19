/**
 * Server-side speech helpers for Meg.
 *
 * Speech synthesis uses Windows SAPI through PowerShell with a female voice
 * preference (Zira / Aria / Jenny / Heera / Swara...). It is the fallback when
 * the WebView's speechSynthesis has no voices or fails.
 *
 * Transcription accepts a 16 kHz mono WAV recorded by the browser and uses the
 * installed Windows dictation recognizer. It is the fallback when WebView does
 * not support the Web Speech recognition API.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MUGEN_HOME, ensureHome, saveArtifact } from './paths.js'
import { synthesizeNeural } from './edge-tts.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TTS_SCRIPT = path.join(HERE, 'scripts', 'tts.ps1')
const STT_SCRIPT = path.join(HERE, 'scripts', 'stt.ps1')

function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

function runPowerShell(script, env, timeout = 25_000) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, stdout: '', stderr: 'Windows speech is not available on this system.' })
      return
    }
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { env: { ...process.env, ...env }, timeout, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') })
      },
    )
  })
}

function cleanSpeechText(value, max) {
  return String(value ?? '')
    .replace(/[*_`#>~|]/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

export async function synthesizeSpeech({ text, lang = 'en-US' } = {}) {
  const clean = cleanSpeechText(text, 2200)
  if (!clean) throw fail(400, 'There is no text to speak.')
  ensureHome()
  const langSafe = String(lang || 'en-US').replace(/[^A-Za-z-]/g, '').slice(0, 12) || 'en-US'

  // 1) Neural cute female voice (Ana / Swara / Maisie...) from Edge read-aloud.
  try {
    const neural = await synthesizeNeural({ text: clean, lang: langSafe, timeoutMs: 20_000 })
    const saved = saveArtifact(neural.audio, 'mp3', 'meg-voice')
    return {
      url: saved.url,
      name: saved.file,
      path: saved.path,
      voice: neural.voice,
      lang: langSafe,
      engine: 'neural',
    }
  } catch (neuralErr) {
    // Fall through to the installed Windows voice when offline.
    if (process.platform !== 'win32') {
      throw fail(502, `Could not create speech. ${neuralErr?.message || 'Neural voice is offline.'}`)
    }
  }

  // 2) Windows SAPI fallback with a female voice preference.
  const saved = saveArtifact(Buffer.alloc(0), 'wav', 'meg-voice')
  const res = await runPowerShell(TTS_SCRIPT, {
    MUGEN_TTS_TEXT: clean,
    MUGEN_TTS_OUT: saved.path,
    MUGEN_TTS_LANG: langSafe,
  }, 25_000)
  let size = 0
  try { size = fs.statSync(saved.path).size } catch {}
  if (!res.ok || size <= 100) {
    try { fs.unlinkSync(saved.path) } catch {}
    throw fail(500, `Could not create speech. ${res.stderr.split(/\r?\n/)[0] || ''}`.trim())
  }
  return {
    url: saved.url,
    name: saved.file,
    path: saved.path,
    voice: res.stdout.trim() || 'default',
    lang: langSafe,
    engine: 'system',
  }
}

export async function transcribeSpeech({ wavBase64, lang = 'en-US' } = {}) {
  const raw = String(wavBase64 || '').replace(/^data:audio\/[^,]+,/i, '').replace(/\s+/g, '')
  if (!raw) throw fail(400, 'No audio was received.')
  if (raw.length > 32 * 1024 * 1024) throw fail(413, 'The recording is too large.')
  let buf
  try { buf = Buffer.from(raw, 'base64') } catch { throw fail(400, 'The audio is not valid.') }
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw fail(400, 'The audio must be a WAV recording.')
  }
  if (process.platform !== 'win32') {
    throw fail(501, 'Server speech recognition is only available on Windows.')
  }
  ensureHome()
  const dir = path.join(MUGEN_HOME, 'tmp')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const file = path.join(dir, `speech-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.wav`)
  fs.writeFileSync(file, buf)
  const langSafe = String(lang || 'en-US').replace(/[^A-Za-z-]/g, '').slice(0, 12) || 'en-US'
  let res
  try {
    res = await runPowerShell(STT_SCRIPT, { MUGEN_STT_FILE: file, MUGEN_STT_LANG: langSafe }, 30_000)
  } finally {
    try { fs.unlinkSync(file) } catch {}
  }
  if (!res.ok) {
    throw fail(500, `Speech recognition failed. ${res.stderr.split(/\r?\n/)[0] || ''}`.trim())
  }
  const text = res.stdout.replace(/\r/g, '').trim()
  if (!text) throw fail(422, 'I could not hear any speech. Try again and speak a little louder.')
  return { text, lang: langSafe }
}

/** Voices installed on this Windows machine (for the Meg language picker). */
export async function listSpeechVoices() {
  if (process.platform !== 'win32') return []
  const script = [
    'Add-Type -AssemblyName System.Speech;',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;',
    '$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + "|" + $_.VoiceInfo.Culture.Name + "|" + $_.VoiceInfo.Gender }',
  ].join(' ')
  const res = await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', script], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
      resolve(err ? [] : String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
        const [name, culture, gender] = line.split('|')
        return { name, lang: culture, gender }
      }))
    })
  })
  return res
}

/**
 * The locked channel between MUGEN on a computer and a linked phone or browser.
 * The website imports this same file, so both ends always agree.
 *
 * Both ends hold a key that never reaches mugenai.me: it travels in the part of
 * the pairing link after "#", which browsers do not send. Each connection mixes
 * a fresh random number from both ends into its own keys, and every message has
 * a counter, so the website can neither read, change, repeat nor reorder them.
 */
const utf8 = new TextEncoder()
const text = new TextDecoder()
const PART = 400_000

export const toText = (bytes) => {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
export const toBytes = (s) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
export const randomText = (n = 32) => toText(crypto.getRandomValues(new Uint8Array(n)))

/** The key can be used after this, but not read back out. */
export const importSecret = (secret) => crypto.subtle.importKey('raw', toBytes(secret), 'HKDF', false, ['deriveKey'])

/** The address of a computer on the relay. Only the holder of the token can answer there. */
export async function roomOf(token) {
  const d = await crypto.subtle.digest('SHA-256', utf8.encode(`mugen-room:${token}`))
  return [...new Uint8Array(d).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** `side` is 'pc' or 'device'. Returns seal(value) => lines to send, and open(line) => value, or undefined while more parts follow. */
export async function openChannel(key, side, deviceNonce, pcNonce) {
  const salt = utf8.encode(`${deviceNonce}.${pcNonce}`)
  const derive = (from) => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8.encode(`mugen-link-1 from ${from}`) }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const [mine, theirs] = await Promise.all([derive(side), derive(side === 'pc' ? 'device' : 'pc')])
  const iv = (n) => { const b = new Uint8Array(12); new DataView(b.buffer).setBigUint64(4, BigInt(n)); return b }
  let sent = 0
  let got = 0
  let parts = []
  let size = 0
  return {
    async seal(value) {
      const all = utf8.encode(JSON.stringify(value))
      const jobs = []
      for (let at = 0; at === 0 || at < all.length; at += PART) {
        const piece = all.subarray(at, at + PART)
        const body = new Uint8Array(piece.length + 1)
        body[0] = at + PART < all.length ? 1 : 0
        body.set(piece, 1)
        jobs.push(crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv(sent++) }, mine, body).then((c) => toText(new Uint8Array(c))))
      }
      return Promise.all(jobs)
    },
    async open(line, cap = 20_000_000) {
      const body = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv(got++) }, theirs, toBytes(line)))
      size += body.length
      if (size > cap) throw new Error('The message is too large.')
      parts.push(body.subarray(1))
      if (body[0]) return undefined
      const all = new Uint8Array(size)
      let at = 0
      for (const p of parts) { all.set(p, at); at += p.length }
      parts = []
      size = 0
      return JSON.parse(text.decode(all.subarray(0, at)))
    },
  }
}

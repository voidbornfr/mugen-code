import path from 'node:path'

/** Files whose contents must not reach a model. Templates are fine. */
export function isSecretFile(p) {
  const base = path.basename(p).toLowerCase()
  if (base === '.env' || (base.startsWith('.env.') && !/\.(example|sample|template)$/.test(base))) return true
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(base)) return true
  if (/\.(pem|key|pfx|p12)$/.test(base)) return true
  return base === 'credentials.json' || base === '.npmrc' || base === '.netrc'
}

/**
 * Checks a downloaded update before anything is installed: it must be a
 * complete, newer-or-equal MUGEN, match its own file list, and contain no
 * script that cannot even be parsed.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

export const FILE_LIST = 'mugen-files.json'
// The parts that run. Notes such as README.md may be edited on GitHub freely.
const LISTED = ['server', 'scripts', 'app-dist', 'app-bin', 'package.json', 'package-lock.json']

export function badPackage(message) {
  return Object.assign(new Error(message), { badPackage: true })
}

function filesUnder(root, rel) {
  const full = path.join(root, rel)
  if (!fs.existsSync(full)) return []
  if (!fs.statSync(full).isDirectory()) return [rel]
  return fs.readdirSync(full, { withFileTypes: true }).flatMap((e) => {
    // Never copied by the updater and never committed to the update branch.
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.') || e.name.endsWith('.log')) return []
    return filesUnder(root, `${rel}/${e.name}`)
  })
}

/** Git may change line endings on the way, so they are left out of the hash. */
function hashOf(file) {
  const text = fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n')
  return crypto.createHash('sha256').update(text, 'latin1').digest('hex')
}

const listFiles = (dir) => LISTED.flatMap((rel) => filesUnder(dir, rel))

/** Written by scripts/build-update.mjs as the last step of a package. */
export function writeFileList(dir) {
  const files = Object.fromEntries(listFiles(dir).map((rel) => [rel, hashOf(path.join(dir, rel))]))
  fs.writeFileSync(path.join(dir, FILE_LIST), `${JSON.stringify({ files }, null, 1)}\n`)
}

function checkFileList(dir) {
  const listPath = path.join(dir, FILE_LIST)
  if (!fs.existsSync(listPath)) return // packages published before the list existed
  let expected
  try { expected = JSON.parse(fs.readFileSync(listPath, 'utf8')).files } catch { expected = null }
  if (!expected || typeof expected !== 'object') throw badPackage('The file list of this update cannot be read.')
  const present = new Set(listFiles(dir))
  const wrong = [
    ...Object.keys(expected).filter((rel) => !present.has(rel) || hashOf(path.join(dir, rel)) !== expected[rel]),
    ...[...present].filter((rel) => !(rel in expected)),
  ]
  if (wrong.length) throw badPackage(`This update does not match its file list (${wrong.slice(0, 3).join(', ')}${wrong.length > 3 ? ', …' : ''}).`)
}

const versionParts = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''))?.slice(1).map(Number)

function isOlder(a, b) {
  const x = versionParts(a)
  const y = versionParts(b)
  const i = x.findIndex((n, at) => n !== y[at])
  return i >= 0 && x[i] < y[i]
}

async function checkSyntax(dir) {
  const scripts = [...filesUnder(dir, 'server'), ...filesUnder(dir, 'scripts')].filter((f) => /\.m?js$/.test(f))
  const check = (rel) => new Promise((resolve, reject) => {
    execFile(process.execPath, ['--check', path.join(dir, rel)], { windowsHide: true, timeout: 30_000 }, (err) => {
      if (err) reject(badPackage(`This update has a broken file: ${rel}.`))
      else resolve()
    })
  })
  const worker = async () => { while (scripts.length) await check(scripts.pop()) }
  await Promise.all([worker(), worker(), worker(), worker()])
}

export async function checkPackage(dir, current) {
  const has = (rel) => fs.existsSync(path.join(dir, rel))
  let pkg = null
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) } catch { /* handled below */ }
  // A package ships a finished UI; a source checkout ships the files to build it.
  const hasUi = has('app-dist/index.html') || (has('index.html') && has('src'))
  if (!pkg || !versionParts(pkg.version) || !has('server/index.js') || !has('scripts/start.mjs') || !hasUi) {
    throw badPackage('The downloaded update is incomplete.')
  }
  if (pkg.name !== current.name) throw badPackage('The download is not a MUGEN update.')
  if (isOlder(pkg.version, current.version)) throw badPackage(`The download (v${pkg.version}) is older than this copy (v${current.version}).`)
  checkFileList(dir)
  await checkSyntax(dir)
}

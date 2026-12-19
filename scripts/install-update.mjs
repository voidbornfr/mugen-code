/**
 * Install step of a MUGEN update package (run as `npm run build` by the updater).
 *
 * The package ships a prebuilt UI in app-dist/ (the updater never copies a
 * folder named dist/) and the desktop shell in app-bin/. This puts them in
 * place; nothing is compiled.
 *
 * Installed layout:  <MUGEN>/mugen-desktop.exe  and  <MUGEN>/app/  (this cwd).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const builtUi = path.join(APP, 'app-dist')
const dist = path.join(APP, 'dist')

if (!fs.existsSync(path.join(builtUi, 'index.html'))) {
  console.error('[update] app-dist/index.html is missing; this update package is incomplete.')
  process.exit(1)
}

// 1. Web UI: copy into a fresh folder, then swap, so a failure never leaves half a UI.
const next = path.join(APP, 'dist.next')
fs.rmSync(next, { recursive: true, force: true })
fs.cpSync(builtUi, next, { recursive: true })
const prev = path.join(APP, 'dist.prev')
fs.rmSync(prev, { recursive: true, force: true })
if (fs.existsSync(dist)) fs.renameSync(dist, prev)
fs.renameSync(next, dist)
fs.rmSync(prev, { recursive: true, force: true })
console.log('[update] web UI installed')

// 2. Desktop shell, only in an installed copy (the exe sits next to app/).
const newExe = path.join(APP, 'app-bin', 'mugen-desktop.exe')
const installedExe = path.join(APP, '..', 'mugen-desktop.exe')
if (process.platform === 'win32' && fs.existsSync(newExe) && fs.existsSync(installedExe)) {
  const oldExe = path.join(APP, '..', 'mugen-desktop.old.exe')
  try {
    try { fs.rmSync(oldExe, { force: true }) } catch {}
    const same = fs.statSync(newExe).size === fs.statSync(installedExe).size &&
      Buffer.compare(fs.readFileSync(newExe), fs.readFileSync(installedExe)) === 0
    if (same) {
      console.log('[update] desktop app already up to date')
    } else {
      // A running exe cannot be overwritten on Windows, but it can be renamed.
      fs.renameSync(installedExe, fs.existsSync(oldExe) ? `${oldExe}.${Date.now()}` : oldExe)
      fs.copyFileSync(newExe, installedExe)
      console.log('[update] desktop app updated (takes effect the next time MUGEN opens)')
    }
  } catch (err) {
    // Never fail the update over the shell: the server and UI are already in place.
    console.warn(`[update] could not update the desktop app: ${err.message}`)
    if (!fs.existsSync(installedExe) && fs.existsSync(oldExe)) {
      try { fs.renameSync(oldExe, installedExe) } catch {}
    }
  }
}

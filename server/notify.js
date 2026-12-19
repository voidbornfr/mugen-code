/**
 * Desktop notifications for finished tasks.
 *
 * The browser Notification API is often blocked inside WebView2, so Windows
 * gets a real system tray balloon (with the Windows notification sound) from a
 * short-lived hidden PowerShell process. Other platforms are a no-op here; the
 * client still shows its in-app toast and plays the chime.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'scripts', 'notify.ps1')

function clean(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function sendDesktopNotification({ title, body, kind = 'done' } = {}) {
  if (process.platform !== 'win32') return { ok: false, unsupported: true }
  const safeTitle = clean(title, 100) || 'MUGEN'
  const safeBody = clean(body, 240) || (kind === 'error' ? 'The task failed.' : 'The task is complete.')
  try {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-File', SCRIPT,
    ], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, MUGEN_NOTIFY_TITLE: safeTitle, MUGEN_NOTIFY_BODY: safeBody },
    })
    child.on('error', () => {})
    child.unref()
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

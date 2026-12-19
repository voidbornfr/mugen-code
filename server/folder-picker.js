/**
 * Native folder picker. MUGEN runs on the user's own machine, so the server
 * can open the OS folder dialog directly instead of making the user type a
 * path. Falls back to a clear error when no graphical picker is available
 * (the UI still accepts a typed/pasted path).
 */
import { spawn } from 'node:child_process'

/**
 * @returns {Promise<{ path: string | null, cancelled?: boolean, error?: string }>}
 */
export function pickFolder({ startDir = '', title = 'Select a workspace folder for MUGEN', timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    if (process.env.MUGEN_NO_DIALOG === '1') {
      resolve({ path: null, error: 'Native folder dialog is disabled in this environment. Type or paste a folder path instead.' })
      return
    }
    if (process.platform === 'win32') {
      // -STA is required for Windows Forms dialogs; the selected path is written
      // to stdout as UTF-8 via the console output encoding. A sentinel line
      // distinguishes cancel from error.
      const script = `
Add-Type -AssemblyName System.Windows.Forms | Out-Null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = ${JSON.stringify(String(title))}
$dlg.ShowNewFolderButton = $true
$start = ${JSON.stringify(String(startDir || ''))}
if ($start -and (Test-Path -LiteralPath $start)) { $dlg.SelectedPath = $start }
$form = New-Object System.Windows.Forms.Form
$form.Opacity = 0
$form.ShowInTaskbar = $false
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.Show()
$form.Activate()
$res = $dlg.ShowDialog($form)
$form.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine("MUGEN_PATH=" + $dlg.SelectedPath) } else { [Console]::Out.WriteLine("MUGEN_CANCELLED") }
`
      runPicker('powershell.exe', ['-NoLogo', '-NoProfile', '-STA', '-Command', script], timeoutMs, (r) => resolve(parseWin(r)), true)
      return
    }
    if (process.platform === 'darwin') {
      const script = `POSIX path of (choose folder with prompt ${JSON.stringify(String(title))})`
      runPicker('osascript', ['-e', script], timeoutMs, (r) => {
        if (r.code === 0) resolve({ path: r.stdout.trim().replace(/\/+$/, '') || '/' })
        else if (/User canceled|-128/.test(r.stderr)) resolve({ path: null, cancelled: true })
        else resolve({ path: null, error: r.stderr.trim() || 'The folder dialog could not be opened.' })
      })
      return
    }
    // Linux: zenity, then kdialog.
    const tryZenity = () => runPicker('zenity', ['--file-selection', '--directory', `--title=${title}`, ...(startDir ? [`--filename=${startDir.replace(/\/?$/, '/')}`] : [])], timeoutMs, (r) => {
      if (r.code === 0) resolve({ path: r.stdout.trim() })
      else if (r.code === 1) resolve({ path: null, cancelled: true })
      else resolve({ path: null, error: 'No graphical folder dialog (zenity or kdialog) is available. Type or paste a folder path instead.' })
    }, false, () => tryKdialog())
    const tryKdialog = () => runPicker('kdialog', ['--getexistingdirectory', startDir || '.', '--title', title], timeoutMs, (r) => {
      if (r.code === 0) resolve({ path: r.stdout.trim() })
      else if (r.code === 1) resolve({ path: null, cancelled: true })
      else resolve({ path: null, error: 'No graphical folder dialog (zenity or kdialog) is available. Type or paste a folder path instead.' })
    }, false, () => resolve({ path: null, error: 'No graphical folder dialog (zenity or kdialog) is available. Type or paste a folder path instead.' }))
    tryZenity()
  })
}

function parseWin(r) {
  const text = String(r.stdout || '')
  const line = text.split(/\r?\n/).find((l) => l.startsWith('MUGEN_PATH='))
  if (line) return { path: line.slice('MUGEN_PATH='.length).trim() }
  if (/MUGEN_CANCELLED/.test(text)) return { path: null, cancelled: true }
  return { path: null, error: (r.stderr || '').trim().slice(0, 400) || 'The folder dialog could not be opened. Type or paste a folder path instead.' }
}

function runPicker(file, args, timeoutMs, done, rejectOnNotFound = false, onErrorFallback) {
  let child
  try {
    child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
  } catch (err) {
    if (onErrorFallback) onErrorFallback(err)
    else done({ code: -1, stdout: '', stderr: String(err?.message || err) })
    return
  }
  let stdout = ''
  let stderr = ''
  let settled = false
  const finish = (r) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    done(r)
  }
  child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
  child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
  child.on('error', (err) => {
    if (settled) return
    if (onErrorFallback) { settled = true; clearTimeout(timer); onErrorFallback(err) }
    else finish({ code: -1, stdout, stderr: String(err?.message || err) })
  })
  child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }))
  const timer = setTimeout(() => {
    try { child.kill() } catch {}
    finish({ code: -1, stdout, stderr: 'The folder dialog timed out.' })
  }, timeoutMs)
  timer.unref?.()
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$title = [string]$env:MUGEN_NOTIFY_TITLE
$body = [string]$env:MUGEN_NOTIFY_BODY
if (-not $title) { $title = 'MUGEN' }
if ($env:MUGEN_NOTIFY_BODY.Length -gt 240) { $body = $env:MUGEN_NOTIFY_BODY.Substring(0, 240) + '...' }

$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = [System.Drawing.SystemIcons]::Application
$ni.Text = 'MUGEN'
$ni.Visible = $true
try {
  $ni.ShowBalloonTip(6000, $title, $body, [System.Windows.Forms.ToolTipIcon]::Info)
} catch {}
try {
  [System.Media.SystemSounds]::Asterisk.Play()
} catch {}
try {
  [System.Media.SystemSounds]::Exclamation.Play()
} catch {}
Start-Sleep -Seconds 7
$ni.Visible = $false
$ni.Dispose()

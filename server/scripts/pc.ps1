param(
  [Parameter(Mandatory = $true)][string]$Action,
  [string]$OutFile = "",
  [int]$X = -2147483648,
  [int]$Y = -2147483648,
  [double]$Amount = 0,
  [string]$TextFile = "",
  [string]$KeySeq = "",
  [string]$Target = "",
  [int]$Count = 1
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class MugenNative {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  public struct POINT { public int X; public int Y; }
}
"@

$hasPoint = ($X -ne -2147483648 -and $Y -ne -2147483648)
$result = @{ ok = $true; action = $Action; message = "" }

function Save-Screenshot([string]$path) {
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
  return @{ width = $bounds.Width; height = $bounds.Height }
}

$msg = ""

switch ($Action) {
  'screenshot' {
    $msg = "Captured the primary desktop."
  }
  'click' {
    if ($hasPoint) {
      [MugenNative]::SetCursorPos($X, $Y) | Out-Null
      Start-Sleep -Milliseconds 80
    }
    $clicks = [Math]::Max(1, $Count)
    for ($i = 0; $i -lt $clicks; $i++) {
      [MugenNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [MugenNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 80
    }
    $p = New-Object MugenNative+POINT
    [MugenNative]::GetCursorPos([ref]$p) | Out-Null
    $msg = "Left-clicked $clicks time(s) at $($p.X),$($p.Y)."
  }
  'double_click' {
    if ($hasPoint) {
      [MugenNative]::SetCursorPos($X, $Y) | Out-Null
      Start-Sleep -Milliseconds 80
    }
    [MugenNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [MugenNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [MugenNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [MugenNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    $p = New-Object MugenNative+POINT
    [MugenNative]::GetCursorPos([ref]$p) | Out-Null
    $msg = "Double-clicked at $($p.X),$($p.Y)."
  }
  'move' {
    if (-not $hasPoint) { throw 'move requires x and y.' }
    [MugenNative]::SetCursorPos($X, $Y) | Out-Null
    $msg = "Moved the pointer to $X,$Y."
  }
  'scroll' {
    if ($hasPoint) {
      [MugenNative]::SetCursorPos($X, $Y) | Out-Null
      Start-Sleep -Milliseconds 60
    }
    $delta = [int]$Amount
    if ($delta -eq 0) { $delta = -600 }
    [MugenNative]::mouse_event(0x0800, 0, 0, $delta, [UIntPtr]::Zero)
    $dir = 'down'
    if ($delta -gt 0) { $dir = 'up' }
    $msg = "Scrolled $dir ($delta wheel units)."
  }
  'type' {
    if (-not $TextFile -or -not (Test-Path -LiteralPath $TextFile)) { throw 'type requires text.' }
    $text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
    Set-Clipboard -Value $text
    Start-Sleep -Milliseconds 140
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    $msg = "Typed $($text.Length) characters into the focused window (clipboard paste)."
  }
  'key' {
    if (-not $KeySeq) { throw 'key requires a key.' }
    Start-Sleep -Milliseconds 60
    [System.Windows.Forms.SendKeys]::SendWait($KeySeq)
    $msg = "Sent key sequence: $KeySeq"
  }
  'clipboard_get' {
    $text = Get-Clipboard -Raw
    if ($null -eq $text) { $text = '' }
    $result.text = [string]$text
    $msg = "Read $($text.Length) characters from the clipboard."
  }
  'clipboard_set' {
    if (-not $TextFile -or -not (Test-Path -LiteralPath $TextFile)) { throw 'clipboard_set requires text.' }
    $text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
    Set-Clipboard -Value $text
    $msg = "Copied $($text.Length) characters to the clipboard."
  }
  'list_windows' {
    $wins = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim().Length -gt 0 } | Sort-Object ProcessName | ForEach-Object {
      @{ pid = $_.Id; process = $_.ProcessName; title = $_.MainWindowTitle.Trim() }
    })
    $result.windows = $wins
    $msg = "Found $($wins.Count) open window(s)."
  }
  'focus_window' {
    if (-not $Target) { throw 'focus_window requires target text.' }
    $p = Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -like "*$Target*" } | Select-Object -First 1
    if (-not $p) { throw "No open window title matches '$Target'." }
    [MugenNative]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
    [MugenNative]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
    Start-Sleep -Milliseconds 300
    $msg = "Focused the window: $($p.MainWindowTitle)."
  }
  'launch' {
    if (-not $Target) { throw 'launch requires a target app or URL.' }
    Start-Process $Target
    Start-Sleep -Milliseconds 1500
    $msg = "Launched '$Target'."
  }
  default {
    throw "Unknown computer action: $Action"
  }
}

if ($OutFile -and $Action -ne 'clipboard_get') {
  $shot = Save-Screenshot $OutFile
  $result.width = $shot.width
  $result.height = $shot.height
  $result.screenshot = $OutFile
}

$result.message = $msg
$result | ConvertTo-Json -Depth 6 -Compress

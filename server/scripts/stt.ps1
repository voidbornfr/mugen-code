$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$lang = [string]$env:MUGEN_STT_LANG
$installed = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
$chosen = $null
if ($lang) {
  $chosen = @($installed | Where-Object { $_.Culture.Name -ieq $lang })[0]
  if (-not $chosen) {
    $short = ($lang -split '-')[0].ToLower()
    $chosen = @($installed | Where-Object { $_.Culture.Name.ToLower().StartsWith($short) })[0]
  }
}
if (-not $chosen) { $chosen = $installed[0] }
if (-not $chosen) { throw 'No Windows speech recognizer is installed.' }
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($chosen)
$engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
$engine.SetInputToWaveFile([string]$env:MUGEN_STT_FILE)
$sb = New-Object System.Text.StringBuilder
while ($true) {
  $r = $engine.Recognize()
  if ($null -eq $r) { break }
  [void]$sb.Append($r.Text + ' ')
}
$engine.Dispose()
Write-Output $sb.ToString().Trim()

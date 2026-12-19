$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = @($s.GetInstalledVoices() | Where-Object { $_.Enabled })
$lang = [string]$env:MUGEN_TTS_LANG
$pick = $null
if ($lang) {
  $short = ($lang -split '-')[0].ToLower()
  $matching = @($voices | Where-Object { $_.VoiceInfo.Culture.Name.ToLower().StartsWith($short) })
  if ($matching.Count -gt 0) {
    $pick = @($matching | Where-Object { $_.VoiceInfo.Gender -eq 'Female' })[0]
    if (-not $pick) { $pick = $matching[0] }
  }
}
if (-not $pick) {
  foreach ($p in @('Aria', 'Jenny', 'Zira', 'Samantha', 'Heera', 'Swara', 'Kalpana', 'Neerja', 'Sonia', 'Michelle', 'Eva', 'Google UK English Female')) {
    $found = @($voices | Where-Object { $_.VoiceInfo.Name -like "*$p*" })[0]
    if ($found) { $pick = $found; break }
  }
}
if (-not $pick) { $pick = @($voices | Where-Object { $_.VoiceInfo.Gender -eq 'Female' })[0] }
if (-not $pick) { $pick = $voices[0] }
if ($pick) { $s.SelectVoice($pick.VoiceInfo.Name) }
$s.Rate = 0
$s.Volume = 100
$s.SetOutputToWaveFile([string]$env:MUGEN_TTS_OUT)
$s.Speak([string]$env:MUGEN_TTS_TEXT)
$s.Dispose()
if ($pick) { Write-Output $pick.VoiceInfo.Name } else { Write-Output 'default' }

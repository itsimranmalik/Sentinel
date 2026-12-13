# One time setup for Sentinel on this Windows laptop. Run it once, as administrator:
#   Right click "Install Sentinel.cmd" > Run as administrator
# Each step asks first. You can run it again later to add something you skipped.
$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot
$root = $PSScriptRoot
function Ask($q) { (Read-Host "$q [Y/n]") -notmatch '^(n|no)$' }
function Head($t) { Write-Host ""; Write-Host $t -ForegroundColor Cyan }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Host "Tip: run as administrator so the firewall and program installs work." -ForegroundColor Yellow }
if (-not (Test-Path laptop.env)) { Copy-Item laptop.env.example laptop.env }
function Set-Env($key, $value) {
  $lines = Get-Content laptop.env
  if ($lines -match "^$key=") { $lines = $lines -replace "^$key=.*", "$key=$value" } else { $lines += "$key=$value" }
  Set-Content laptop.env $lines
}

Head "1. Start Sentinel automatically when you sign in"
if (Ask "Set up autostart and a desktop shortcut?") {
  $ps = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
  $action = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\Start-Sentinel.ps1`" -Background" -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0
  Register-ScheduledTask -TaskName "Sentinel" -Action $action -Trigger $trigger -Settings $settings -Description "Starts Sentinel in the background" -Force | Out-Null
  $desktop = [Environment]::GetFolderPath("Desktop")
  Set-Content "$desktop\Sentinel app.url" "[InternetShortcut]`r`nURL=http://localhost:8080`r`nIconFile=$root\brain\public\icon.ico`r`nIconIndex=0"
  Write-Host "Autostart added. 'Sentinel app' on your desktop opens it."
}

Head "2. Web search and Skill Forge tools"
Write-Host "The Skill Forge needs Python and some free tools: Ghostscript, qpdf, ImageMagick, Poppler, pandoc,"
Write-Host "LibreOffice and Tesseract (also used to read scanned documents). About 1.5 GB in total."
if (Ask "Install them with winget?") {
  $pkgs = @("Python.Python.3.12", "ArtifexSoftware.GhostScript", "QPDF.QPDF", "ImageMagick.ImageMagick", "oschwartz10612.Poppler", "JohnMacFarlane.Pandoc", "UB-Mannheim.TesseractOCR")
  if (Ask "Include LibreOffice (needed for Word, Excel and PowerPoint to PDF, about 350 MB)?") { $pkgs += "TheDocumentFoundation.LibreOffice" }
  if (Ask "Include FFmpeg (audio and video conversion)?") { $pkgs += "Gyan.FFmpeg" }
  foreach ($p in $pkgs) {
    Write-Host "Installing $p..."
    winget install --id $p -e --silent --accept-source-agreements --accept-package-agreements | Out-Null
  }
  Set-Env "FORGE_ENABLED" "true"
  Write-Host "Done. New skills still need your approval in the app before they run."
} else { Set-Env "FORGE_ENABLED" "false" }

Head "3. Use Sentinel from your phone (over Tailscale)"
if (Ask "Allow your phone to open Sentinel through Tailscale?") {
  if ($admin) {
    New-NetFirewallRule -DisplayName "Sentinel Tailscale" -Direction Inbound -Protocol TCP -LocalPort 8080 -RemoteAddress 100.64.0.0/10 -Action Allow -ErrorAction SilentlyContinue | Out-Null
  } else { Write-Host "Skipped the firewall rule: run this installer as administrator." -ForegroundColor Yellow }
  $current = (Select-String -Path laptop.env -Pattern '^ACCESS_TOKEN=(.+)$').Matches.Groups[1].Value
  if (-not $current) {
    $token = -join ((48..57) + (97..122) | Get-Random -Count 20 | ForEach-Object { [char]$_ })
    Set-Env "ACCESS_TOKEN" $token
    Write-Host "Your app password is: $token" -ForegroundColor Green
    Write-Host "The phone asks for it once. It's saved in laptop.env if you need it again."
  }
  $ts = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($ts) {
    if (Ask "Give Sentinel a secure https address on your Tailscale network (needed for the phone microphone)?") { tailscale serve --bg 8080 }
    $ip = (tailscale ip -4) 2>$null
    Write-Host "On your phone (with Tailscale on) open: http://$ip`:8080, or the https address shown above."
  } else { Write-Host "Install Tailscale from https://tailscale.com/download, then run this step again." -ForegroundColor Yellow }
}

Head "4. Voice (talk to Sentinel and hear answers)"
if (Ask "Set up voice (Whisper and Piper, about 1 GB)?") {
  & powershell -ExecutionPolicy Bypass -File "$root\voice\setup.ps1"
}

Head "Finished"
& powershell -NoProfile -ExecutionPolicy Bypass -File "$root\Stop-Sentinel.ps1" | Out-Null
Write-Host "Starting Sentinel with the new settings..."
Start-Process powershell -ArgumentList "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\Start-Sentinel.ps1`" -Background"
Start-Sleep 8
Start-Process "http://localhost:8080"

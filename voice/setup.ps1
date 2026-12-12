# Sentinel voice service setup for Windows. Run in PowerShell from this folder:
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1
# Needs Python 3.10, 3.11 or 3.12 from python.org (tick "Add python.exe to PATH").
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

Write-Host "1/4 Creating a Python environment in .venv"
if (-not (Test-Path .venv)) { python -m venv .venv }
& .\.venv\Scripts\python.exe -m pip install --upgrade pip
& .\.venv\Scripts\python.exe -m pip install -r requirements.txt

Write-Host "2/4 Downloading the British English Piper voice (one time)"
New-Item -ItemType Directory -Force voices | Out-Null
$base = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_GB/alba/medium"
foreach ($f in @("en_GB-alba-medium.onnx", "en_GB-alba-medium.onnx.json")) {
  if (-not (Test-Path "voices\$f")) { Invoke-WebRequest "$base/$f" -OutFile "voices\$f" }
}

Write-Host "3/4 Downloading the Whisper model (one time)"
& .\.venv\Scripts\python.exe -c "from faster_whisper import WhisperModel; WhisperModel('small', device='cpu', compute_type='int8')"

Write-Host "4/4 Allowing the voice port from Tailscale only (needs an administrator PowerShell)"
try {
  New-NetFirewallRule -DisplayName "Sentinel voice Tailscale" -Direction Inbound -Protocol TCP -LocalPort 8765 -RemoteAddress 100.64.0.0/10 -Action Allow -ErrorAction Stop | Out-Null
  Write-Host "   Firewall rule added"
} catch {
  Write-Host "   Skipped. Run this line in an administrator PowerShell:"
  Write-Host '   New-NetFirewallRule -DisplayName "Sentinel voice Tailscale" -Direction Inbound -Protocol TCP -LocalPort 8765 -RemoteAddress 100.64.0.0/10 -Action Allow'
}

Write-Host ""
Write-Host "Done. Start the service with .\start.ps1 and keep the window open."

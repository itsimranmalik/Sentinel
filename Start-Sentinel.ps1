# Starts Sentinel on this Windows laptop, using the vault folder next to this script.
# Double click "Start Sentinel.cmd", or run:  powershell -ExecutionPolicy Bypass -File .\Start-Sentinel.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
Write-Host "Sentinel (laptop mode)" -ForegroundColor Cyan

# 1. Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "Installing Node.js LTS with winget (one time)..."
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js isn't available. Install it from https://nodejs.org, then run this again." }
}
Write-Host ("Node " + (node --version))

# 2. Packages for Windows (one time, or after an update)
$stamp = "brain\node_modules\.sentinel-installed"
if (-not (Test-Path $stamp) -or ((Get-Item brain\package-lock.json).LastWriteTime -gt (Get-Item $stamp).LastWriteTime)) {
  Write-Host "Installing Sentinel's packages (one time)..."
  Push-Location brain
  npm ci --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm install failed" }
  New-Item -ItemType File -Force ".\node_modules\.sentinel-installed" | Out-Null
  Pop-Location
}

# 3. Settings and folders
if (-not (Test-Path laptop.env)) { Copy-Item laptop.env.example laptop.env }
foreach ($d in "vault", "data", "jobs") { New-Item -ItemType Directory -Force $d | Out-Null }
$env:ENV_FILE = (Resolve-Path laptop.env).Path
if (Get-Command tesseract -ErrorAction SilentlyContinue) { $env:OCR_ENABLED = "true" } else { $env:OCR_ENABLED = "false" }

# 4. Ollama and models
try {
  $tags = Invoke-RestMethod http://127.0.0.1:11434/api/tags -TimeoutSec 5
  $names = $tags.models.name
  foreach ($m in "llama3.1:8b", "nomic-embed-text") {
    if (-not ($names | Where-Object { $_ -eq $m -or $_ -eq "$m`:latest" })) {
      Write-Host "Downloading model $m (one time)..."
      ollama pull $m
    }
  }
  Write-Host "Ollama is running"
} catch {
  Write-Host "Ollama isn't running. Start Ollama from the Start menu; Sentinel will still open and index files once it's up." -ForegroundColor Yellow
}

# 5. Start
Write-Host ""
Write-Host "Opening http://localhost:8080  (keep this window open; close it to stop Sentinel)" -ForegroundColor Green
Start-Process "http://localhost:8080"
Set-Location brain
node src/server.js

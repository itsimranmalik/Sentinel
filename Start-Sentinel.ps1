# Starts Sentinel on this Windows laptop.
#   Double click "Start Sentinel.cmd", or:  powershell -ExecutionPolicy Bypass -File .\Start-Sentinel.ps1
#   -Background  runs without a window and writes logs to data\sentinel.log (used by autostart)
param([switch]$Background)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
foreach ($d in "vault", "data", "jobs") { New-Item -ItemType Directory -Force $d | Out-Null }
$log = Join-Path $PSScriptRoot "data\sentinel.log"
function Say($text, $colour = "Gray") { if ($Background) { Add-Content $log "$(Get-Date -Format s) $text" } else { Write-Host $text -ForegroundColor $colour } }
Say "Sentinel (laptop mode)" Cyan

# Already running? If the code was updated since it started, restart it; otherwise just open it.
$pidFile = Join-Path $PSScriptRoot "data\sentinel.pid"
$running = $false
try { Invoke-RestMethod http://127.0.0.1:8080/api/health -TimeoutSec 3 | Out-Null; $running = $true } catch {}
if ($running) {
  $started = if (Test-Path $pidFile) { (Get-Item $pidFile).LastWriteTime } else { [datetime]::MinValue }
  $newest = Get-ChildItem brain\src, brain\public, brain\package.json -Recurse -File | Sort-Object LastWriteTime | Select-Object -Last 1
  $proc = if (Test-Path $pidFile) { Get-Process -Id ([int](Get-Content $pidFile)) -ErrorAction SilentlyContinue } else { $null }
  if ($newest.LastWriteTime -gt $started) {
    if ($proc) {
      Say "Sentinel was updated. Restarting it..." Yellow
      Stop-Process -Id $proc.Id -Force
      Start-Sleep 2
    } else {
      Say "Sentinel was updated, but an older copy is running that this script can't stop. Close its window, then run Start Sentinel again." Yellow
      if (-not $Background) { Read-Host "Press Enter to close" }
      exit 1
    }
  } else {
    Say "Sentinel is already running." Green
    if (-not $Background) { Start-Process "http://localhost:8080" }
    exit 0
  }
}

# 1. Node.js
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Say "Installing Node.js LTS with winget (one time)..."
  winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js isn't available. Install it from https://nodejs.org, then run this again." }
}
Say ("Node " + (node --version))

# 2. Packages for Windows (one time, or after an update)
# The database module ships ready built for Windows; it's checked after installing all the same.
function Test-Db { Push-Location brain; node -e "require('better-sqlite3')(':memory:').close()" 2>$null; $ok = ($LASTEXITCODE -eq 0); Pop-Location; $ok }
$stamp = "brain\node_modules\.sentinel-installed"
$newest = @((Get-Item brain\package-lock.json).LastWriteTime, (Get-Item brain\package.json).LastWriteTime) | Sort-Object | Select-Object -Last 1
if (-not (Test-Path $stamp) -or ($newest -gt (Get-Item $stamp).LastWriteTime) -or -not (Test-Db)) {
  Say "Installing Sentinel's packages (one time, about two minutes)..."
  Push-Location brain
  if ($Background) { npm ci --omit=dev --ignore-scripts --no-audit --no-fund *>> $log } else { npm ci --omit=dev --ignore-scripts --no-audit --no-fund }
  if ($LASTEXITCODE -ne 0) { Pop-Location; throw "npm install failed" }
  Pop-Location
  if (-not (Test-Db)) { throw "The database module didn't load. Delete the brain\node_modules folder and run this again." }
  New-Item -ItemType File -Force $stamp | Out-Null
}

# 3. Settings, and tools installed in their usual places
if (-not (Test-Path laptop.env)) { Copy-Item laptop.env.example laptop.env }
$env:ENV_FILE = (Resolve-Path laptop.env).Path
$extra = @("$env:ProgramFiles\Tesseract-OCR")
$extra += Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\oschwartz10612.Poppler*\poppler-*\Library\bin" -Directory -ErrorAction SilentlyContinue | ForEach-Object FullName
foreach ($p in $extra) { if ($p -and (Test-Path $p)) { $env:Path = "$p;$env:Path" } }
if (Get-Command tesseract -ErrorAction SilentlyContinue) { $env:OCR_ENABLED = "true" } else { $env:OCR_ENABLED = "false" }

# 4. Ollama and models
try {
  $tags = Invoke-RestMethod http://127.0.0.1:11434/api/tags -TimeoutSec 5
} catch {
  $app = "$env:LOCALAPPDATA\Programs\Ollama\ollama app.exe"
  if (Test-Path $app) { Say "Starting Ollama..."; Start-Process $app; Start-Sleep 8 }
  try { $tags = Invoke-RestMethod http://127.0.0.1:11434/api/tags -TimeoutSec 10 } catch { $tags = $null }
}
if ($tags) {
  $models = @("llama3.1:8b", "nomic-embed-text")
  $chat = (Select-String -Path laptop.env -Pattern '^CHAT_MODEL=(.+)$').Matches | ForEach-Object { $_.Groups[1].Value.Trim() }
  $emb = (Select-String -Path laptop.env -Pattern '^EMBED_MODEL=(.+)$').Matches | ForEach-Object { $_.Groups[1].Value.Trim() }
  if ($chat) { $models[0] = $chat }
  if ($emb) { $models[1] = $emb }
  foreach ($m in $models) {
    if (-not ($tags.models.name | Where-Object { $_ -eq $m -or $_ -eq "$m`:latest" })) { Say "Downloading model $m (one time)..."; ollama pull $m }
  }
  Say "Ollama is running"
} else {
  Say "Ollama isn't running. Start it from the Start menu; Sentinel will index files once it's up." Yellow
}

# 5. Skill Forge toolbox (needs Python)
$py = (Get-Command python -ErrorAction SilentlyContinue).Source
if ($py -and (Select-String -Path laptop.env -Pattern '^FORGE_ENABLED=true' -Quiet)) {
  $env:JOBS_DIR = (Resolve-Path jobs).Path; $env:TOOLBOX_HOST = "127.0.0.1"; $env:TOOLBOX_PORT = "8090"
  try { Invoke-RestMethod http://127.0.0.1:8090/health -TimeoutSec 2 | Out-Null } catch {
    $t = Start-Process $py -ArgumentList "toolbox\runner.py" -WindowStyle Hidden -PassThru -RedirectStandardOutput "data\toolbox.log" -RedirectStandardError "data\toolbox-errors.log"
    $t.Id | Set-Content "data\toolbox.pid"
  }
  Say "Skill Forge toolbox started"
}

# 6. Voice service, if it was set up
if (Test-Path "voice\.venv\Scripts\python.exe") {
  try { Invoke-RestMethod http://127.0.0.1:8765/health -TimeoutSec 2 | Out-Null } catch {
    $v = Start-Process "voice\.venv\Scripts\pythonw.exe" -ArgumentList "server.py" -WorkingDirectory (Resolve-Path voice).Path -PassThru
    $v.Id | Set-Content "data\voice.pid"
    Say "Voice service started"
  }
}

# 7. Start
Set-Location brain
if ($Background) {
  Start-Process node -ArgumentList "src/server.js" -WindowStyle Hidden -RedirectStandardOutput "..\data\sentinel-out.log" -RedirectStandardError "..\data\sentinel-errors.log"
  Say "Sentinel started in the background on http://localhost:8080"
} else {
  Say ""
  Say "Opening http://localhost:8080  (keep this window open; close it to stop Sentinel)" Green
  Start-Process "http://localhost:8080"
  node src/server.js
}

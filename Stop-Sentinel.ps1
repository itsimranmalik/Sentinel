# Stops Sentinel and the toolbox and voice service it started on this laptop.
Set-Location $PSScriptRoot
$stopped = 0
foreach ($f in "data\sentinel.pid", "data\toolbox.pid", "data\voice.pid") {
  if (Test-Path $f) {
    $id = [int](Get-Content $f)
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p) { Stop-Process -Id $id -Force; $stopped++ }
    Remove-Item $f -Force
  }
}
# A Sentinel started in a window stops when that window is closed.
Write-Host "Stopped $stopped background process(es). If a Sentinel window is open, close it too."

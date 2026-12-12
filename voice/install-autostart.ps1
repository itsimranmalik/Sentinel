# Starts the voice service automatically when you sign in to Windows (hidden window).
$action = New-ScheduledTaskAction -Execute "$PSScriptRoot\.venv\Scripts\pythonw.exe" -Argument "server.py" -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName "Sentinel voice" -Action $action -Trigger $trigger -Description "Sentinel voice service (Whisper + Piper)" -Force | Out-Null
Write-Host "Sentinel voice will start when you sign in. Start it now with: Start-ScheduledTask -TaskName 'Sentinel voice'"

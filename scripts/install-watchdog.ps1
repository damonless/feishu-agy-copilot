$ErrorActionPreference = 'Stop'

$TaskName = 'FeishuAgyCopilotWatchdog'
$LegacyTaskName = 'FeishuAgyCopilot'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$LauncherVbs = Join-Path $ProjectRoot 'scripts\feishu-watchdog-launcher.vbs'

if (-not (Test-Path -LiteralPath $LauncherVbs)) {
    throw "Watchdog launcher not found: $LauncherVbs"
}

$LegacyTask = Get-ScheduledTask -TaskName $LegacyTaskName -ErrorAction SilentlyContinue
if ($LegacyTask) {
    Unregister-ScheduledTask -TaskName $LegacyTaskName -Confirm:$false
    Write-Host "Unregistered legacy scheduled task '$LegacyTaskName'."
}

$UserId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\$($env:USERNAME)" } else { $env:USERNAME }
$WscriptExe = Join-Path $env:WINDIR 'System32\wscript.exe'
if (-not (Test-Path -LiteralPath $WscriptExe)) {
    $WscriptExe = 'wscript.exe'
}

$Action = New-ScheduledTaskAction `
    -Execute $WscriptExe `
    -Argument "//B //Nologo `"$LauncherVbs`"" `
    -WorkingDirectory $ProjectRoot

$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 0) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description 'Start feishu-agy-copilot hidden watchdog tied to Feishu.exe lifecycle' `
    -Force | Out-Null

Start-Process -FilePath $WscriptExe -ArgumentList @('//B', '//Nologo', $LauncherVbs) -WorkingDirectory $ProjectRoot -WindowStyle Hidden

Write-Host "Registered and started scheduled task '$TaskName' ($LauncherVbs in $ProjectRoot)."

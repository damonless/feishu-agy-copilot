$ErrorActionPreference = 'Stop'

$TaskName = 'FeishuAgyCopilot'
$ProjectRoot = 'C:\Users\Administrator\Desktop\Projects\feishu-agy-copilot'

$NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if ($NodeCmd) {
    $NodeExe = $NodeCmd.Source
} elseif (Test-Path 'C:\Users\Administrator\AppData\Local\NodeJS\node-v22.23.3-win-x64\node.exe') {
    $NodeExe = 'C:\Users\Administrator\AppData\Local\NodeJS\node-v22.23.3-win-x64\node.exe'
} else {
    throw 'Could not locate node.exe in PATH or default NodeJS location.'
}

$UserId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\$($env:USERNAME)" } else { $env:USERNAME }

$Action = New-ScheduledTaskAction `
    -Execute $NodeExe `
    -Argument 'src/index.mjs' `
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
    -Description 'Start feishu-agy-copilot background service at user logon' `
    -Force | Out-Null

Write-Host "Registered scheduled task '$TaskName' ($NodeExe src/index.mjs in $ProjectRoot)."

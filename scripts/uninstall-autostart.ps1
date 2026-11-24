$ErrorActionPreference = 'Stop'

$TaskName = 'FeishuAgyCopilot'
$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

if ($Existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Unregistered scheduled task '$TaskName'."
} else {
    Write-Host "Scheduled task '$TaskName' is not registered."
}

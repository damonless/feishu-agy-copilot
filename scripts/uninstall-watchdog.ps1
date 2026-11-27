$ErrorActionPreference = 'Stop'

$TaskName = 'FeishuAgyCopilotWatchdog'
$LegacyTaskName = 'FeishuAgyCopilot'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ConfigPath = Join-Path $ProjectRoot 'config\repos.json'
$PipeName = 'feishu-agy-copilot-ctl'

# Dynamically read custom watchdog.pipeName from config/repos.json when present
if (Test-Path -LiteralPath $ConfigPath) {
    try {
        $cfgJson = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $configuredPipe = $cfgJson.watchdog.pipeName
        if (-not [string]::IsNullOrWhiteSpace($configuredPipe)) {
            $PipeName = $configuredPipe -replace '^\\\\\.\\pipe\\', ''
        }
    } catch {
        # Keep default pipeName if config JSON cannot be parsed
    }
}

$NormalizedRoot = [System.IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\', '/').ToLowerInvariant()

function Get-ProjectNodeProcesses {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ScriptMarker
    )
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
    if ($null -eq $procs) {
        return @()
    }
    $matched = @()
    foreach ($proc in $procs) {
        $cmd = $proc.CommandLine
        if ([string]::IsNullOrWhiteSpace($cmd)) {
            continue
        }
        $cmdLower = $cmd.Replace('/', '\').ToLowerInvariant()
        if ($cmdLower.Contains($NormalizedRoot) -and $cmdLower.Contains($ScriptMarker)) {
            $matched += $proc
        }
    }
    return $matched
}

# 1. Stop any running watchdog processes first so they cannot respawn src\index.mjs during shutdown
$watchdogProcs = @(Get-ProjectNodeProcesses -ScriptMarker 'feishu-watchdog.mjs')
foreach ($proc in $watchdogProcs) {
    try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped watchdog process PID $($proc.ProcessId): $($proc.CommandLine)"
    } catch {
        # Ignore already exited process
    }
}

# 2. Request graceful shutdown over control pipe and poll up to 6000ms (24 x 250ms)
$pipeClient = $null
try {
    $pipeClient = [System.IO.Pipes.NamedPipeClientStream]::new('.', $PipeName, [System.IO.Pipes.PipeDirection]::InOut)
    $pipeClient.Connect(1500)
    $writer = [System.IO.StreamWriter]::new($pipeClient, [System.Text.UTF8Encoding]::new($false), 1024, $true)
    $writer.AutoFlush = $true
    $writer.WriteLine('{"cmd":"shutdown"}')
    $writer.Dispose()
    Write-Host "Sent shutdown command to control pipe '\\.\pipe\$PipeName'."
} catch {
    # Control pipe not active; continue to drain/cleanup check
} finally {
    if ($pipeClient) {
        $pipeClient.Dispose()
    }
}

for ($i = 0; $i -lt 24; $i++) {
    $remaining = @(Get-ProjectNodeProcesses -ScriptMarker 'src\index.mjs')
    if ($remaining.Count -eq 0) {
        break
    }
    Start-Sleep -Milliseconds 250
}

# 3. Force-kill any src\index.mjs process still running after the 6s drain
$remainingCopilotProcs = @(Get-ProjectNodeProcesses -ScriptMarker 'src\index.mjs')
foreach ($proc in $remainingCopilotProcs) {
    try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "Force-stopped process PID $($proc.ProcessId): $($proc.CommandLine)"
    } catch {
        # Ignore already exited process
    }
}

# 4. Unregister scheduled tasks
foreach ($name in @($TaskName, $LegacyTaskName)) {
    $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
        Write-Host "Unregistered scheduled task '$name'."
    } else {
        Write-Host "Scheduled task '$name' is not registered."
    }
}

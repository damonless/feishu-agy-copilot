$ErrorActionPreference = 'Stop'

$TaskName = 'FeishuAgyCopilotWatchdog'
$LegacyTaskName = 'FeishuAgyCopilot'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$LauncherVbs = Join-Path $ProjectRoot 'scripts\feishu-watchdog-launcher.vbs'
$ConfigPath = Join-Path $ProjectRoot 'config\repos.json'
$LauncherErrLog = Join-Path $ProjectRoot 'logs\launcher-error.log'
$PipeName = 'feishu-agy-copilot-ctl'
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
    foreach ($proc in @($procs)) {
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

function Invoke-ControlPipeCommand {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Name,
        [Parameter(Mandatory = $true)]
        [string]$Command,
        [int]$TimeoutMs = 1500,
        [switch]$ReadResponse
    )
    $pipeClient = $null
    $writer = $null
    $reader = $null
    try {
        $pipeClient = [System.IO.Pipes.NamedPipeClientStream]::new('.', $Name, [System.IO.Pipes.PipeDirection]::InOut)
        $pipeClient.Connect($TimeoutMs)
        $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
        $writer = [System.IO.StreamWriter]::new($pipeClient, $utf8NoBom, 1024, $true)
        $writer.AutoFlush = $true
        $writer.WriteLine("{`"cmd`":`"$Command`"}")
        if ($ReadResponse) {
            $reader = [System.IO.StreamReader]::new($pipeClient, $utf8NoBom, $false, 1024, $true)
            $line = $reader.ReadLine()
            if (-not [string]::IsNullOrWhiteSpace($line)) {
                return ($line | ConvertFrom-Json)
            }
            return $null
        }
        return $true
    } catch {
        return $null
    } finally {
        if ($reader) { $reader.Dispose() }
        if ($writer) { $writer.Dispose() }
        if ($pipeClient) { $pipeClient.Dispose() }
    }
}

if (-not (Test-Path -LiteralPath $LauncherVbs)) {
    throw "Watchdog launcher not found: $LauncherVbs"
}

# 1. Pre-check config/repos.json before registering scheduled task
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "未找到配置文件 $ConfigPath。请先运行：npm.cmd run setup"
}
try {
    $cfgJson = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]::IsNullOrWhiteSpace($cfgJson.ownerOpenId) -or $cfgJson.ownerOpenId -like 'ou_your_*') {
        throw "config/repos.json 中的 ownerOpenId 尚未配置（仍为占位符）。请先运行：npm.cmd run setup"
    }
    if ([string]::IsNullOrWhiteSpace($cfgJson.appId) -or $cfgJson.appId -like 'cli_your_*') {
        throw "config/repos.json 中的 appId 尚未配置（仍为占位符）。请先运行：npm.cmd run setup"
    }
    $configuredPipe = $cfgJson.watchdog.pipeName
    if (-not [string]::IsNullOrWhiteSpace($configuredPipe)) {
        $PipeName = $configuredPipe -replace '^\\\\\.\\pipe\\', ''
    }
} catch {
    throw "配置文件校验失败：$($_.Exception.Message)"
}

# 2. Pre-check node.exe availability
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    $fallbackNodes = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    if ($fallbackNodes.Count -eq 0) {
        throw "未找到 node.exe（需要 Node >= 22）。请先安装 Node.js 并加入 PATH。"
    }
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
    -Description 'Start feishu-agy-copilot hidden watchdog tied to Feishu/Lark desktop lifecycle' `
    -Force | Out-Null

# 3. Stop any existing watchdog / copilot instances before starting a fresh one
$existingWatchdogs = @(Get-ProjectNodeProcesses -ScriptMarker 'feishu-watchdog.mjs')
$previousWatchdogPids = @($existingWatchdogs | ForEach-Object { [int]$_.ProcessId })

foreach ($proc in $existingWatchdogs) {
    try {
        Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped existing watchdog PID $($proc.ProcessId)."
    } catch {
        # Ignore already exited process
    }
}

if ($existingWatchdogs.Count -gt 0) {
    for ($i = 0; $i -lt 12; $i++) {
        $stillAlive = @(Get-ProjectNodeProcesses -ScriptMarker 'feishu-watchdog.mjs')
        if ($stillAlive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    }
}

$existingCopilots = @(Get-ProjectNodeProcesses -ScriptMarker 'src\index.mjs')
if ($existingCopilots.Count -gt 0) {
    $shutdownSent = Invoke-ControlPipeCommand -Name $PipeName -Command 'shutdown' -TimeoutMs 1500
    if ($shutdownSent) {
        Write-Host "Sent graceful shutdown to existing control pipe '\\.\pipe\$PipeName'."
    }
    for ($i = 0; $i -lt 24; $i++) {
        $remaining = @(Get-ProjectNodeProcesses -ScriptMarker 'src\index.mjs')
        if ($remaining.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    }
    $remainingCopilots = @(Get-ProjectNodeProcesses -ScriptMarker 'src\index.mjs')
    foreach ($proc in $remainingCopilots) {
        try {
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
            Write-Host "Force-stopped existing copilot PID $($proc.ProcessId)."
        } catch {
            # Ignore already exited process
        }
    }
}

# 4. Launch via Task Scheduler so the daemon runs outside the caller's Windows Job Object
Start-ScheduledTask -TaskName $TaskName

# 5. Verify a fresh watchdog PID (not in $previousWatchdogPids) and control-pipe liveness
$freshWatchdogPid = $null
for ($i = 0; $i -lt 32; $i++) {
    Start-Sleep -Milliseconds 250
    $watchdogs = @(Get-ProjectNodeProcesses -ScriptMarker 'feishu-watchdog.mjs')
    foreach ($proc in $watchdogs) {
        $procPid = [int]$proc.ProcessId
        if ($previousWatchdogPids -notcontains $procPid) {
            $freshWatchdogPid = $procPid
            break
        }
    }
    if ($null -ne $freshWatchdogPid) { break }
}

if ($null -ne $freshWatchdogPid) {
    $feishuRunning = @(Get-Process -Name Feishu, Lark -ErrorAction SilentlyContinue).Count -gt 0
    if ($feishuRunning) {
        $pipeReady = $false
        $copilotPid = $null
        for ($i = 0; $i -lt 24; $i++) {
            $ping = Invoke-ControlPipeCommand -Name $PipeName -Command 'ping' -TimeoutMs 500 -ReadResponse
            if ($null -ne $ping -and $ping.ok -eq $true) {
                $pipeReady = $true
                $copilotPid = $ping.pid
                break
            }
            Start-Sleep -Milliseconds 250
        }
        if ($pipeReady) {
            Write-Host "✅ 已注册并启动隐藏守护任务 '$TaskName'，新守护进程 PID=$freshWatchdogPid 在线，Copilot PID=$copilotPid 控制管道已就绪。"
        } else {
            Write-Warning "⚠️ 已启动新守护进程 PID=$freshWatchdogPid，但 6 秒内控制管道 '\\.\pipe\$PipeName' 尚未响应 ping，请检查 logs\\ 目录。"
        }
    } else {
        Write-Host "✅ 已注册并启动隐藏守护任务 '$TaskName'，新守护进程 PID=$freshWatchdogPid 已在线（当前未检测到飞书/Lark 桌面端，待启动后自动拉起 Copilot）。"
    }
} else {
    Write-Warning "⚠️ 已注册并触发计划任务 '$TaskName'，但 8 秒内未检测到新的守护进程存活。"
    if (Test-Path -LiteralPath $LauncherErrLog) {
        Write-Warning "请查看启动错误日志：$LauncherErrLog"
        Get-Content -LiteralPath $LauncherErrLog -Tail 10
    } else {
        Write-Warning "请先运行 npm.cmd run smoke 排查环境依赖，或检查 logs\\ 目录。"
    }
}

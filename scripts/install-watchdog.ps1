$ErrorActionPreference = 'Stop'

$TaskName = 'FeishuAgyCopilotWatchdog'
$LegacyTaskName = 'FeishuAgyCopilot'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$LauncherVbs = Join-Path $ProjectRoot 'scripts\feishu-watchdog-launcher.vbs'
$ConfigPath = Join-Path $ProjectRoot 'config\repos.json'
$LauncherErrLog = Join-Path $ProjectRoot 'logs\launcher-error.log'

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

Start-Process -FilePath $WscriptExe -ArgumentList @('//B', '//Nologo', $LauncherVbs) -WorkingDirectory $ProjectRoot -WindowStyle Hidden

# 3. Verify watchdog liveness (poll up to 4s)
$NormalizedRoot = [System.IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\', '/').ToLowerInvariant()
$watchdogAlive = $false
for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 250
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
    foreach ($proc in @($procs)) {
        $cmd = $proc.CommandLine
        if (-not [string]::IsNullOrWhiteSpace($cmd)) {
            $cmdLower = $cmd.Replace('/', '\').ToLowerInvariant()
            if ($cmdLower.Contains($NormalizedRoot) -and $cmdLower.Contains('feishu-watchdog.mjs')) {
                $watchdogAlive = $true
                break
            }
        }
    }
    if ($watchdogAlive) { break }
}

if ($watchdogAlive) {
    Write-Host "✅ 已注册并启动隐藏守护任务 '$TaskName'，守护进程已在线运行。"
} else {
    Write-Warning "⚠️ 已注册计划任务 '$TaskName'，但 4 秒内未检测到守护进程存活。"
    if (Test-Path -LiteralPath $LauncherErrLog) {
        Write-Warning "请查看启动错误日志：$LauncherErrLog"
        Get-Content -LiteralPath $LauncherErrLog -Tail 10
    } else {
        Write-Warning "请先运行 npm.cmd run smoke 排查环境依赖，或检查 logs\\ 目录。"
    }
}

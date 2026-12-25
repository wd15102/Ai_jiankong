# 注册/更新「萤石 session 自动续期」计划任务
# 2026-12-25: 任务动作改为 powershell.exe -EncodedCommand（不执行任何脚本文件），
# 避免 Windows 对未签名 .cmd/.bat/.vbs 弹「打开文件 - 安全警告 / 无法验证发布者」。
# 用法: powershell -ExecutionPolicy Bypass -File tools\ys7app_renew_task_register.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node -ErrorAction Stop).Source }
$script = Join-Path $root 'tools\ys7app_renew.js'
$logDir = Join-Path $root 'data\logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir 'ys7app_renew.log'
$inner = "cmd /c '""$node"" ""$script"" > ""$log"" 2>&1'"
$b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + $b64)
$trigger = New-ScheduledTaskTrigger -Once -At '2026-12-24T00:05:00' -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'YS7AppSessionRenew' -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
$t = Get-ScheduledTask -TaskName 'YS7AppSessionRenew'
Write-Host ('OK: ' + $t.TaskName + ' | ' + $t.Actions[0].Execute + ' | ' + $t.Triggers[0].Repetition.Interval + ' | ' + $t.Principal.LogonType)

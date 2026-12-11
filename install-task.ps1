#Requires -Version 5.1
<#
  install-task.ps1 — 把 sing-box 面板注册成开机自启的计划任务

  为什么用计划任务而不是启动项：
    · TUN 模式需要管理员权限，"最高权限"只有计划任务能给
    · 崩溃后能自动重启（RestartCount）
    · 不弹控制台窗口（wscript //B 包一层）

  用法：
    powershell -ExecutionPolicy Bypass -File install-task.ps1 -Now
    powershell -ExecutionPolicy Bypass -File install-task.ps1 -Uninstall
#>

[CmdletBinding()]
param(
  [string]$TaskName = 'SingboxPanel',
  # 默认就用脚本所在目录，整个目录搬到别处也能直接跑
  [string]$Root     = $(if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }),
  [switch]$Now,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$vbs = Join-Path $Root 'start-panel-hidden.vbs'

if ($Uninstall) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($t) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[ok] 已卸载计划任务: $TaskName" -ForegroundColor Green
  } else {
    Write-Host "[..] 计划任务不存在: $TaskName" -ForegroundColor Yellow
  }
  return
}

if (-not (Test-Path $vbs)) { throw "找不到启动器: $vbs" }

# 清理同名任务
$old = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($old) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //NoLogo `"$vbs`"" -WorkingDirectory $Root
$t1 = New-ScheduledTaskTrigger -AtLogOn
$t2 = New-ScheduledTaskTrigger -AtStartup
$set = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Days 365) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($t1, $t2) `
  -Settings $set -Principal $principal -Description 'sing-box 控制面板（Web UI + 内核守护）' | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
Write-Host "[ok] 已注册计划任务: $TaskName" -ForegroundColor Green
Write-Host "     触发器: 登录时 + 开机时"
Write-Host "     账户:   $env:USERDOMAIN\$env:USERNAME (最高权限)"
Write-Host "     动作:   wscript //B //NoLogo `"$vbs`""
Write-Host "     面板:   http://127.0.0.1:9091"

if ($Now) {
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 5
  $listen = (netstat -ano | Select-String ':9091\s+0.0.0.0:0\s+LISTENING')
  if ($listen) { Write-Host "[ok] 面板已启动并在监听 9091" -ForegroundColor Green }
  else { Write-Host "[!] 面板未监听 9091，查看日志: $Root\logs\panel-err.log" -ForegroundColor Yellow }
}

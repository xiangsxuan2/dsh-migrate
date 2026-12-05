# 注意：本文件必须存成 UTF-8 with BOM —— Windows PowerShell 5.1 会按本地代码页读它。
# 一键迁移 DSH 工作区目录：等 DSH 退出 -> 备份+迁移 -> 自动重开。
#
# 用法（在 DSH 完全退出后，或让脚本自己等）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File run.ps1 -Old "E:\旧名字" -New "E:\新名字"
#   powershell -NoProfile -ExecutionPolicy Bypass -File run.ps1 -Old "E:\旧" -New "E:\新" -DryRun
#
# 不带参数运行时会交互式询问两个路径。
#
# 注意：如果从这个 DSH 会话里启动，DSH 退出会连带杀掉子进程，所以要么
#   1) 先手动退出 DSH，再从普通终端/双击 .cmd 运行；或
#   2) 用 Start-Process -WindowStyle Hidden 把它脱钩出去再退出 DSH。
param(
  [string]$Old,
  [string]$New,
  [string]$DshRoot = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$Node,
  [string]$BackupDir,
  [string]$Exe,
  [int]$TimeoutMinutes = 120,
  [switch]$DryRun,
  [switch]$NoReopen,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$script = Join-Path $PSScriptRoot 'move-workspace.mjs'
$logDir = Join-Path $PSScriptRoot 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$log = Join-Path $logDir "move-$stamp.log"

function Note([string]$message) {
  $line = '[{0}] {1}' -f (Get-Date -Format 'HH:mm:ss'), $message
  Write-Host $line
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

Note "日志：$log"
Note "DSH 数据目录：$DshRoot"

if (-not $Old) { $Old = Read-Host '旧路径（当前工作区目录）' }
if (-not $New) { $New = Read-Host '新路径（改名/移动后的目录，必须还不存在）' }
$Old = $Old.Trim('"', ' ')
$New = $New.Trim('"', ' ')
if (-not $Old -or -not $New) { Note '没有给出完整路径，退出。'; exit 1 }

if (-not $Node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) {
    $Node = $cmd.Source
  } else {
    Note '找不到 node。请安装 Node.js（>= 22.15）或加 -Node 指定路径。'
    exit 1
  }
}
if (-not (Test-Path -LiteralPath $script)) { Note "找不到脚本：$script"; exit 1 }

# ---------------------------------------------------------------- 等 DSH 退出
$running = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if ($running -and -not $Force) {
  Note '检测到 DeepSeek Harness 正在运行：请从托盘图标右键 → 退出。开始等待……'
  $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Seconds 2
  }
  if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) {
    Note "等待超时（$TimeoutMinutes 分钟），没有做任何修改。"
    exit 1
  }
  Start-Sleep -Seconds 2
  Note 'DSH 已退出。'
} elseif ($running) {
  Note '-Force：DSH 还在运行，仍然继续（危险）。'
} else {
  Note 'DSH 当前没有运行。'
}

# ------------------------------------------------------------------- 执行迁移
$arguments = @($script, '--root', $DshRoot, '--old', $Old, '--new', $New)
if ($DryRun) { $arguments += '--dry' } else { $arguments += '--apply' }
if ($BackupDir) { $arguments += @('--backup-dir', $BackupDir) }
if ($Force) { $arguments += '--force' }

Note ('运行：node ' + ($arguments -join ' '))
$previousEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'   # node 往 stderr 写警告，别让 5.1 当成终止错误
& $Node @arguments 2>&1 | ForEach-Object {
  Write-Host $_
  Add-Content -LiteralPath $log -Value $_ -Encoding UTF8
}
$code = $LASTEXITCODE
$ErrorActionPreference = $previousEap
Note "move-workspace.mjs 退出码：$code"

# --------------------------------------------------------------------- 重开
if ($DryRun) {
  Note '预演结束，没有修改任何文件。确认无误后去掉 -DryRun 再跑一次。'
  exit 0
}

if ($code -ne 0) {
  Note '迁移没有成功完成，不自动重开 DSH。请查看上面的输出和备份目录。'
  exit $code
}

if ($NoReopen) {
  Note '按 -NoReopen 要求，不重开 DSH。'
  exit 0
}

if (-not $Exe) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
    (Join-Path $env:ProgramFiles 'DeepSeek Harness\DeepSeek Harness.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness\DeepSeek Harness.exe')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
  $Exe = $candidates | Select-Object -First 1
}

if ($Exe) {
  Note "重新打开 DeepSeek Harness：$Exe"
  Start-Process -FilePath $Exe
} else {
  Note '没找到 DeepSeek Harness 的安装路径，请手动打开。'
}

Note '结束'
exit 0

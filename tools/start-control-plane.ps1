# 控制面一键启动：Docker 引擎 -> PG 容器 -> API 进程，最后自检。
# 用法：
#   .\tools\start-control-plane.ps1            # 起来（幂等）
#   .\tools\start-control-plane.ps1 -Status    # 只看状态
#   .\tools\start-control-plane.ps1 -Stop      # 只停 API
# 背景：DSH Desktop 重启会让 Docker 引擎退出，PG 与控制面跟着没，
# 远端就会看到 "TCP 7788: False / HTTP 000"，像对端整台掉线（实测 2026-12-30）。

[CmdletBinding()]
param(
  [switch]$Status,
  [switch]$Stop
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$apiLog = Join-Path $repo 'dist\api.out'
$apiErr = Join-Path $repo 'dist\api.err'

function Step($text) { Write-Host "-> $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "   OK  $text" -ForegroundColor Green }
function Warn2($text) { Write-Host "   ..  $text" -ForegroundColor Yellow }

function Test-Port([int]$port) {
  try {
    return (Test-NetConnection -ComputerName 127.0.0.1 -Port $port -WarningAction SilentlyContinue).TcpTestSucceeded
  } catch { return $false }
}

function Get-ApiPid {
  $conn = Get-NetTCPConnection -LocalPort 7788 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { return [int]$conn.OwningProcess }
  return 0
}

function Show-Status {
  $engine = docker ps 2>&1 | Out-String
  $engineOk = $engine -notmatch 'failed to connect|cannot find the file|error during connect'
  $pg = 0
  if ($engineOk) { $pg = (Test-Port 55432) }
  $api = Get-ApiPid
  Write-Host ''
  Write-Host '控制面状态' -ForegroundColor White
  Write-Host ("  Docker 引擎 : " + $(if ($engineOk) { 'running' } else { 'stopped' }))
  Write-Host ("  PG 55432    : " + $(if ($pg) { 'reachable' } else { 'down' }))
  Write-Host ("  API 7788    : " + $(if ($api) { "pid $api" } else { 'down' }))
  if ($api) {
    try {
      $card = Invoke-WebRequest -Uri 'http://127.0.0.1:7788/.well-known/agent-card.json' -UseBasicParsing -TimeoutSec 5
      Write-Host ("  agent-card  : HTTP " + $card.StatusCode)
    } catch { Write-Host '  agent-card  : unreachable' }
    try {
      $tasks = Invoke-RestMethod -Uri 'http://127.0.0.1:7788/api/roam/v1/tasks?limit=1' -Headers @{ authorization = 'Bearer roam-local' } -TimeoutSec 5
      Write-Host ("  任务板      : " + $tasks.data.items.Count + ' 条（取样）')
    } catch { Write-Host '  任务板      : query failed' }
  }
  Write-Host ''
}

if ($Status) { Show-Status; exit 0 }

if ($Stop) {
  $api = Get-ApiPid
  if ($api) { Stop-Process -Id $api -Force; Step "已停止 API pid $api" } else { Step 'API 本来就没在跑' }
  exit 0
}

# 1) Docker 引擎
Step 'docker engine'
$probe = docker ps 2>&1 | Out-String
if ($probe -match 'failed to connect|cannot find the file|error during connect') {
  try { Start-Service com.docker.service -ErrorAction SilentlyContinue } catch { }
  $exe = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
  if (Test-Path $exe) { Start-Process -FilePath $exe -WindowStyle Minimized -ErrorAction SilentlyContinue }
  $ready = $false
  foreach ($i in 1..18) {
    Start-Sleep -Seconds 5
    $p2 = docker ps 2>&1 | Out-String
    if ($p2 -notmatch 'failed to connect|cannot find the file|error during connect') { $ready = $true; Ok ("引擎就绪（" + ($i * 5) + ' 秒）'); break }
  }
  if (-not $ready) { throw '90 秒内 Docker 引擎未就绪，请手动启动 Docker Desktop' }
} else {
  Ok '引擎已在运行'
}

# 2) PG 容器
Step 'postgres container'
$pgRunning = (docker ps --filter 'name=dsh-roam-pg' --format '{{.Names}}' 2>&1 | Out-String)
if ($pgRunning -notmatch 'dsh-roam-pg') {
  docker start dsh-roam-pg 2>&1 | Out-Null
  foreach ($i in 1..12) {
    Start-Sleep -Seconds 2
    if (Test-Port 55432) { break }
  }
}
if (-not (Test-Port 55432)) { throw 'PG 55432 仍不可连（容器日志：docker logs dsh-roam-pg）' }
Ok 'PG 55432 可连'

# 3) API
Step 'roam api'
$api = Get-ApiPid
if ($api) {
  Ok "API 已在跑（pid $api）"
} else {
  if (-not (Test-Path (Join-Path $repo 'dist'))) { New-Item -ItemType Directory -Path (Join-Path $repo 'dist') -Force | Out-Null }
  $env:ROAM_STORE = 'pg'
  $env:ROAM_BIND_HOST = '0.0.0.0'
  $env:PORT = '7788'
  $env:DATABASE_URL = 'postgres://roam:roam@127.0.0.1:55432/roam'
  $env:ROAM_PUBLIC_BASE_URL = 'http://172.28.14.18:7788'
  $env:ROAM_TOKENS = 'roam-local=dsh:desktop:JA093188|tenant-default|task.read,task.write'
  Start-Process -FilePath 'node' `
    -ArgumentList '--experimental-strip-types', 'apps/roam-api/src/index.ts' `
    -WorkingDirectory $repo -WindowStyle Hidden `
    -RedirectStandardOutput $apiLog -RedirectStandardError $apiErr | Out-Null
  foreach ($i in 1..20) {
    Start-Sleep -Seconds 1
    if (Get-ApiPid) { break }
  }
  $api = Get-ApiPid
  if (-not $api) {
    Warn2 "API 没起来，看日志：$apiErr"
    Get-Content $apiErr -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "      $_" }
    exit 1
  }
  Ok "API 已启动（pid $api）"
}

# 4) 自检
Step 'self check'
$ok = $true
if (-not (Test-Port 7788)) { Warn2 'TCP 7788 不通'; $ok = $false } else { Ok 'TCP 7788 通' }
try {
  $card = Invoke-WebRequest -Uri 'http://127.0.0.1:7788/.well-known/agent-card.json' -UseBasicParsing -TimeoutSec 8
  Ok ("agent-card HTTP " + $card.StatusCode)
} catch { Warn2 'agent-card 取不到'; $ok = $false }

if ($ok) { Write-Host ''; Write-Host '控制面就绪：http://172.28.14.18:7788' -ForegroundColor Green }
exit $(if ($ok) { 0 } else { 1 })

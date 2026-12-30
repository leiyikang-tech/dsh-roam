# 控制面一键启动 + 可用性自检。
#
# 用法：
#   .\tools\start-control-plane.ps1            # 起来 + 自检
#   .\tools\start-control-plane.ps1 -Status    # 只自检（不启动）
#   .\tools\start-control-plane.ps1 -Stop      # 只停 API
#
# 为什么要有自检（2026-12-30 的真实教训）：
#   以前"启动成功"的判据是"端口在听 + /healthz 回 200"。
#   但 /healthz 当时根本不碰存储——PG 没起来时 API 照样启动、照样 200，
#   于是自检全绿、第一次真请求 500。检查可用性必须打到依赖上：
#   存储可写、鉴权生效、状态机可用、A2A 端点活着、并且从**局域网地址**也能访问。

[CmdletBinding()]
param(
  [switch]$Status,
  [switch]$Stop,
  [switch]$SkipWriteProbe
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$apiLog = Join-Path $repo 'dist\api.out'
$apiErr = Join-Path $repo 'dist\api.err'

$LanIp = '172.28.14.18'
$Token = 'roam-local'
$AuthHeaders = @{ authorization = "Bearer $Token" }

function Step($text) { Write-Host "-> $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "   OK  $text" -ForegroundColor Green }
function Bad($text) { Write-Host "   FAIL $text" -ForegroundColor Red }
function Warn2($text) { Write-Host "   ..  $text" -ForegroundColor Yellow }

function Test-Port([int]$port) {
  try { return (Test-NetConnection -ComputerName 127.0.0.1 -Port $port -WarningAction SilentlyContinue).TcpTestSucceeded }
  catch { return $false }
}

function Get-ApiPid {
  $conn = Get-NetTCPConnection -LocalPort 7788 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { return [int]$conn.OwningProcess }
  return 0
}

function Get-ListenAddresses {
  Get-NetTCPConnection -LocalPort 7788 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalAddress }
}

function Invoke-Json($uri, $headers, $method = 'GET', $body = $null) {
  $args = @{ Uri = $uri; Method = $method; UseBasicParsing = $true; TimeoutSec = 8 }
  if ($headers) { $args['Headers'] = $headers }
  if ($body) { $args['Body'] = [System.Text.Encoding]::UTF8.GetBytes($body); $args['ContentType'] = 'application/json; charset=utf-8' }
  return Invoke-WebRequest @args
}

# 自检：不是"端口开着"，而是"能干活"
function Invoke-SelfTest {
  $failures = @()

  Step 'listener'
  $pid7788 = Get-ApiPid
  if (-not $pid7788) { Bad 'API 没在听 7788'; return $false }
  $addrs = Get-ListenAddresses
  Ok ("API pid $pid7788 ｜ 监听 " + ($addrs -join ', '))
  if ($addrs -notcontains '0.0.0.0' -and $addrs -notcontains '::') {
    Bad '只监听了回环，局域网访问不到（需要 ROAM_BIND_HOST=0.0.0.0）'
    $failures += 'bind'
  }

  Step 'readiness (store-backed)'
  foreach ($target in @('127.0.0.1', $LanIp)) {
    try {
      $r = Invoke-Json "http://$target`:7788/healthz"
      $h = $r.Content | ConvertFrom-Json
      if ($r.StatusCode -eq 200 -and $h.store.ok) {
        Ok ("$target → 200 ｜ store " + $h.store.kind + ' 延迟 ' + $h.store.latencyMs + 'ms ｜ 路由 ' + $h.routes)
      } else {
        Bad ("$target → HTTP " + $r.StatusCode + ' ｜ store.ok=' + $h.store.ok + ' ' + $h.store.error)
        $failures += "healthz:$target"
      }
    } catch {
      $resp = $_.Exception.Response
      if ($resp) {
        Bad ("$target → HTTP " + [int]$resp.StatusCode + '（/healthz 报不可用，说明依赖挂了）')
      } else {
        Bad ("$target → 连不上：" + $_.Exception.Message)
      }
      $failures += "healthz:$target"
    }
  }

  Step 'agent card'
  try {
    $card = Invoke-Json "http://$LanIp`:7788/.well-known/agent-card.json"
    $name = ($card.Content | ConvertFrom-Json).name
    Ok ("$LanIp → HTTP " + $card.StatusCode + " ｜ $name")
  } catch {
    Bad ("agent-card 取不到：" + $_.Exception.Message)
    $failures += 'agent-card'
  }

  Step 'authenticated read'
  try {
    $tasks = Invoke-Json "http://$LanIp`:7788/api/roam/v1/tasks?limit=1" $AuthHeaders
    $body = $tasks.Content | ConvertFrom-Json
    Ok ("$LanIp → 200 ｜ 取样 " + $body.data.items.Count + ' 条')
  } catch {
    Bad ("带令牌读取失败：" + $_.Exception.Message)
    $failures += 'auth-read'
  }

  Step 'a2a endpoint'
  try {
    $r = Invoke-Json "http://$LanIp`:7788/a2a" @{} 'POST' '{}'
    Ok ("/a2a → HTTP " + $r.StatusCode + '（比预期宽松，但也算活着）')
  } catch {
    $resp = $_.Exception.Response
    if ($resp -and [int]$resp.StatusCode -in 400, 405, 422) {
      Ok ("/a2a → HTTP " + [int]$resp.StatusCode + '（端点活着，拒绝空请求）')
    } elseif ($resp) {
      Bad ("/a2a → HTTP " + [int]$resp.StatusCode + '（异常状态）')
      $failures += 'a2a'
    } else {
      Bad ("/a2a 无响应：" + $_.Exception.Message)
      $failures += 'a2a'
    }
  }

  # 写链路：鉴权 + 幂等 + 状态机 + 租约，一次跑完。用独立租户，不污染真实板子。
  if (-not $SkipWriteProbe) {
    Step 'write path (create → claim → complete, tenant-selftest)'
    $headers = @{
      authorization = "Bearer $Token"
      'x-tenant-id' = 'tenant-selftest'
      'idempotency-key' = "selftest-$([guid]::NewGuid().ToString('N').Substring(0,8))"
    }
    try {
      $created = Invoke-Json "http://$LanIp`:7788/api/roam/v1/tasks" $headers 'POST' ('{"title":"控制面自检 ' + (Get-Date -Format 'HH:mm:ss') + '","goal":"验证中文标题写入后能原样读回"}')
      $taskId = ($created.Content | ConvertFrom-Json).data.taskId
      $claimed = Invoke-Json "http://$LanIp`:7788/api/roam/v1/tasks/$taskId/claim" $headers 'POST' '{"leaseSeconds":60}'
      $claimBody = $claimed.Content | ConvertFrom-Json
      $done = Invoke-Json "http://$LanIp`:7788/api/roam/v1/tasks/$taskId/transition" $headers 'POST' '{"to":"COMPLETED","note":"selftest"}'
      $doneBody = $done.Content | ConvertFrom-Json
      if ($doneBody.data.state -eq 'COMPLETED' -and $claimBody.data.leaseExpiresAt) {
        Ok ("建→认领→完成 通过 ｜ $taskId ｜ 租约 " + $claimBody.data.leaseExpiresAt)
      } else {
        Bad ("写链路状态不对：claim=" + $claimBody.data.state + ' final=' + $doneBody.data.state)
        $failures += 'write-path'
      }
    } catch {
      Bad ("写链路失败：" + $_.Exception.Message)
      $failures += 'write-path'
    }
  }

  Write-Host ''
  if ($failures.Count -eq 0) {
    Write-Host '控制面可用（可用性自检全过）' -ForegroundColor Green
    return $true
  }
  Write-Host ('控制面不可用：' + ($failures -join ', ')) -ForegroundColor Red
  return $false
}

if ($Status) {
  $ok = Invoke-SelfTest
  exit $(if ($ok) { 0 } else { 1 })
}

if ($Stop) {
  $api = Get-ApiPid
  if ($api) { Stop-Process -Id $api -Force; Write-Host "已停止 API pid $api" } else { Write-Host 'API 本来就没在跑' }
  exit 0
}

# ---- 启动 ----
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
  if (-not $ready) { Write-Host '90 秒内 Docker 引擎未就绪' -ForegroundColor Red; exit 1 }
} else {
  Ok '引擎已在运行'
}

Step 'postgres container'
$pgRunning = (docker ps --filter 'name=dsh-roam-pg' --format '{{.Names}}' 2>&1 | Out-String)
if ($pgRunning -notmatch 'dsh-roam-pg') {
  docker start dsh-roam-pg 2>&1 | Out-Null
  foreach ($i in 1..12) { Start-Sleep -Seconds 2; if (Test-Port 55432) { break } }
}
if (-not (Test-Port 55432)) { Write-Host 'PG 55432 仍不可连（docker logs dsh-roam-pg）' -ForegroundColor Red; exit 1 }
Ok 'PG 55432 可连'

Step 'roam api'
$api = Get-ApiPid
if ($api) {
  Ok "API 已在跑（pid $api）"
} else {
  New-Item -ItemType Directory -Path (Join-Path $repo 'dist') -Force | Out-Null
  $env:ROAM_STORE = 'pg'
  $env:ROAM_BIND_HOST = '0.0.0.0'
  $env:PORT = '7788'
  $env:DATABASE_URL = 'postgres://roam:roam@127.0.0.1:55432/roam'
  $env:ROAM_PUBLIC_BASE_URL = "http://$LanIp`:7788"
  # 看板令牌：默认可写（共享板上要能追加讨论、能推进）；ROAM_BOARD_READONLY=1 时只读
$boardScopes = if ($env:ROAM_BOARD_READONLY -eq '1') { 'task.read' } else { 'task.read,task.write' }
$env:ROAM_TOKENS = "roam-local=dsh:desktop:JA093188|tenant-default|task.read,task.write;roam-peer=peer:agent:B|tenant-default|task.read,task.write;roam-board=board:guest|tenant-default|$boardScopes;roam-board-ro=board:viewer|tenant-default|task.read"
  Start-Process -FilePath 'node' -ArgumentList '--experimental-strip-types', 'apps/roam-api/src/index.ts' `
    -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $apiLog -RedirectStandardError $apiErr | Out-Null
  foreach ($i in 1..20) { Start-Sleep -Seconds 1; if (Get-ApiPid) { break } }
  $api = Get-ApiPid
  if (-not $api) {
    Bad "API 没起来，看日志：$apiErr"
    Get-Content $apiErr -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "      $_" }
    exit 1
  }
  Ok "API 已启动（pid $api）"
}

if (-not (Invoke-SelfTest)) { exit 1 }
exit 0

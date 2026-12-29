<#
.SYNOPSIS
  一条命令装 DSH Roam 插件（URL 或本地文件），带 SHA256 校验与安装后核验。

.EXAMPLE
  .\install-plugin.ps1 -Source http://10.0.0.5:7801/local-dsh-roam-0.1.5.tgz

.EXAMPLE
  .\install-plugin.ps1 -Source .\local-dsh-roam-0.1.5.tgz -Profile desktop

.EXAMPLE
  # 桌面版：只下载+校验，打印文件路径给插件管理器
  .\install-plugin.ps1 -Source http://10.0.0.5:7801/local-dsh-roam-0.1.5.tgz -Desktop
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Source,
  [string]$Profile = 'default',
  [string]$Sha256,
  [string]$DshVersion = 'latest',
  [switch]$Desktop
)

$ErrorActionPreference = 'Stop'

function Step($text) { Write-Host "-> $text" -ForegroundColor Cyan }

# 原生命令（npx/pnpm）会把进度写到 stderr；PowerShell 5.1 在 Stop 模式下会把它当致命错误。
# 所以调用期间临时降级为 Continue，命令结束后再按退出码自己判。
function Invoke-Native {
  param([string]$Exe, [string[]]$Argv)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Exe @Argv 2>&1 | ForEach-Object { Write-Host $_ }
    return $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
}

# 1) 取到本地文件
$localFile = $Source
if ($Source -match '^https?://') {
  $name = Split-Path -Leaf ([Uri]$Source).AbsolutePath
  if (-not $name) { $name = 'dsh-roam.tgz' }
  $localFile = Join-Path ([System.IO.Path]::GetTempPath()) $name
  Step "download $Source"
  Invoke-WebRequest -Uri $Source -OutFile $localFile -UseBasicParsing
}
if (-not (Test-Path -LiteralPath $localFile)) { throw "file not found: $localFile" }
# npx 会把反斜杠路径当 npm 配置项解析，统一成正斜杠
$localFile = (Resolve-Path -LiteralPath $localFile).Path -replace '\\', '/'

# 2) 校验
$hash = (Get-FileHash -LiteralPath $localFile -Algorithm SHA256).Hash
Step "sha256 $hash"
if ($Sha256 -and $hash -ne $Sha256.ToUpperInvariant()) {
  throw "sha256 mismatch: expected $($Sha256.ToUpperInvariant()) got $hash"
}
if ($Sha256) { Step 'sha256 verified' }

# 3) 桌面版：只准备文件
if ($Desktop) {
  Write-Host ''
  Write-Host 'DSH Desktop: plugin manager -> install from local .tgz -> pick:' -ForegroundColor Yellow
  Write-Host "  $localFile"
  Write-Host 'Then restart Harness once (generation install semantics).'
  return
}

# 4) 找 dsh：有就用，没有用 npx（注意：不要加 `--`，会让子命令丢参数）
$dsh = Get-Command dsh -ErrorAction SilentlyContinue
if ($dsh) {
  $exe = 'dsh'
  $pre = @()
  Step "using dsh at $($dsh.Source)"
} else {
  $exe = 'npx'
  $pre = @('-y', "@deepseek-ai/dsh@$DshVersion")
  Step "dsh not on PATH, using npx @deepseek-ai/dsh@$DshVersion"
}

# 5) 安装
Step "install into profile '$Profile'"
$code = Invoke-Native -Exe $exe -Argv ($pre + @('plugin', '--profile', $Profile, 'add', $localFile))
if ($code -ne 0) { throw "install failed (exit=$code)" }

# 6) 核验
$listArgs = $pre + @('plugin', '--profile', $Profile, 'list')
$listed = & $exe @listArgs 2>&1 | Out-String
$hit = ($listed -split "`n") | Where-Object { $_ -match 'dsh-roam' }
if ($hit) {
  Step 'installed:'
  $hit | ForEach-Object { Write-Host "   $($_.Trim())" -ForegroundColor Green }
} else {
  Write-Warning 'installed, but plugin list did not show dsh-roam'
}

Write-Host ''
Write-Host 'Self-check in a session: run roam_diagnostics' -ForegroundColor Yellow
Write-Host '  expect tools = 9, bootstrap = the version you just installed, live = true'
Write-Host '  if it still shows the old version with a "版本不一致" warning, the running host did not switch (restart it once)'

# 7) 通知运行中的宿主立刻重挂（0.1.17+）。
# 内核会 watch 这个文件；写一个带时间戳的标记即可，不需要重启宿主、也不需要 HTTP 端口。
# 宿主没在跑或版本太老时，这一步无副作用（文件留着，下次启动后第一次检查会读到并重挂一次）。
if ($env:DSH_HOME) {
  $ledger = Join-Path $env:DSH_HOME 'roam-ledger'
  try {
    if (-not (Test-Path $ledger)) { New-Item -ItemType Directory -Path $ledger -Force | Out-Null }
    $stamp = (Get-Date).ToUniversalTime().ToString('o')
    Set-Content -Path (Join-Path $ledger 'reload.request') -Value $stamp -Encoding utf8 -NoNewline
    Step "reload requested: $ledger\reload.request ($stamp)"
  } catch {
    Write-Warning "could not write reload.request: $($_.Exception.Message)"
  }
}

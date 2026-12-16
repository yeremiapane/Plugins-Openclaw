<#
.SYNOPSIS
  Pasang peer SuperLink tanpa Docker (Windows). Satu perintah: pasang paket, join, daftar layanan.

.EXAMPLE
  $env:SUPERLINK_A2A_BEARER = '<bearer agent lokal>'
  .\install-peer.ps1 -Token <token undangan> -Hub https://hub.contoh.com -A2aUrl http://127.0.0.1:18789 -Package .\openclaw-superlink-1.27.0.tgz

  -Package boleh path .tgz atau URL https. Tanpa -Package dipakai rilis GitHub terbaru.
  Bearer dibaca dari variabel lingkungan agar tidak masuk riwayat shell.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Token,
  [Parameter(Mandatory)][string]$Hub,
  [Parameter(Mandatory)][string]$A2aUrl,
  [string]$Package = '',
  [string]$Repo = 'yeremiapane/Plugins-Openclaw',
  [switch]$NoService
)
$ErrorActionPreference = 'Stop'
function Fail($m) { Write-Error $m; exit 1 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js >= 22 belum terpasang (winget install OpenJS.NodeJS.LTS).' }
if ([int](node -p "process.versions.node.split('.')[0]") -lt 22) { Fail 'Node.js >= 22 diperlukan.' }
if (-not $env:SUPERLINK_A2A_BEARER) { Fail 'Set $env:SUPERLINK_A2A_BEARER (bearer A2A agent lokal) sebelum menjalankan.' }

$tmp = $null
if (-not $Package) {
  $rel = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest"
  $asset = $rel.assets | Where-Object { $_.name -like 'openclaw-superlink-*.tgz' } | Select-Object -First 1
  if (-not $asset) { Fail 'Rilis terbaru tidak punya paket .tgz; berikan -Package.' }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) $asset.name
  Invoke-WebRequest $asset.browser_download_url -OutFile $tmp
  $sums = ($rel.assets | Where-Object name -eq 'SHA256SUMS' | Select-Object -First 1)
  if ($sums) {
    $line = ((Invoke-WebRequest $sums.browser_download_url -UseBasicParsing).Content -split "`n" | Where-Object { $_ -match [regex]::Escape($asset.name) } | Select-Object -First 1)
    if ($line -and $line.Trim().Split(' ')[0] -ne (Get-FileHash $tmp -Algorithm SHA256).Hash.ToLower()) { Fail 'Checksum paket tidak cocok; dibatalkan.' }
  }
  $Package = $tmp
} elseif ($Package -match '^https://') {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) 'openclaw-superlink.tgz'
  Invoke-WebRequest $Package -OutFile $tmp; $Package = $tmp
}

npm install -g --omit=dev $Package
if ($LASTEXITCODE) { Fail 'npm install gagal' }
$bin = Join-Path (npm prefix -g) 'superlink-peer.cmd'
if (-not (Test-Path $bin)) { $bin = 'superlink-peer' }

$env:SUPERLINK_A2A_URL = $A2aUrl
$env:SUPERLINK_NO_AUTORUN = '1'
& $bin join --token $Token --hub $Hub
if ($LASTEXITCODE) { Fail 'join gagal (token undangan salah/kedaluwarsa, atau Hub tidak terjangkau).' }
if (-not $NoService) {
  & $bin service install --start
  if ($LASTEXITCODE) { Fail 'pendaftaran layanan gagal' }
}
if ($tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
Write-Host "Selesai. Minta owner menyetujui pairing di dashboard; peer terhubung otomatis setelahnya."
Write-Host "Cek: $bin status ; $bin service status"

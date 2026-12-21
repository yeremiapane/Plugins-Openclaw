<#
.SYNOPSIS
  Pasang SuperLink Hub tanpa Docker (Windows). Satu perintah.

.EXAMPLE
  .\install-hub.ps1 -OwnerPublicKey <hasil "superlink-owner whoami">
  .\install-hub.ps1 -OwnerPublicKey <key> -PgUrl "postgres://user:pass@127.0.0.1:5432/superlink?sslmode=disable"

  Tanpa -PgUrl, skrip membuat instance PostgreSQL privat (butuh binary PostgreSQL
  terpasang: initdb, pg_ctl, psql). Dengan -PgUrl, skrip memakai database yang sudah ada.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$OwnerPublicKey,
  [string]$OwnerId = 'owner',
  [string]$Dir = (Join-Path $env:LOCALAPPDATA 'SuperLink'),
  [string]$PgUrl = '',
  [string]$PgBin = '',
  [int]$PgPort = 55432,
  [string]$Bind = '127.0.0.1:8080',
  [string]$Binary = '',
  [string]$ReleaseTag = '',
  [string]$Repo = 'yeremiapane/Plugins-Openclaw',
  [switch]$NoService
)
$ErrorActionPreference = 'Stop'
function Fail($m) { Write-Error $m; exit 1 }
function Rand([int]$n) { $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $b }
function Lock($p) {
  $perm = if (Test-Path $p -PathType Container) { '(OI)(CI)(F)' } else { '(F)' }
  icacls $p /inheritance:r /grant:r "${env:USERNAME}:$perm" | Out-Null
}

if ($OwnerPublicKey -notmatch '^[A-Za-z0-9_-]{43}$') { Fail 'OwnerPublicKey harus base64url 43 karakter (lihat: superlink-owner whoami).' }
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
Lock $Dir
New-Item -ItemType Directory -Force -Path "$Dir\bin", "$Dir\data" | Out-Null

# --- 1. binary Hub ---
$exe = "$Dir\bin\superlink-hub.exe"
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..') -ErrorAction SilentlyContinue
if ($Binary) { Copy-Item $Binary $exe -Force }
elseif ($repoRoot -and (Test-Path "$repoRoot\apps\hub\go.mod") -and (Get-Command go -ErrorAction SilentlyContinue)) {
  Write-Host 'Build Hub dari source...'
  Push-Location "$repoRoot\apps\hub"; try { $env:CGO_ENABLED = '0'; go build -trimpath -o $exe ./cmd/superlink-hub; if ($LASTEXITCODE) { Fail 'go build gagal' } } finally { Pop-Location }
} else {
  $tag = $ReleaseTag
  if (-not $tag) { $tag = (Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest").tag_name }
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
  if ($arch -ne 'amd64') { Fail 'Rilis Windows hanya tersedia untuk amd64; build dari source.' }
  $name = "superlink-$tag-windows-amd64.zip"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("sl-" + [guid]::NewGuid()); New-Item -ItemType Directory $tmp | Out-Null
  Invoke-WebRequest "https://github.com/$Repo/releases/download/$tag/$name" -OutFile "$tmp\$name"
  Invoke-WebRequest "https://github.com/$Repo/releases/download/$tag/SHA256SUMS" -OutFile "$tmp\SHA256SUMS"
  $want = (Select-String -Path "$tmp\SHA256SUMS" -Pattern ([regex]::Escape($name))).Line.Split(' ')[0]
  $got = (Get-FileHash "$tmp\$name" -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $got) { Fail "Checksum $name tidak cocok; dibatalkan." }
  Expand-Archive "$tmp\$name" $tmp -Force
  Copy-Item (Get-ChildItem $tmp -Recurse -Filter superlink-hub.exe | Select-Object -First 1).FullName $exe -Force
  Remove-Item $tmp -Recurse -Force
}
if (-not (Test-Path $exe)) { Fail 'Binary Hub tidak ditemukan.' }

# --- 2. PostgreSQL ---
$pgStart = ''
if (-not $PgUrl) {
  if (-not $PgBin) {
    $PgBin = (Get-ChildItem 'C:\Program Files\PostgreSQL' -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName 'bin' } | Where-Object { Test-Path "$_\initdb.exe" } | Select-Object -First 1)
    if (-not $PgBin) { $c = Get-Command initdb.exe -ErrorAction SilentlyContinue; if ($c) { $PgBin = Split-Path $c.Source } }
  }
  if (-not $PgBin -or -not (Test-Path "$PgBin\initdb.exe")) { Fail 'PostgreSQL belum terpasang. Pasang PostgreSQL 14+ (winget install PostgreSQL.PostgreSQL) atau berikan -PgUrl ke database yang ada.' }
  $pgData = "$Dir\pgdata"
  $pgPass = [Convert]::ToBase64String((Rand 24)).TrimEnd('=').Replace('+', 'a').Replace('/', 'b')
  if (-not (Test-Path "$pgData\PG_VERSION")) {
    $pw = New-TemporaryFile; Set-Content $pw $pgPass -NoNewline
    & "$PgBin\initdb.exe" -D $pgData -U superlink -A scram-sha-256 --pwfile=$pw -E UTF8 | Out-Null
    Remove-Item $pw -Force
    if ($LASTEXITCODE) { Fail 'initdb gagal' }
    Lock $pgData
    # kata sandi hanya dipakai lewat URL di hub.env
    Set-Content "$Dir\.pgpass.tmp" $pgPass -NoNewline
  } elseif (Test-Path "$Dir\hub.env") { $pgPass = $null } else { Fail "$pgData sudah ada tetapi hub.env tidak; hapus folder itu atau pakai -PgUrl." }
  if ($pgPass) { $PgUrl = "postgres://superlink:$pgPass@127.0.0.1:$PgPort/superlink?sslmode=disable" }
  # Start-Process, bukan pipe: postgres mewarisi stdout dan membuat "| Out-Null" menggantung.
  $q = '"'
  $pgArgs = "-D $q$pgData$q -o $q-p $PgPort -c listen_addresses=127.0.0.1$q -l $q$Dir\pg.log$q -w start"
  $pgStart = "Start-Process -FilePath '$PgBin\pg_ctl.exe' -ArgumentList '$($pgArgs.Replace("'","''"))' -WindowStyle Hidden"
  $pgWait = "for (`$t = 0; `$t -lt 60 -and -not (Get-NetTCPConnection -LocalPort $PgPort -State Listen -ErrorAction SilentlyContinue); `$t++) { Start-Sleep 1 }"
  if (-not (Get-NetTCPConnection -LocalPort $PgPort -State Listen -ErrorAction SilentlyContinue)) { Invoke-Expression $pgStart; Invoke-Expression $pgWait }
  if ($pgPass) {
    $env:PGPASSWORD = $pgPass
    & "$PgBin\psql.exe" -h 127.0.0.1 -p $PgPort -U superlink -d postgres -tAc 'create database superlink' | Out-Null
    Remove-Item Env:PGPASSWORD; Remove-Item "$Dir\.pgpass.tmp" -Force -ErrorAction SilentlyContinue
  }
}

# --- 3. konfigurasi (rahasia dibuat sekali, tidak ditimpa) ---
$envFile = "$Dir\hub.env"
$token = $null
if (-not (Test-Path $envFile)) {
  $token = [Convert]::ToBase64String((Rand 32)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $sha = (-join ((New-Object Security.Cryptography.SHA256Managed).ComputeHash([Text.Encoding]::UTF8.GetBytes($token)) | ForEach-Object { $_.ToString('x2') }))
  $lines = @(
    "DATABASE_URL=$PgUrl", "HUB_BIND_ADDR=$Bind", "HUB_OWNER_ID=$OwnerId",
    "HUB_OWNER_API_TOKEN_SHA256=$sha", "HUB_OWNER_GRANT_SECRET=$([Convert]::ToBase64String((Rand 48)))",
    "HUB_OWNER_PUBLIC_KEY=$OwnerPublicKey", "HUB_ATTACHMENT_STORAGE_DIR=$Dir\data\attachments"
  )
  Set-Content $envFile $lines -Encoding ASCII; Lock $envFile
}

# --- 4. launcher + layanan ---
$run = "$Dir\run-hub.ps1"
$body = @'
$ErrorActionPreference = 'Stop'
$d = Split-Path $MyInvocation.MyCommand.Path
Get-Content "$d\hub.env" | Where-Object { $_ -match '^[A-Za-z_][A-Za-z0-9_]*=' } | ForEach-Object { $k, $v = $_ -split '=', 2; Set-Item "Env:$k" $v }
'@
if ($pgStart) { $body += "`nif (-not (Get-NetTCPConnection -LocalPort $PgPort -State Listen -ErrorAction SilentlyContinue)) { $pgStart; $pgWait }`n" }
$body += "& `"`$d\bin\superlink-hub.exe`" *>> `"`$d\hub.log`"`n"
Set-Content $run $body -Encoding ASCII

if (-not $NoService) {
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$run`""
  $trg = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $set = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable
  Register-ScheduledTask -TaskName 'SuperLinkHub' -Action $act -Trigger $trg -Settings $set -Force | Out-Null
  Start-ScheduledTask -TaskName 'SuperLinkHub'
} else { Start-Process powershell -ArgumentList '-NoProfile', '-File', $run -WindowStyle Hidden }

# --- 5. cek siap ---
$hostPort = $Bind -replace '^0\.0\.0\.0', '127.0.0.1'
$ok = $false
for ($i = 0; $i -lt 40 -and -not $ok; $i++) {
  Start-Sleep 1
  try { $ok = (Invoke-WebRequest "http://$hostPort/readyz" -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch {}
}
if (-not $ok) { Fail "Hub belum siap. Lihat $Dir\hub.log" }
Write-Host "`nHub siap di http://$hostPort (konfigurasi: $envFile)"
if ($token) {
  Write-Host "Token API owner (tampil SEKALI, simpan di tempat aman, jangan ditempel ke chat):"
  Write-Host "  $token"
}
Write-Host 'Berikutnya: taruh Hub di belakang reverse proxy HTTPS bila diakses dari luar mesin ini.'

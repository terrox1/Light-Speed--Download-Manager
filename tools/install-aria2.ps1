# install-aria2.ps1
# Attempts to download the latest aria2 Windows release, extract to tools\aria2. The app starts the authenticated daemon.
# Run from the project root in PowerShell (no admin required for local tools folder).

$ErrorActionPreference = 'Stop'
$toolsDir = Join-Path -Path (Get-Location) -ChildPath 'tools'
$ariaDir = Join-Path -Path $toolsDir -ChildPath 'aria2'
$zipPath = Join-Path -Path $toolsDir -ChildPath 'aria2_latest.zip'
$RpcPort = 6800

# Conflict detection: a second aria2 won't be able to bind RPC. Probe
# locally first so we don't drop the user into an infinite 3-second
# restart loop when LSDM (or another install) already owns the daemon.
function Test-Aria2Alive {
  param([int]$Port)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(500)
    if ($ok) {
      $client.EndConnect($iar)
      $client.Close()
      return $true
    }
    $client.Close()
  } catch {}
  return $false
}

if (-Not (Test-Path $toolsDir)) { New-Item -ItemType Directory -Path $toolsDir | Out-Null }

# If aria2 is already installed locally, reuse it instead of downloading every time.
$existingAriaExe = Get-ChildItem -Path $ariaDir -Recurse -Filter 'aria2c.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($existingAriaExe) {
  Write-Host "Found existing aria2 installation at $($existingAriaExe.DirectoryName). Starting it now."
  $ariaPath = $existingAriaExe.FullName
} else {
  Write-Host "Querying GitHub for latest aria2 release..."
  $apiUrl = 'https://api.github.com/repos/aria2/aria2/releases/latest'
  $headers = @{ 'User-Agent' = 'LSDM-installer' }
  $release = Invoke-RestMethod -Uri $apiUrl -Headers $headers

  # Pick a Windows 64-bit asset
  $asset = $release.assets | Where-Object { $_.name -match 'win' -and $_.name -match '64' } | Select-Object -First 1
  if (-Not $asset) {
    Write-Error "Could not find a Windows 64-bit aria2 asset in release. Open https://github.com/aria2/aria2/releases and download manually."
    exit 1
  }

  $downloadUrl = $asset.browser_download_url
  Write-Host "Found asset: $($asset.name)"
  Write-Host "Downloading $downloadUrl to $zipPath ..."

  Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -Headers $headers

  Write-Host "Extracting to $ariaDir ..."
  if (Test-Path $ariaDir) { Remove-Item -Recurse -Force $ariaDir }
  Expand-Archive -Path $zipPath -DestinationPath $ariaDir

  # Find aria2c executable
  $ariaExe = Get-ChildItem -Path $ariaDir -Recurse -Filter 'aria2c.exe' | Select-Object -First 1
  if (-Not $ariaExe) {
    Write-Error "aria2c.exe not found after extraction. Please check the extracted contents."
    exit 1
  }
  $ariaPath = $ariaExe.FullName
}

Write-Host "aria2 is ready at: $ariaPath"
Write-Host "LSDM will launch and authenticate its own aria2 daemon when the app starts."
Write-Host "Do not start a separate aria2 process on RPC port $RpcPort."

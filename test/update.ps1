# Installs the previous release, lets it update itself, and checks the new version runs.
param([string]$Old, [string]$New)
$ErrorActionPreference = 'Stop'
$setup = Join-Path $env:RUNNER_TEMP 'old-setup.exe'
Invoke-WebRequest "https://github.com/$env:GITHUB_REPOSITORY/releases/download/v$Old/Two-Claudes-Setup.exe" -OutFile $setup
Start-Process $setup -ArgumentList '/S' -Wait
$exe = Join-Path $env:LOCALAPPDATA 'Programs\two-claudes\Two Claudes.exe'
if (!(Test-Path $exe)) { throw "Not installed at $exe" }
function Version { (Get-Item $exe).VersionInfo.ProductVersion }
Write-Host "Installed $(Version)"
if (!(Version).StartsWith($Old)) { throw "Expected $Old" }
node test/update.js $exe $New
if ($LASTEXITCODE) { throw 'The app did not offer the update' }
foreach ($i in 1..90) {
  Start-Sleep 2
  if ((Test-Path $exe) -and (Version).StartsWith($New) -and (Get-Process 'Two Claudes' -ErrorAction SilentlyContinue)) {
    Write-Host "Updated itself to $(Version) and reopened"; exit 0
  }
}
throw 'The app did not update itself'

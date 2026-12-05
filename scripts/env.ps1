# Dot-source this file from the repository root (PowerShell): `. .\scripts\env.ps1`.
# Selects the Node version named in .node-version, points every cache at the F drive, and clears ELECTRON_RUN_AS_NODE.

$sokamiRoot = Split-Path -Parent $PSScriptRoot
$sokamiNodeVersion = (Get-Content -Raw (Join-Path $sokamiRoot ".node-version")).Trim()
$sokamiNodeDir = "D:\Environments\node-v$sokamiNodeVersion-win-x64"

if (-not (Test-Path (Join-Path $sokamiNodeDir "node.exe"))) {
  Write-Error "env.ps1: Node $sokamiNodeVersion not found at $sokamiNodeDir. Download node-v$sokamiNodeVersion-win-x64.zip from https://nodejs.org/dist/v$sokamiNodeVersion/ (see docs/development.md)."
  Remove-Variable sokamiRoot, sokamiNodeVersion, sokamiNodeDir
  $global:LASTEXITCODE = 1
  return
}

$env:PATH = "$sokamiNodeDir;$env:PATH"
$env:PNPM_CONFIG_STORE_DIR = "F:\.pnpm-store"
$env:PNPM_CONFIG_CACHE_DIR = "F:\work\sokami\cache\pnpm"
$env:npm_config_cache = "F:\work\sokami\cache\npm"
$env:COREPACK_HOME = "F:\work\sokami\cache\corepack"
$env:XDG_CACHE_HOME = "F:\work\sokami\cache\xdg"
$env:electron_config_cache = "F:\work\sokami\cache\electron"
$env:ELECTRON_BUILDER_CACHE = "F:\work\sokami\cache\electron-builder"
$env:GRADLE_USER_HOME = "F:\work\sokami\cache\gradle"
$env:GRADLE_OPTS = "-Djava.io.tmpdir=F:\work\sokami\tmp"
$env:ANDROID_USER_HOME = "F:\work\sokami\cache\android"
$env:ANDROID_AVD_HOME = "F:\work\sokami\cache\android\avd"
$env:SOKAMI_DEV_DATA_ROOT = "F:\work\sokami\dev"
New-Item -ItemType Directory -Force "F:\work\sokami\tmp" | Out-Null
$env:TEMP = "F:\work\sokami\tmp"
$env:TMP = "F:\work\sokami\tmp"
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

Remove-Variable sokamiRoot, sokamiNodeVersion, sokamiNodeDir

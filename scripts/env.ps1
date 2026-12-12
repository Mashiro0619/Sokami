# Optional maintainer helper — dot-source from the repository root (PowerShell): `. .\scripts\env.ps1`.
# Selects the Node version named in .node-version, points caches away from C:, and clears ELECTRON_RUN_AS_NODE.
# Override defaults via SOKAMI_ENV_ROOT, SOKAMI_WORK_ROOT, and SOKAMI_PNPM_STORE_DIR if your disk layout differs.

$sokamiRoot = Split-Path -Parent $PSScriptRoot
$sokamiEnvRoot = if ($env:SOKAMI_ENV_ROOT) { $env:SOKAMI_ENV_ROOT } else { "D:\Environments" }
$sokamiWorkRoot = if ($env:SOKAMI_WORK_ROOT) { $env:SOKAMI_WORK_ROOT } else { "F:\work\sokami" }
$sokamiPnpmStore = if ($env:SOKAMI_PNPM_STORE_DIR) { $env:SOKAMI_PNPM_STORE_DIR } else { Join-Path $sokamiWorkRoot "cache\pnpm-store" }
$sokamiNodeVersion = (Get-Content -Raw (Join-Path $sokamiRoot ".node-version")).Trim()
$sokamiNodeDir = Join-Path $sokamiEnvRoot "node-v$sokamiNodeVersion-win-x64"

if (-not (Test-Path (Join-Path $sokamiNodeDir "node.exe"))) {
  Write-Error "env.ps1: Node $sokamiNodeVersion not found at $sokamiNodeDir. Download node-v$sokamiNodeVersion-win-x64.zip from https://nodejs.org/dist/v$sokamiNodeVersion/ or set SOKAMI_ENV_ROOT (see docs/development.md)."
  Remove-Variable sokamiRoot, sokamiEnvRoot, sokamiWorkRoot, sokamiPnpmStore, sokamiNodeVersion, sokamiNodeDir
  $global:LASTEXITCODE = 1
  return
}

$env:PATH = "$sokamiNodeDir;$env:PATH"
$env:PNPM_CONFIG_STORE_DIR = $sokamiPnpmStore
$env:PNPM_CONFIG_CACHE_DIR = Join-Path $sokamiWorkRoot "cache\pnpm"
$env:npm_config_cache = Join-Path $sokamiWorkRoot "cache\npm"
$env:COREPACK_HOME = Join-Path $sokamiWorkRoot "cache\corepack"
$env:XDG_CACHE_HOME = Join-Path $sokamiWorkRoot "cache\xdg"
$env:electron_config_cache = Join-Path $sokamiWorkRoot "cache\electron"
$env:ELECTRON_BUILDER_CACHE = Join-Path $sokamiWorkRoot "cache\electron-builder"
$env:GRADLE_USER_HOME = Join-Path $sokamiWorkRoot "cache\gradle"
$sokamiTmp = Join-Path $sokamiWorkRoot "tmp"
$env:GRADLE_OPTS = "-Djava.io.tmpdir=$sokamiTmp"
$env:ANDROID_USER_HOME = Join-Path $sokamiWorkRoot "cache\android"
$env:ANDROID_AVD_HOME = Join-Path $sokamiWorkRoot "cache\android\avd"
$env:SOKAMI_DEV_DATA_ROOT = Join-Path $sokamiWorkRoot "dev"
New-Item -ItemType Directory -Force $sokamiTmp | Out-Null
$env:TEMP = $sokamiTmp
$env:TMP = $sokamiTmp
$env:TMPDIR = $sokamiTmp
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

Remove-Variable sokamiRoot, sokamiEnvRoot, sokamiWorkRoot, sokamiPnpmStore, sokamiNodeVersion, sokamiNodeDir, sokamiTmp

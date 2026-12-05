# Source this file from the repository root (Git Bash): `. ./scripts/env.sh`.
# Selects the Node version named in .node-version, points every cache at the F drive, and clears ELECTRON_RUN_AS_NODE.

_sokami_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
_sokami_node_version="$(tr -d '[:space:]' < "$_sokami_root/.node-version")"
_sokami_node_dir="/d/Environments/node-v${_sokami_node_version}-win-x64"

if [ ! -x "$_sokami_node_dir/node.exe" ]; then
  echo "env.sh: Node ${_sokami_node_version} not found at D:\\Environments\\node-v${_sokami_node_version}-win-x64." >&2
  echo "env.sh: download node-v${_sokami_node_version}-win-x64.zip from https://nodejs.org/dist/v${_sokami_node_version}/ (see docs/development.md)." >&2
  unset _sokami_root _sokami_node_version _sokami_node_dir
  return 1
fi

export PATH="$_sokami_node_dir:$PATH"
export PNPM_CONFIG_STORE_DIR='F:\.pnpm-store'
export PNPM_CONFIG_CACHE_DIR='F:\work\sokami\cache\pnpm'
export npm_config_cache='F:\work\sokami\cache\npm'
export COREPACK_HOME='F:\work\sokami\cache\corepack'
export XDG_CACHE_HOME='F:\work\sokami\cache\xdg'
export electron_config_cache='F:\work\sokami\cache\electron'
export ELECTRON_BUILDER_CACHE='F:\work\sokami\cache\electron-builder'
export GRADLE_USER_HOME='F:\work\sokami\cache\gradle'
export GRADLE_OPTS='-Djava.io.tmpdir=F:\work\sokami\tmp'
export ANDROID_USER_HOME='F:\work\sokami\cache\android'
export ANDROID_AVD_HOME='F:\work\sokami\cache\android\avd'
export SOKAMI_DEV_DATA_ROOT='F:\work\sokami\dev'
mkdir -p /f/work/sokami/tmp
export TEMP='F:\work\sokami\tmp'
export TMP='F:\work\sokami\tmp'
unset ELECTRON_RUN_AS_NODE

unset _sokami_root _sokami_node_version _sokami_node_dir

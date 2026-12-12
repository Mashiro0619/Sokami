# Optional maintainer helper — source from the repository root (Git Bash): `. ./scripts/env.sh`.
# Selects the Node version named in .node-version, points caches away from C:, and clears ELECTRON_RUN_AS_NODE.
# Override defaults via SOKAMI_ENV_ROOT_POSIX, SOKAMI_WORK_ROOT, SOKAMI_WORK_ROOT_POSIX, and SOKAMI_PNPM_STORE_DIR.

_sokami_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
_sokami_env_root_posix="${SOKAMI_ENV_ROOT_POSIX:-/d/Environments}"
_sokami_work_root="${SOKAMI_WORK_ROOT:-F:\\work\\sokami}"
_sokami_work_root_posix="${SOKAMI_WORK_ROOT_POSIX:-/f/work/sokami}"
_sokami_pnpm_store="${SOKAMI_PNPM_STORE_DIR:-${_sokami_work_root}\\cache\\pnpm-store}"
_sokami_node_version="$(tr -d '[:space:]' < "$_sokami_root/.node-version")"
_sokami_node_dir="${_sokami_env_root_posix}/node-v${_sokami_node_version}-win-x64"

if [ ! -x "$_sokami_node_dir/node.exe" ]; then
  echo "env.sh: Node ${_sokami_node_version} not found at ${_sokami_node_dir}." >&2
  echo "env.sh: download node-v${_sokami_node_version}-win-x64.zip from https://nodejs.org/dist/v${_sokami_node_version}/ or set SOKAMI_ENV_ROOT_POSIX (see docs/development.md)." >&2
  unset _sokami_root _sokami_env_root_posix _sokami_work_root _sokami_work_root_posix _sokami_pnpm_store _sokami_node_version _sokami_node_dir
  return 1
fi

export PATH="$_sokami_node_dir:$PATH"
export PNPM_CONFIG_STORE_DIR="$_sokami_pnpm_store"
export PNPM_CONFIG_CACHE_DIR="${_sokami_work_root}\\cache\\pnpm"
export npm_config_cache="${_sokami_work_root}\\cache\\npm"
export COREPACK_HOME="${_sokami_work_root}\\cache\\corepack"
export XDG_CACHE_HOME="${_sokami_work_root}\\cache\\xdg"
export electron_config_cache="${_sokami_work_root}\\cache\\electron"
export ELECTRON_BUILDER_CACHE="${_sokami_work_root}\\cache\\electron-builder"
export GRADLE_USER_HOME="${_sokami_work_root}\\cache\\gradle"
export GRADLE_OPTS="-Djava.io.tmpdir=${_sokami_work_root}\\tmp"
export ANDROID_USER_HOME="${_sokami_work_root}\\cache\\android"
export ANDROID_AVD_HOME="${_sokami_work_root}\\cache\\android\\avd"
export SOKAMI_DEV_DATA_ROOT="${_sokami_work_root}\\dev"
mkdir -p "${_sokami_work_root_posix}/tmp"
export TEMP="${_sokami_work_root}\\tmp"
export TMP="${_sokami_work_root}\\tmp"
export TMPDIR="${_sokami_work_root_posix}/tmp"
unset ELECTRON_RUN_AS_NODE

unset _sokami_root _sokami_env_root_posix _sokami_work_root _sokami_work_root_posix _sokami_pnpm_store _sokami_node_version _sokami_node_dir

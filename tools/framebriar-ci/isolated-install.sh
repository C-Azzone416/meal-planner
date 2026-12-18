#!/usr/bin/env bash
# Isolated private-registry install for a CI runner. Reused by the Production build job; the reviewed workflow keeps
# its own equivalent inline step.
#
# Usage: isolated-install.sh <project-dir>
#   <project-dir> must be a real directory under $RUNNER_TEMP that holds ONLY package.json and package-lock.json
#   (written by verify.mjs from the exact verified manifests). The install creates <project-dir>/node_modules.
# Environment: RUNNER_TEMP (absolute, existing), NODE_AUTH_TOKEN (read-only package reader; never written to disk).
#
# Guarantees: npm runs under `env -i` with ONLY PATH, HOME and NODE_AUTH_TOKEN; `--ignore-scripts`; the npm user,
# global and cache locations all live in ONE private scratch directory created here with mktemp under $RUNNER_TEMP;
# the token appears in the config only as the literal placeholder ${NODE_AUTH_TOKEN} (npm expands it from the
# environment); the scratch directory (config, cache, home) is removed on every exit, and ONLY that directory is
# removed, after it has been re-validated as a non-symlink directory directly under $RUNNER_TEMP with the exact
# mktemp name. No eval, no variable-expanded broad deletion, no deletion of anything this script did not create.
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP must be set}"
: "${NODE_AUTH_TOKEN:?the approved package reader is missing}"
project=${1:?usage: isolated-install.sh <project-dir>}

[[ "$RUNNER_TEMP" == /* && "$RUNNER_TEMP" != / ]] || { echo '::error::RUNNER_TEMP must be an absolute non-root path' >&2; exit 2; }
[[ -d "$RUNNER_TEMP" && ! -L "$RUNNER_TEMP" ]] || { echo '::error::RUNNER_TEMP must be a real directory' >&2; exit 2; }
temp_real=$(cd "$RUNNER_TEMP" && pwd -P)
[[ -n "$temp_real" && "$temp_real" != / ]] || { echo '::error::RUNNER_TEMP resolved to an unsafe path' >&2; exit 2; }

# The project directory: real, directly inside RUNNER_TEMP's physical path, exactly the two manifests.
[[ -d "$project" && ! -L "$project" ]] || { echo '::error::project directory must be a real directory' >&2; exit 2; }
project_real=$(cd "$project" && pwd -P)
[[ "${project_real%/*}" == "$temp_real" || "${project_real%/*/*}" == "$temp_real" ]] || { echo '::error::project directory must be inside RUNNER_TEMP' >&2; exit 2; }
[[ "$project_real" != "$temp_real" ]] || { echo '::error::project directory must be below RUNNER_TEMP' >&2; exit 2; }
[[ -f "$project_real/package.json" && ! -L "$project_real/package.json" ]] || { echo '::error::missing package.json' >&2; exit 2; }
[[ -f "$project_real/package-lock.json" && ! -L "$project_real/package-lock.json" ]] || { echo '::error::missing package-lock.json' >&2; exit 2; }
extra=$(find "$project_real" -mindepth 1 -maxdepth 1 ! -name package.json ! -name package-lock.json -print -quit)
[[ -z "$extra" ]] || { echo '::error::project directory must hold only the two manifests before install' >&2; exit 2; }

scratch=$(mktemp -d "$temp_real/pkg-reader.XXXXXX")
scratch_valid() {
  [[ -n "${scratch:-}" && -d "$scratch" && ! -L "$scratch" ]] || return 1
  [[ "${scratch%/*}" == "$temp_real" ]] || return 1
  case "${scratch##*/}" in pkg-reader.??????) return 0 ;; *) return 1 ;; esac
}
cleanup() {
  # Only this script's own scratch directory, only when it still validates, contents first then the directory.
  if scratch_valid; then
    find "$scratch" -mindepth 1 -delete
    rmdir "$scratch"
  fi
}
trap cleanup EXIT
scratch_valid || { echo '::error::scratch directory failed validation' >&2; exit 2; }

mkdir "$scratch/home" "$scratch/cache"
# The token is NOT written: npm substitutes the placeholder from its own environment at run time.
# shellcheck disable=SC2016
printf '%s\n' '@masra91:registry=https://npm.pkg.github.com' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' > "$scratch/user.npmrc"
: > "$scratch/global.npmrc"

cd "$project_real"
env -i PATH="$PATH" HOME="$scratch/home" NODE_AUTH_TOKEN="$NODE_AUTH_TOKEN" \
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error --logs-max=0 \
    --registry=https://registry.npmjs.org --userconfig="$scratch/user.npmrc" \
    --globalconfig="$scratch/global.npmrc" --cache="$scratch/cache"

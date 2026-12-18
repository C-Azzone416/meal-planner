#!/usr/bin/env bash
# Read-only guard for a compiled `.vercel/output` before it is packaged and uploaded by a build job that has seen
# the private package reader. It deletes and changes nothing; it only refuses.
#
# Usage: check-output-clean.sh <output-dir>
# Refuses (exit 1) when the tree contains: a symlink; a path component named node_modules, @masra91* or .npmrc;
# an env/credential-looking file name (.env*, *.pem, id_rsa*, .netrc); or file CONTENT that carries an npm auth
# line or a GitHub token shape. Names and counts are printed, never contents.
# This is not a proof that compiled JavaScript contains no code from the private SDK: bundling the SDK into the
# client is the intended use. It guards against uploading dependency trees, registry config and credentials.
set -euo pipefail
dir=${1:?usage: check-output-clean.sh <output-dir>}
[[ -d "$dir" && ! -L "$dir" ]] || { echo '::error::check-output-clean: output directory is missing or a symlink' >&2; exit 2; }

fail=0
links=$(find "$dir" -type l -print -quit) || { echo '::error::check-output-clean: cannot inspect output' >&2; exit 2; }
if [[ -n "$links" ]]; then echo '::error::check-output-clean: the output contains a symlink'; fail=1; fi

names=$(find "$dir" \( -name node_modules -o -name '@masra91*' -o -name .npmrc -o -name '.env*' -o -name '*.pem' -o -name 'id_rsa*' -o -name .netrc \) -print -quit) || { echo '::error::check-output-clean: cannot inspect output' >&2; exit 2; }
if [[ -n "$names" ]]; then echo '::error::check-output-clean: the output contains a dependency tree, private SDK path, registry config or credential-like file name'; fail=1; fi

# grep exits 1 for "no match" (good) and 2 for an error (refuse).
status=0
grep -rIlE -e '_authToken[[:space:]]*=' -e 'gh[pousr]_[A-Za-z0-9]{36,}' -e 'github_pat_[A-Za-z0-9_]{20,}' -e 'NODE_AUTH_TOKEN' "$dir" > /dev/null || status=$?
case "$status" in
  0) echo '::error::check-output-clean: the output contains an npm auth line or token-shaped text'; fail=1 ;;
  1) ;;
  *) echo '::error::check-output-clean: content scan failed' >&2; exit 2 ;;
esac

if [[ "$fail" != 0 ]]; then exit 1; fi
echo 'check-output-clean: no dependency tree, private SDK path, registry config, symlink or credential-shaped content found.'

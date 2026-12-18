#!/usr/bin/env bash
# Scan COMMITTED git history for secrets with the pinned gitleaks CLI, fully redacted.
#
#   secret-scan.sh SHA..SHA   the commits a push or pull request adds (merges included)
#   secret-scan.sh SHA        a commit and all of its history
#
# SHA is a canonical 40-digit lowercase hexadecimal commit id. Nothing else is accepted, so no argument can
# smuggle a flag or revision expression into the scanner. `-m` shows each merge against its parents, so a
# secret that only appears in a conflict resolution is found; `--full-history` keeps every side branch.
#
# What decides the result (the contract):
#   * The commit range given, read through `git log -p` of the repository at the top level of the current
#     checkout. No --all, no other refs, no worktree files.
#   * The scanner's built-in default rules only. Every GITLEAKS_* environment variable is cleared, and the scan is
#     REFUSED (exit 65) when .gitleaks.toml or .gitleaksignore exists at the repository root, tracked, untracked or
#     ignored, so neither can silently change the rules or suppress a finding.
#   * The patch text itself: textconv, external diff, colour, rename detection and the binary heuristic (also the
#     `-diff`/`binary` attributes) are switched off for the log, and the user's global and system Git configuration
#     is not read (GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1).
# Still honoured, and not claimed otherwise: inline `gitleaks:allow` comments in committed content; the repository's
# own Git metadata (.git/config, objects, refs, replace refs, shallow and graft information); and gitleaks'
# default rule set's own limits. This is a check on a normal checkout, not a sandbox for a hostile one.
#
# Exit codes: 0 clean, 1 findings (and nothing else), 64 usage, 65 refused scanner configuration or ignore file,
# 69 gitleaks is not installed, 70 scan error (unknown commit, git or gitleaks failure). Every non-zero code fails.
set -euo pipefail

# The scanner's own findings code is distinct from its error code (1), so an error can never pass for a finding.
findings_code=3

sha='[0-9a-f]{40}'
if (( $# != 1 )) || ! [[ "$1" =~ ^${sha}(\.\.${sha})?$ ]]; then
  echo "usage: $0 SHA | SHA..SHA   (canonical 40-digit lowercase commit ids)" >&2
  exit 64
fi
range="$1"
if ! command -v gitleaks > /dev/null 2>&1; then
  echo "secret scan: gitleaks is not installed" >&2
  exit 69
fi

# No user or system Git configuration (textconv drivers, colour, attributes files, hooks paths) and no scanner
# environment overrides (GITLEAKS_CONFIG, GITLEAKS_CONFIG_TOML, ...) may shape the scan.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
while IFS= read -r name; do
  unset "$name"
done < <(compgen -e | grep '^GITLEAKS_' || true)

root="$(git rev-parse --show-toplevel)" || { echo "secret scan: not inside a git work tree" >&2; exit 70; }
cd "$root"
for policy in .gitleaks.toml .gitleaksignore; do
  if [[ -e "$policy" || -L "$policy" ]]; then
    echo "secret scan: refusing to scan with $policy present at the repository root (it would change the scan rules)" >&2
    exit 65
  fi
done
for id in ${range//../ }; do
  git cat-file -e "${id}^{commit}" 2> /dev/null || { echo "secret scan: commit not found" >&2; exit 70; }
done

rc=0
gitleaks git --no-banner --redact --exit-code="$findings_code" \
  --log-opts="-m --full-history --no-textconv --no-ext-diff --no-color --no-renames --text ${range}" || rc=$?
case "$rc" in
  0) exit 0 ;;
  "$findings_code") echo "secret scan: secrets found" >&2; exit 1 ;;
  *) echo "secret scan: the scanner failed (exit $rc)" >&2; exit 70 ;;
esac

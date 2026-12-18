#!/usr/bin/env bash
# Scan COMMITTED git history for secrets with the pinned gitleaks CLI, fully redacted.
#
#   secret-scan.sh SHA..SHA   the commits a push or pull request adds (merges included)
#   secret-scan.sh SHA        a commit and all of its history
#
# SHA is a canonical 40-digit lowercase hexadecimal commit id. Nothing else is accepted, so no argument can
# smuggle a flag or revision expression into the scanner. `-m` shows each merge against its parents, so a
# secret that only appears in a conflict resolution is found; `--full-history` keeps every side branch.
# Only committed objects are read: not the worktree, ignored files, stashes, other refs, HOME or user data.
#
# Exit codes: 0 clean, 1 findings or any scan error, 64 usage, 69 gitleaks is not installed (fail closed).
set -euo pipefail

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

cd "$(git rev-parse --show-toplevel)"
for id in ${range//../ }; do
  git cat-file -e "${id}^{commit}" 2> /dev/null || { echo "secret scan: commit not found" >&2; exit 1; }
done
exec gitleaks git --no-banner --redact --log-opts="-m --full-history ${range}"

#!/usr/bin/env bash
# secret-scan.sh tests. Part 1 uses a stub scanner and always runs: argument validation (no flag or revision
# expression reaches the scanner), the exact scanner invocation, and fail-closed on a missing tool. Part 2 uses the REAL
# gitleaks (the CI job installs the pinned release and sets REQUIRE_GITLEAKS=1): it must find a secret in the range,
# including one that only appears in a merge commit, redact its output, and not rescan history outside the range.
# Without gitleaks, part 2 is skipped locally and FAILS when REQUIRE_GITLEAKS=1.
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/secret-scan.sh"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/meal-planner-secret-scan-test.XXXXXX")"
# Remove only this script's own mktemp directory: never a variable-expanded recursive delete.
cleanup() {
  if [[ -n "${tmp:-}" && "$tmp" == */meal-planner-secret-scan-test.* && -d "$tmp" && ! -L "$tmp" ]]; then
    find "$tmp" -mindepth 1 -delete 2> /dev/null || true
    rmdir "$tmp" 2> /dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM
failures=0
pass() { echo "ok   $1"; }
bad() { echo "FAIL $1"; failures=$((failures + 1)); }

repo="$tmp/repo"
git init -q -b main "$repo"
git -C "$repo" config user.email test@example.test
git -C "$repo" config user.name test
git -C "$repo" config commit.gpgsign false
head_sha() { git -C "$repo" rev-parse HEAD; }
echo base > "$repo/f"
git -C "$repo" add -A && git -C "$repo" commit -q -m base
base="$(head_sha)"
echo more > "$repo/g"
git -C "$repo" add -A && git -C "$repo" commit -q -m more
tip="$(head_sha)"

# ---- Part 1: stub scanner ----
mkdir "$tmp/stub" "$tmp/nogl"
# The stub body is deliberately single-quoted: $@ and ${STUB_RC} must expand when the stub runs, not here.
# shellcheck disable=SC2016
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "%s/args"\nexit "${STUB_RC:-0}"\n' "$tmp" > "$tmp/stub/gitleaks"
chmod +x "$tmp/stub/gitleaks"
run_stub() { (cd "$repo" && PATH="$tmp/stub:$PATH" bash "$script" "$@") > "$tmp/out" 2>&1; }
refused() { # NAME ARGS...: usage error (64) and the scanner was never started
  local name="$1"; shift
  local rc=0; find "$tmp" -maxdepth 1 -name args -delete
  run_stub "$@" || rc=$?
  if [[ $rc -eq 64 && ! -e "$tmp/args" ]]; then pass "refuses $name"; else bad "refuses $name (rc=$rc)"; fi
}
refused "no argument"
refused "two arguments" "$base" "$tip"
refused "a symbolic ref" HEAD
refused "a branch range" main..HEAD
refused "an injected flag" --output=/dev/null
refused "a flag after a SHA" "$base" --not
refused "uppercase hex" "$(echo "$base" | tr 'a-f' 'A-F')"
refused "a short SHA" "${base:0:12}"
refused "three dots" "$base...$tip"
refused "a trailing newline" "$base..$tip"$'\n'
refused "an empty string" ""

rc=0; run_stub "$base..$tip" || rc=$?
want="git
--no-banner
--redact
--log-opts=-m --full-history $base..$tip"
if [[ $rc -eq 0 && "$(cat "$tmp/args")" == "$want" ]]; then pass "runs the scanner with exactly the fixed arguments"; else bad "scanner arguments (rc=$rc)"; cat "$tmp/args" 2> /dev/null || true; fi
rc=0; STUB_RC=1 run_stub "$tip" || rc=$?
if [[ $rc -eq 1 ]]; then pass "a scanner finding fails"; else bad "scanner finding rc=$rc"; fi
find "$tmp" -maxdepth 1 -name args -delete; rc=0; run_stub "$(printf '%040d' 0)" || rc=$?
if [[ $rc -eq 1 && ! -e "$tmp/args" ]]; then pass "an unknown commit fails before the scanner"; else bad "unknown commit rc=$rc"; fi
if ! PATH="$tmp/nogl:/usr/bin:/bin" command -v gitleaks > /dev/null 2>&1; then
  rc=0; (cd "$repo" && PATH="$tmp/nogl:/usr/bin:/bin" bash "$script" "$tip") > "$tmp/out" 2>&1 || rc=$?
  if [[ $rc -eq 69 ]]; then pass "a missing gitleaks fails closed (69)"; else bad "missing gitleaks rc=$rc"; fi
else
  echo "skip missing-tool test: a gitleaks is on the system path"
fi

# ---- Part 2: the real scanner ----
if ! command -v gitleaks > /dev/null 2>&1; then
  if [[ "${REQUIRE_GITLEAKS:-}" == "1" ]]; then bad "gitleaks is required but not installed"; else echo "skip real-scanner tests (gitleaks is not installed; CI installs the pinned release)"; fi
  if (( failures > 0 )); then echo "secret-scan: $failures failure(s)" >&2; exit 1; fi
  echo "secret-scan: OK (stub tests only)"; exit 0
fi

# Built at run time so this file never contains a complete token and does not trip the repository scan.
prefix=gh
token="${prefix}p_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fH3jK5"
other="${prefix}p_Zy8xW6vU4tS2rQ0pO8nM6lK4jI2hG0fE8dC6"

scan() { (cd "$repo" && bash "$script" "$@") > "$tmp/out" 2>&1; }
expect() {
  local name="$1" want="$2"; shift 2
  local rc=0
  scan "$@" || rc=$?
  if [[ $rc -ne $want ]]; then
    echo "FAIL $name: want rc=$want got rc=$rc"; cat "$tmp/out"; failures=$((failures + 1)); return
  fi
  if grep -Fq -e "$token" -e "$other" "$tmp/out"; then
    echo "FAIL $name: output is not redacted"; failures=$((failures + 1)); return
  fi
  echo "ok   $name"
}

echo clean > "$repo/g"
git -C "$repo" add -A && git -C "$repo" commit -q -m clean
clean="$(head_sha)"
expect "clean range passes" 0 "$base..$clean"

echo "token=$token" > "$repo/leak.txt"
git -C "$repo" add -A && git -C "$repo" commit -q -m leak
leak="$(head_sha)"
expect "secret in range fails and is redacted" 1 "$base..$leak"
expect "secret outside the range is not rescanned" 0 "$leak..$leak"

# A secret that exists only in a merge commit (conflict resolution), not in either parent.
git -C "$repo" reset -q --hard "$clean"
git -C "$repo" checkout -q -b side "$base"
echo side > "$repo/s"
git -C "$repo" add -A && git -C "$repo" commit -q -m side
git -C "$repo" checkout -q main
git -C "$repo" merge --no-ff --no-commit -q side > /dev/null 2>&1 || true
echo "token=$other" > "$repo/merge-only.txt"
git -C "$repo" add -A && git -C "$repo" commit -q -m "merge side"
merge="$(head_sha)"
expect "secret introduced only by a merge fails" 1 "$base..$merge"

if (( failures > 0 )); then
  echo "secret-scan: $failures failure(s)" >&2
  exit 1
fi
echo "secret-scan: OK"

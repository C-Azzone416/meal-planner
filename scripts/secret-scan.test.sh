#!/usr/bin/env bash
# secret-scan.sh tests.
#
# Part 1 uses a stub scanner and always runs: argument validation (no flag or revision expression reaches the
# scanner), the exact scanner invocation and environment, the exit-code classes (findings vs scanner error), the
# refusal of repository scanner configuration / ignore files, and fail-closed on a missing tool.
#
# Part 2 uses the REAL gitleaks (the ordinary CI job installs the pinned release and sets REQUIRE_GITLEAKS=1). Every
# assertion names an exact exit class (0 clean, 1 findings, 65 refused configuration), so a scan error (70) can never
# pass for a finding, and a refusal can never pass for a finding either. It checks that a secret in the range is
# found, one only a merge adds is found, a secret outside the range is not rescanned, verbose output is redacted, and
# that environment configuration, an ignored scanner config, and attributes / textconv / colour cannot hide a finding.
# Without gitleaks, part 2 is skipped locally and FAILS when REQUIRE_GITLEAKS=1.
#
# All repositories are synthetic and hermetic (no user or system Git configuration, no hooks). Raw scanner output is
# never printed when it contains a synthetic secret.
set -euo pipefail

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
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

new_repo() {
  git init -q --template= -b main "$1"
  git -C "$1" config core.hooksPath /dev/null
  git -C "$1" config user.email test@example.test
  git -C "$1" config user.name test
  git -C "$1" config commit.gpgsign false
}
commit_all() { git -C "$1" add -A -f && git -C "$1" commit -q -m "$2" && git -C "$1" rev-parse HEAD; }
remove_file() { find "$1" -maxdepth 1 -name "$2" -delete; }

repo="$tmp/repo"
new_repo "$repo"
head_sha() { git -C "$repo" rev-parse HEAD; }
echo base > "$repo/f"
base="$(commit_all "$repo" base)"
echo more > "$repo/g"
tip="$(commit_all "$repo" more)"

# ---- Part 1: stub scanner ----
mkdir "$tmp/stub" "$tmp/nogl"
cat > "$tmp/stub/gitleaks" <<'STUB'
#!/bin/sh
printf '%s\n' "$@" > "$STUB_DIR/args"
{
  echo "GIT_CONFIG_GLOBAL=${GIT_CONFIG_GLOBAL-unset}"
  echo "GIT_CONFIG_NOSYSTEM=${GIT_CONFIG_NOSYSTEM-unset}"
  env | grep '^GITLEAKS_' || true
} > "$STUB_DIR/env"
exit "${STUB_RC:-0}"
STUB
chmod +x "$tmp/stub/gitleaks"
export STUB_DIR="$tmp"
run_stub() { (cd "${STUB_CWD:-$repo}" && PATH="$tmp/stub:$PATH" bash "$script" "$@") > "$tmp/out" 2>&1; }
clear_stub() { find "$tmp" -maxdepth 1 \( -name args -o -name env \) -delete; }
refused() { # NAME ARGS...: usage error (64) and the scanner was never started
  local name="$1"; shift
  local rc=0; clear_stub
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

# Exact scanner argv, the Git isolation environment, and the GITLEAKS_* variables cleared.
clear_stub; rc=0
GITLEAKS_CONFIG="$tmp/nonexistent.toml" GITLEAKS_CONFIG_TOML="x=1" GITLEAKS_REDACT=0 GIT_CONFIG_GLOBAL="$tmp/some-global" run_stub "$base..$tip" || rc=$?
want="git
--no-banner
--redact
--exit-code=3
--log-opts=-m --full-history --no-textconv --no-ext-diff --no-color --no-renames --text $base..$tip"
if [[ $rc -eq 0 && "$(cat "$tmp/args")" == "$want" ]]; then pass "runs the scanner with exactly the fixed arguments"; else bad "scanner arguments (rc=$rc)"; cat "$tmp/args" 2> /dev/null || true; fi
wantenv="GIT_CONFIG_GLOBAL=/dev/null
GIT_CONFIG_NOSYSTEM=1"
if [[ "$(cat "$tmp/env")" == "$wantenv" ]]; then pass "the scanner gets no GITLEAKS_* variables and no user or system Git config"; else bad "scanner environment"; cat "$tmp/env" 2> /dev/null || true; fi
clear_stub; rc=0; run_stub "$tip" || rc=$?
if [[ $rc -eq 0 && "$(sed -n 5p "$tmp/args")" == "--log-opts=-m --full-history --no-textconv --no-ext-diff --no-color --no-renames --text $tip" ]]; then pass "a single SHA is passed through unchanged"; else bad "single SHA arguments (rc=$rc)"; fi

# Exit classes: only the distinct findings code (3) is a finding; any other scanner failure is an error.
exit_class() { # NAME STUB_RC WANT_RC WANT_TEXT
  local rc=0; clear_stub
  STUB_RC="$2" run_stub "$tip" || rc=$?
  if [[ $rc -eq $3 ]] && { [[ -z "$4" ]] || grep -Fq -- "$4" "$tmp/out"; }; then pass "$1"; else bad "$1 (rc=$rc)"; fi
}
exit_class "scanner exit 0 is clean"                    0 0 ""
exit_class "scanner findings code (3) is a finding"     3 1 "secrets found"
exit_class "scanner generic error (1) is a scan error"  1 70 "the scanner failed"
exit_class "scanner usage error (2) is a scan error"    2 70 "the scanner failed"
exit_class "scanner not executable (126) is a scan error" 126 70 "the scanner failed"
exit_class "scanner signal (137) is a scan error"       137 70 "the scanner failed"

clear_stub; rc=0; run_stub "$(printf '%040d' 0)" || rc=$?
if [[ $rc -eq 70 && ! -e "$tmp/args" ]]; then pass "an unknown commit is a scan error before the scanner"; else bad "unknown commit rc=$rc"; fi

# Repository scanner configuration or ignore files are refused (65), whether tracked, untracked or ignored, and the
# scanner is never started. Checked from a subdirectory too: the repository root is what the scanner would read.
mkdir "$repo/sub"
refused_policy() { # NAME FILE KIND
  local rc=0; clear_stub
  case "$3" in
    file) echo "x = 1" > "$repo/$2" ;;
    symlink) ln -s f "$repo/$2" ;;
    dangling) ln -s no-such-target "$repo/$2" ;;
  esac
  STUB_CWD="${4:-$repo}" run_stub "$base..$tip" || rc=$?
  if [[ $rc -eq 65 && ! -e "$tmp/args" ]] && grep -Fq -- "$2" "$tmp/out"; then pass "refuses $1"; else bad "refuses $1 (rc=$rc)"; fi
  remove_file "$repo" "$2"
}
refused_policy "an untracked .gitleaks.toml"            .gitleaks.toml file
refused_policy "an untracked .gitleaksignore"           .gitleaksignore file
refused_policy ".gitleaksignore as a symlink"           .gitleaksignore symlink
refused_policy ".gitleaks.toml as a dangling symlink"   .gitleaks.toml dangling
refused_policy ".gitleaksignore seen from a subdirectory" .gitleaksignore file "$repo/sub"
mkdir -p "$repo/.git/info" # --template= leaves no info/ directory
echo ".gitleaks.toml" >> "$repo/.git/info/exclude"
echo "x = 1" > "$repo/.gitleaks.toml"
if [[ -z "$(git -C "$repo" status --porcelain --untracked-files=all | grep -F .gitleaks.toml || true)" ]] && git -C "$repo" check-ignore -q .gitleaks.toml; then
  rc=0; clear_stub; run_stub "$base..$tip" || rc=$?
  if [[ $rc -eq 65 && ! -e "$tmp/args" ]]; then pass "refuses an ignored .gitleaks.toml"; else bad "refuses an ignored .gitleaks.toml (rc=$rc)"; fi
else
  bad "fixture: .gitleaks.toml was not ignored"
fi
remove_file "$repo" .gitleaks.toml
echo "x = 1" > "$repo/.gitleaks.toml"
commit_all "$repo" "track .gitleaks.toml" > /dev/null
rc=0; clear_stub; run_stub "$base..$tip" || rc=$?
if [[ $rc -eq 65 && ! -e "$tmp/args" ]]; then pass "refuses a tracked .gitleaks.toml"; else bad "refuses a tracked .gitleaks.toml (rc=$rc)"; fi
git -C "$repo" reset -q --hard "$tip"
if [[ -e "$repo/.gitleaks.toml" ]]; then bad "fixture cleanup left .gitleaks.toml"; fi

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
real_gitleaks="$(command -v gitleaks)"

# Built at run time so this file never contains a complete token and does not trip the repository scan.
prefix=gh
token="${prefix}p_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fH3jK5"
other="${prefix}p_Zy8xW6vU4tS2rQ0pO8nM6lK4jI2hG0fE8dC6"

EXTRA_ENV=(TEST_SCAN_MARKER=1)
scan() { # DIR ARGS...
  local dir="$1"; shift
  (cd "$dir" && env "${EXTRA_ENV[@]}" bash "$script" "$@") > "$tmp/out" 2>&1
}
show_safely() { # never print raw scanner output that contains a synthetic secret
  if grep -Fq -e "$token" -e "$other" "$tmp/out"; then echo "     (output withheld: it contains a synthetic secret)"; else sed 's/^/     | /' "$tmp/out"; fi
}
# expect NAME WANT_RC DIR ARGS...   WANT_RC is the exact exit class: 0 clean, 1 findings, 65 refused configuration.
expect() {
  local name="$1" want="$2" dir="$3"; shift 3
  local rc=0
  scan "$dir" "$@" || rc=$?
  if [[ $rc -ne $want ]]; then
    echo "FAIL $name: want rc=$want got rc=$rc"; show_safely; failures=$((failures + 1)); return
  fi
  if grep -Fq -e "$token" -e "$other" "$tmp/out"; then
    echo "FAIL $name: output is not redacted"; failures=$((failures + 1)); return
  fi
  case "$want" in
    0 | 1) # a scan that completed: no scanner error lines, and findings carry the script's own finding message
      if grep -Eq '(^|[[:space:]])(ERR|FTL)([[:space:]]|$)|^Error:|^fatal:|the scanner failed' "$tmp/out"; then
        echo "FAIL $name: scanner error output"; show_safely; failures=$((failures + 1)); return
      fi
      if [[ $want -eq 1 ]] && ! grep -Fq "secret scan: secrets found" "$tmp/out"; then
        echo "FAIL $name: no findings message"; show_safely; failures=$((failures + 1)); return
      fi
      ;;
    65)
      if ! grep -Fq "refusing to scan" "$tmp/out"; then echo "FAIL $name: no refusal message"; show_safely; failures=$((failures + 1)); return; fi
      ;;
  esac
  echo "ok   $name"
}

echo clean > "$repo/g"
clean="$(commit_all "$repo" clean)"
expect "clean range passes" 0 "$repo" "$base..$clean"

echo "token=$token" > "$repo/leak.txt"
leak="$(commit_all "$repo" leak)"
expect "a secret in the range is a finding" 1 "$repo" "$base..$leak"
echo after > "$repo/h"
after="$(commit_all "$repo" after)"
expect "a secret only before the range is not rescanned (leak..clean_after)" 0 "$repo" "$leak..$after"
expect "the same secret is found when the range includes it (base..clean_after)" 1 "$repo" "$base..$after"

# Redaction under verbosity: a shim adds -v to the real scanner so the finding is actually printed; --redact must hide it.
mkdir "$tmp/verbose"
cat > "$tmp/verbose/gitleaks" <<SHIM
#!/bin/sh
exec "$real_gitleaks" "\$@" -v
SHIM
chmod +x "$tmp/verbose/gitleaks"
rc=0
(cd "$repo" && PATH="$tmp/verbose:$PATH" bash "$script" "$base..$leak") > "$tmp/out" 2>&1 || rc=$?
if [[ $rc -ne 1 ]]; then
  bad "verbose redaction: want findings rc=1 got rc=$rc"; show_safely
elif grep -Fq -e "$token" -e "$other" "$tmp/out"; then
  bad "verbose redaction: a secret was printed"
elif ! grep -Fq REDACTED "$tmp/out"; then
  bad "verbose redaction: no finding was printed to check (no REDACTED marker)"
else
  pass "a verbose finding is printed redacted"
fi

# A secret that exists only in a merge commit (conflict resolution), not in either parent.
git -C "$repo" reset -q --hard "$clean"
git -C "$repo" checkout -q -b side "$base"
echo side > "$repo/s"
side="$(commit_all "$repo" side)"
git -C "$repo" checkout -q main
git -C "$repo" merge --no-ff --no-commit -q side > /dev/null 2>&1 || true
echo "token=$other" > "$repo/merge-only.txt"
git -C "$repo" add -A && git -C "$repo" commit -q -m "merge side"
merge="$(head_sha)"
expect "the side branch alone is clean (control)" 0 "$repo" "$base..$side"
expect "a secret introduced only by a merge is a finding" 1 "$repo" "$base..$merge"

# Suppression attempts must not hide the secret that base..leak contains.
cat > "$tmp/allow-all.toml" <<'TOML'
title = "test: no rules at all"
TOML
rc=0; (cd "$repo" && "$real_gitleaks" git --no-banner --redact --exit-code=3 --log-opts="-m --full-history $base..$leak" --config "$tmp/allow-all.toml") > /dev/null 2>&1 || rc=$?
if [[ $rc -eq 0 ]]; then pass "control: a replacement rule file does silence the scanner"; else bad "control: replacement config rc=$rc"; fi
rc=0; (cd "$repo" && "$real_gitleaks" git --no-banner --redact --exit-code=3 --log-opts="-m --full-history $base..$leak") > /dev/null 2>&1 || rc=$?
if [[ $rc -eq 3 ]]; then pass "control: the default scan reports the secret with the findings code"; else bad "control: default scan rc=$rc"; fi
EXTRA_ENV=(TEST_SCAN_MARKER=1 "GITLEAKS_CONFIG=$tmp/allow-all.toml")
expect "GITLEAKS_CONFIG cannot silence a finding" 1 "$repo" "$base..$leak"
EXTRA_ENV=(TEST_SCAN_MARKER=1 "GITLEAKS_CONFIG_TOML=title = \"test: no rules at all\"")
expect "GITLEAKS_CONFIG_TOML cannot silence a finding" 1 "$repo" "$base..$leak"
EXTRA_ENV=(TEST_SCAN_MARKER=1)
cp "$tmp/allow-all.toml" "$repo/.gitleaks.toml"
expect "an untracked .gitleaks.toml is refused, not obeyed" 65 "$repo" "$base..$leak"
remove_file "$repo" .gitleaks.toml
echo "$leak:leak.txt:github-pat:1" > "$repo/.gitleaksignore"
expect "a .gitleaksignore is refused, not obeyed" 65 "$repo" "$base..$leak"
remove_file "$repo" .gitleaksignore
echo ".gitleaks.toml" >> "$repo/.git/info/exclude"
cp "$tmp/allow-all.toml" "$repo/.gitleaks.toml"
expect "an ignored .gitleaks.toml is refused, not obeyed" 65 "$repo" "$base..$leak"
remove_file "$repo" .gitleaks.toml
expect "with the files gone the finding is back" 1 "$repo" "$base..$leak"

# Attributes, textconv and colour cannot hide content from the scan. Each file is added in its own commit so each is
# scanned on its own, and a plain `git log -p` control shows the fixture would indeed have hidden it.
attr="$tmp/attr"
new_repo "$attr"
git -C "$attr" config color.ui always
git -C "$attr" config diff.hide.textconv true
echo base > "$attr/f"
a0="$(commit_all "$attr" base)"
printf 'hidden.txt -diff\ntc.txt diff=hide\nbin.dat binary\n' > "$attr/.gitattributes"
a1="$(commit_all "$attr" attributes)"
echo "token=$token" > "$attr/hidden.txt"
a2="$(commit_all "$attr" "-diff attribute")"
echo "token=$token" > "$attr/tc.txt"
a3="$(commit_all "$attr" "textconv driver")"
printf 'token=%s\n\0\n' "$token" > "$attr/bin.dat"
a4="$(commit_all "$attr" "binary attribute and NUL byte")"
echo "token=$token" > "$attr/plain.txt"
a5="$(commit_all "$attr" "plain file under colour.ui=always")"
# Output is captured first: `grep -q` in a pipeline would close it early and pipefail would then misreport git.
hides() { # PREV THIS: plain log -p (as an unprotected scanner would run it) does not show the secret
  local plain; plain="$(git -C "$attr" log -p -U0 -m --full-history "$1..$2" 2> /dev/null)"
  [[ "$plain" != *"$token"* ]]
}
if hides "$a1" "$a2" && hides "$a2" "$a3" && hides "$a3" "$a4"; then pass "control: plain git log -p hides all three attribute fixtures"; else bad "control: attribute fixtures do not hide the secret in plain git log"; fi
colored="$(git -C "$attr" log -p -U0 -m --full-history "$a4..$a5")"
if [[ "$colored" == *$'\033'* ]]; then pass "control: color.ui=always puts escape codes into plain git log -p"; else bad "control: colour fixture has no escape codes"; fi
expect "a -diff attribute cannot hide a secret"               1 "$attr" "$a1..$a2"
expect "a textconv driver cannot hide a secret"               1 "$attr" "$a2..$a3"
expect "a binary attribute (and a NUL byte) cannot hide a secret" 1 "$attr" "$a3..$a4"
expect "color.ui=always in the repository does not break the scan" 1 "$attr" "$a4..$a5"
expect "the attribute-only commit is clean (control)"          0 "$attr" "$a0..$a1"

# A hostile user-level Git configuration (colour, a global attributes file hiding every diff) is not read.
printf '* -diff\n' > "$tmp/hostile-attributes"
printf '[color]\n\tui = always\n[core]\n\tattributesFile = %s\n' "$tmp/hostile-attributes" > "$tmp/hostile-gitconfig"
hostile_plain="$(GIT_CONFIG_GLOBAL="$tmp/hostile-gitconfig" git -C "$repo" log -p -U0 -m --full-history "$base..$leak")"
if [[ "$hostile_plain" != *"$token"* ]]; then
  pass "control: the hostile global configuration hides the secret from plain git log -p"
else
  bad "control: the hostile global configuration does not hide the secret"
fi
EXTRA_ENV=(TEST_SCAN_MARKER=1 "GIT_CONFIG_GLOBAL=$tmp/hostile-gitconfig")
expect "a hostile global Git configuration cannot hide a secret" 1 "$repo" "$base..$leak"
EXTRA_ENV=(TEST_SCAN_MARKER=1)

if (( failures > 0 )); then
  echo "secret-scan: $failures failure(s)" >&2
  exit 1
fi
echo "secret-scan: OK"

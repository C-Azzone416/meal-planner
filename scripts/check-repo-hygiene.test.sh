#!/usr/bin/env bash
# Tests for check-repo-hygiene.sh against throwaway repositories.
set -euo pipefail

# Hermetic Git: the user's global and system configuration (hooks paths, templates, signing) never applies to the
# throwaway repositories, and none of them has a hook.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
new_repo() { git init -q --template= -b main "$1"; git -C "$1" config core.hooksPath /dev/null; git -C "$1" config user.email test@example.test; git -C "$1" config user.name test; git -C "$1" config commit.gpgsign false; }

script="$(cd "$(dirname "$0")" && pwd)/check-repo-hygiene.sh"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/meal-planner-hygiene-test.XXXXXX")"
# Remove only this script's own mktemp directory: never a variable-expanded recursive delete.
cleanup() {
  if [[ -n "${tmp:-}" && "$tmp" == */meal-planner-hygiene-test.* && -d "$tmp" && ! -L "$tmp" ]]; then
    find "$tmp" -mindepth 1 -delete 2> /dev/null || true
    rmdir "$tmp" 2> /dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM
failures=0

repo="$tmp/repo"
new_repo "$repo"
commit() { git -C "$repo" add -A -f && git -C "$repo" commit -q -m "$1" && git -C "$repo" rev-parse HEAD; }

echo ok > "$repo/README.md"
base="$(commit base)"

# expect NAME WANT(0|1) [PATTERN-in-stderr] -- args...
expect() {
  local name="$1" want="$2" pattern="$3"; shift 3
  local rc=0
  (cd "$repo" && bash "$script" "$@") > "$tmp/out" 2> "$tmp/err" || rc=$?
  if [[ $rc -ne $want ]]; then
    echo "FAIL $name: want rc=$want got rc=$rc"; cat "$tmp/err"; failures=$((failures + 1)); return
  fi
  if [[ -n "$pattern" ]] && ! grep -Fq -- "$pattern" "$tmp/err"; then
    echo "FAIL $name: stderr lacks '$pattern'"; cat "$tmp/err"; failures=$((failures + 1)); return
  fi
  echo "ok   $name"
}

expect "clean tree"                      0 "" "$base"
expect "defaults to HEAD"                0 ""
expect "unknown tip fails"               1 "cannot resolve commit" does-not-exist
expect "unknown base fails"              1 "cannot resolve base commit" "$base" does-not-exist

echo SECRET=1 > "$repo/.env.example"
mkdir -p "$repo/sub/ok"
echo x > "$repo/sub/ok/file.txt"
allowed="$(commit "allowed files")"
expect ".env.example is allowed"         0 "" "$allowed" "$base"

# Forbidden paths, at the repository root and nested, which a worktree-only `*/dir/*` pattern missed.
for bad in node_modules/pkg/index.js dist/app.js coverage/lcov.info web/node_modules/x.js web/dist/a.js web/coverage/b.json .env .env.local app/.env data.sqlite local.db; do
  git -C "$repo" reset -q --hard "$allowed"
  mkdir -p "$repo/$(dirname "$bad")"
  echo x > "$repo/$bad"
  tip="$(commit "add $bad")"
  expect "forbidden: $bad (tip tree)"    1 "forbidden file" "$tip"
  expect "forbidden: $bad (range)"       1 "forbidden file" "$tip" "$allowed"
done

# Oversized blob.
git -C "$repo" reset -q --hard "$allowed"
dd if=/dev/zero of="$repo/big.bin" bs=1024 count=1100 2> /dev/null
big="$(commit "add big file")"
expect "blob over 1 MiB"                 1 "exceeds 1 MiB" "$big"

# Added in one commit and removed in the next: the tip tree is clean, the pushed range is not.
git -C "$repo" rm -q -f big.bin
mkdir -p "$repo/node_modules/pkg" && echo x > "$repo/node_modules/pkg/i.js"
commit "remove big, add node_modules" > /dev/null
git -C "$repo" rm -q -r -f node_modules
removed="$(commit "remove node_modules")"
expect "tip tree alone is clean"         0 "" "$removed"
expect "range catches intermediate big"  1 "exceeds 1 MiB" "$removed" "$allowed"
expect "range catches intermediate dir"  1 "node_modules/pkg/i.js" "$removed" "$allowed"
expect "range after the bad commits ok"  0 "" "$removed" "$removed"

# Submodule/gitlink entries get the path policy too (they have no blob to size).
git -C "$repo" reset -q --hard "$allowed"
git -C "$repo" update-index --add --cacheinfo "160000,$base,node_modules"
git -C "$repo" commit -q -m "gitlink at node_modules" # not `commit`: git add -A would drop the entry (no directory on disk)
gitlink_bad="$(git -C "$repo" rev-parse HEAD)"
expect "gitlink at root node_modules (tip)"   1 "forbidden file" "$gitlink_bad"
expect "gitlink at root node_modules (range)" 1 "forbidden file" "$gitlink_bad" "$allowed"
git -C "$repo" reset -q --hard "$allowed"
git -C "$repo" update-index --add --cacheinfo "160000,$base,vendor/lib"
git -C "$repo" commit -q -m "gitlink at vendor/lib"
gitlink_ok="$(git -C "$repo" rev-parse HEAD)"
expect "an ordinary gitlink is fine"          0 "" "$gitlink_ok" "$allowed"

# A forbidden file that only a merge commit introduces (a conflict resolution), removed again by the next commit.
git -C "$repo" reset -q --hard "$allowed"
git -C "$repo" checkout -q -b merge-side "$allowed"
echo side > "$repo/side.txt"
commit "side branch" > /dev/null
git -C "$repo" checkout -q main
echo main > "$repo/main-only.txt"
commit "main branch" > /dev/null
git -C "$repo" merge --no-ff --no-commit -q merge-side > /dev/null 2>&1 || true
echo SECRET=1 > "$repo/.env"
commit "merge with .env" > /dev/null
git -C "$repo" rm -q -f .env
merge_removed="$(commit "drop .env")"
expect "tip tree alone is clean after a merge-only .env"  0 "" "$merge_removed"
expect "range catches a file only a merge added"          1 ".env" "$merge_removed" "$allowed"

# A symlink is a blob at its path: the path policy applies to it, and an ordinary symlink is fine.
git -C "$repo" reset -q --hard "$allowed"
ln -s README.md "$repo/node_modules"
symlink_bad="$(commit "symlink named node_modules")"
expect "symlink at a forbidden path (tip)"    1 "forbidden file" "$symlink_bad"
expect "symlink at a forbidden path (range)"  1 "forbidden file" "$symlink_bad" "$allowed"
git -C "$repo" reset -q --hard "$allowed"
ln -s README.md "$repo/docs-link"
symlink_ok="$(commit "ordinary symlink")"
expect "an ordinary symlink is fine"          0 "" "$symlink_ok" "$allowed"

# With no known base: --history checks every commit reachable from the tip, --outgoing every commit no remote has.
git -C "$repo" reset -q --hard "$allowed"
echo SECRET=1 > "$repo/.env"
commit "add .env" > /dev/null
git -C "$repo" rm -q -f .env
env_removed="$(commit "remove .env")"
echo more > "$repo/more.md"
tip_clean="$(commit "later clean commit")"
expect "tip tree alone misses an old .env"    0 "" "$tip_clean"
expect "--history finds an old .env"          1 ".env" "$tip_clean" --history
expect "--outgoing finds an old .env"         1 ".env" "$tip_clean" --outgoing
git init -q --template= --bare "$tmp/remote.git"
git -C "$repo" remote add origin "$tmp/remote.git"
git -C "$repo" push -q origin "$env_removed:refs/heads/seen"
git -C "$repo" fetch -q origin
expect "--outgoing skips what a remote has"   0 "" "$tip_clean" --outgoing
expect "--history still checks everything"    1 ".env" "$tip_clean" --history
expect "unknown option fails"                 64 "unknown option" "$tip_clean" --nope

# Failures to enumerate must fail, not pass silently.
broken="$tmp/broken"
new_repo "$broken"
echo one > "$broken/a.txt"
git -C "$broken" add -A && git -C "$broken" commit -q -m one
first="$(git -C "$broken" rev-parse HEAD)"
mkdir "$broken/dir" && echo two > "$broken/dir/b.txt"
git -C "$broken" add -A && git -C "$broken" commit -q -m two
second="$(git -C "$broken" rev-parse HEAD)"
subtree="$(git -C "$broken" rev-parse "$second:dir")"
chmod u+w "$broken/.git/objects/${subtree:0:2}" "$broken/.git/objects/${subtree:0:2}/${subtree:2}"
rm -f "$broken/.git/objects/${subtree:0:2}/${subtree:2}"
rc=0
(cd "$broken" && bash "$script" "$second") > /dev/null 2> "$tmp/err" || rc=$?
if [[ $rc -eq 0 ]]; then echo "FAIL missing tree object must fail the tip check"; failures=$((failures + 1)); else echo "ok   missing tree object fails the tip check"; fi
rc=0
(cd "$broken" && bash "$script" "$second" "$first") > /dev/null 2> "$tmp/err" || rc=$?
if [[ $rc -eq 0 ]]; then echo "FAIL missing tree object must fail the range check"; failures=$((failures + 1)); else echo "ok   missing tree object fails the range check"; fi

# A blob whose size cannot be read (partial clone, corruption) must fail in BOTH paths, never be skipped.
# Fault injection on owned synthetic repositories only: one new blob's loose object file is removed.
sizerepo="$tmp/sizes"
new_repo "$sizerepo"
echo a > "$sizerepo/a.txt"
git -C "$sizerepo" add -A && git -C "$sizerepo" commit -q -m a
size_a="$(git -C "$sizerepo" rev-parse HEAD)"
echo "payload that will go missing" > "$sizerepo/gone.txt"
git -C "$sizerepo" add -A && git -C "$sizerepo" commit -q -m "add gone"
size_b="$(git -C "$sizerepo" rev-parse HEAD)"
git -C "$sizerepo" rm -q -f gone.txt && git -C "$sizerepo" commit -q -m "remove gone"
size_c="$(git -C "$sizerepo" rev-parse HEAD)"
gone_blob="$(git -C "$sizerepo" rev-parse "$size_b:gone.txt")"
gone_file="$sizerepo/.git/objects/${gone_blob:0:2}/${gone_blob:2}"
if [[ -f "$gone_file" ]]; then
  chmod u+w "$sizerepo/.git/objects/${gone_blob:0:2}" "$gone_file"
  find "$sizerepo/.git/objects/${gone_blob:0:2}" -name "${gone_blob:2}" -type f -delete
fi
if git -C "$sizerepo" cat-file -e "$gone_blob" 2> /dev/null; then echo "FAIL fault injection did not remove the blob"; failures=$((failures + 1)); fi
sexpect() { # NAME WANT PATTERN REPO -- args...
  local name="$1" want="$2" pattern="$3" rdir="$4"; shift 5
  local rc=0
  (cd "$rdir" && bash "$script" "$@") > "$tmp/out" 2> "$tmp/err" || rc=$?
  if [[ $rc -ne $want ]]; then echo "FAIL $name: want rc=$want got rc=$rc"; cat "$tmp/err"; failures=$((failures + 1)); return; fi
  if [[ -n "$pattern" ]] && ! grep -Fq -- "$pattern" "$tmp/err"; then echo "FAIL $name: stderr lacks '$pattern'"; cat "$tmp/err"; failures=$((failures + 1)); return; fi
  echo "ok   $name"
}
sexpect "tip tree without the missing blob is fine"  0 "" "$sizerepo" -- "$size_c"
sexpect "range with a missing blob fails (size unavailable)" 1 "object size unavailable" "$sizerepo" -- "$size_c" "$size_a"
sexpect "tip with a missing blob fails (size unavailable)"   1 "object size unavailable" "$sizerepo" -- "$size_b"

# A size that is not a number, or a short answer, must fail too (a git stub answers cat-file --batch-check).
realgit="$(command -v git)"
mkdir "$tmp/gitstub"
cat > "$tmp/gitstub/git" <<STUB
#!/bin/sh
if [ "\$1" = cat-file ] && [ "\${STUB_SIZES:-}" != real ]; then
  cat > /dev/null
  case "\${STUB_SIZES:-}" in
    garbage) echo notanumber ;;
    short) ;;
  esac
  exit 0
fi
exec "$realgit" "\$@"
STUB
chmod +x "$tmp/gitstub/git"
rc=0; (cd "$repo" && PATH="$tmp/gitstub:$PATH" STUB_SIZES=garbage bash "$script" "$symlink_ok" "$allowed") > /dev/null 2> "$tmp/err" || rc=$?
if [[ $rc -eq 1 ]] && grep -Fq "object size unavailable" "$tmp/err"; then echo "ok   a non-numeric size fails the range check"; else echo "FAIL non-numeric size rc=$rc"; cat "$tmp/err"; failures=$((failures + 1)); fi
rc=0; (cd "$repo" && PATH="$tmp/gitstub:$PATH" STUB_SIZES=short bash "$script" "$symlink_ok" "$allowed") > /dev/null 2> "$tmp/err" || rc=$?
if [[ $rc -eq 1 ]] && grep -Fq "size count mismatch" "$tmp/err"; then echo "ok   a missing size line fails the range check"; else echo "FAIL missing size line rc=$rc"; cat "$tmp/err"; failures=$((failures + 1)); fi
rc=0; (cd "$repo" && PATH="$tmp/gitstub:$PATH" STUB_SIZES=real bash "$script" "$symlink_ok" "$allowed") > /dev/null 2> "$tmp/err" || rc=$?
if [[ $rc -eq 0 ]]; then echo "ok   the git stub passes real answers through (control)"; else echo "FAIL git stub control rc=$rc"; cat "$tmp/err"; failures=$((failures + 1)); fi

if (( failures > 0 )); then
  echo "check-repo-hygiene: $failures failure(s)" >&2
  exit 1
fi
echo "check-repo-hygiene: OK"

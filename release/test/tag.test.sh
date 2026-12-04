#!/usr/bin/env bash
# Tests for release/tag.sh in a clone of a local bare repository standing in for the public one.
# Needs git and node.   bash release/test/tag.test.sh
set -uo pipefail
PKG="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
export GIT_AUTHOR_NAME=Tester GIT_AUTHOR_EMAIL=tester@example.invalid
export GIT_COMMITTER_NAME=Tester GIT_COMMITTER_EMAIL=tester@example.invalid
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

pass=0; fail=0
ok() { pass=$((pass + 1)); }
no() { fail=$((fail + 1)); echo "FAIL $1"; }
is() { if [ "$2" = "$3" ]; then ok; else no "$1: expected '$3', got '$2'"; fi; }

PUBLIC="$TMP/public.git" WORK="$TMP/work"
git init -q --bare -b main "$PUBLIC"
git clone -q "$PUBLIC" "$WORK" 2>/dev/null
version() { printf '{"name":"stellarator","version":"%s"}\n' "$1" > "$WORK/package.json"; git -C "$WORK" add -A; git -C "$WORK" commit -qm "Version ${1:-none}"; git -C "$WORK" push -q origin HEAD:main; }
tag() { (cd "$WORK" && bash "$PKG/release/tag.sh" "$@" 2>/dev/null); }
tags() { git -C "$PUBLIC" for-each-ref --format='%(refname:short)' refs/tags | tr '\n' ' '; }
at() { git -C "$PUBLIC" rev-parse "refs/tags/$1^{commit}"; }

# A push to main whose version has no tag: the tag is made on that commit and named.
version 1.2.3
out="$(tag branch main)"; is "new version: exit" "$?" 0
is "new version: names the tag" "$out" "v1.2.3"
is "new version: the tag is there" "$(tags)" "v1.2.3 "
is "new version: on the pushed commit" "$(at v1.2.3)" "$(git -C "$WORK" rev-parse HEAD)"

# A later push to main with the same version releases nothing and moves nothing.
first="$(at v1.2.3)"
git -C "$WORK" commit -q --allow-empty -m "A fix" && git -C "$WORK" push -q origin HEAD:main
out="$(tag branch main)"; is "same version: exit" "$?" 0
is "same version: names nothing" "$out" ""
is "same version: the tag stays" "$(at v1.2.3)" "$first"

# A pushed tag is the release, as before: named, and nothing is pushed.
out="$(tag tag v9.9.9)"; is "pushed tag: exit" "$?" 0
is "pushed tag: names it" "$out" "v9.9.9"
is "pushed tag: makes no tag" "$(tags)" "v1.2.3 "

# A prerelease version is tagged too.
version 1.3.0-rc.1
out="$(tag branch main)"; is "prerelease: names the tag" "$out" "v1.3.0-rc.1"

# A version that is not one makes no tag.
for bad in "1.2" "v1.2.4" "1.2.4;x" "../1.2.4" ""; do
  version "$bad"
  out="$(tag branch main)"; is "bad version '$bad': exit" "$?" 1
  is "bad version '$bad': names nothing" "$out" ""
done
is "bad versions made no tag" "$(tags)" "v1.2.3 v1.3.0-rc.1 "

# A repository that cannot be asked fails: no tag is named for a release nobody checked.
version 2.0.0
git -C "$WORK" remote set-url origin "$TMP/nowhere.git"
out="$(tag branch main)"; is "unreachable: fails" "$([ "$?" -ne 0 ] && echo failed)" "failed"
is "unreachable: names nothing" "$out" ""

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]

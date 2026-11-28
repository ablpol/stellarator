#!/usr/bin/env bash
# Tests for release/mirror.sh against a copy of this package in a throwaway monorepo, with a local
# bare repository standing in for the public one (MIRROR_REMOTE). Needs git and node.
#   bash release/test/mirror.test.sh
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
# grep reads all of it: with -q it leaves at its first match, printf's next line then breaks the pipe,
# and under pipefail a text that is there counts as missing.
has() { if printf '%s' "$3" | grep -F -- "$2" >/dev/null; then ok; else no "$1: expected '$2' in: $3"; fi; }
lacks() { if printf '%s' "$3" | grep -F -- "$2" >/dev/null; then no "$1: did not expect '$2' in: $3"; else ok; fi; }
is() { if [ "$2" = "$3" ]; then ok; else no "$1: expected '$3', got '$2'"; fi; }

MONO="$TMP/mono" PUBLIC="$TMP/public.git"
git init -q -b main "$MONO"
mkdir -p "$MONO/packages/stellarator" "$MONO/apps"
# The copy starts without a lockfile, whether or not the package has one, so the refusal below is tested.
# Nor its own .git: in the public repository's checkout this package is the root, and a repository
# inside the monorepo would keep its files out of every commit made there.
tar -C "$PKG" --exclude=node_modules --exclude=dist --exclude=bun.lock --exclude=./.git -cf - . | tar -C "$MONO/packages/stellarator" -xf -
# The copy starts private, whatever the package says now, so that refusal is tested too.
node -e 'const f=process.argv[1],p=require(f);p.private=true;require("fs").writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$MONO/packages/stellarator/package.json"
echo private > "$MONO/apps/secret.txt"
git -C "$MONO" add -A && git -C "$MONO" commit -qm "A private commit message"
git init -q --bare -b main "$PUBLIC"
export MIRROR_REMOTE="$PUBLIC"
version="$(node -p 'require(process.argv[1]).version' "$MONO/packages/stellarator/package.json")"

mirror() { bash "$MONO/packages/stellarator/release/mirror.sh" "$@" 2>&1; }
refs() { git -C "$PUBLIC" for-each-ref --format='%(refname)' | tr '\n' ' '; }
commit() { git -C "$MONO" add -A && git -C "$MONO" commit -qm "$1"; }

# Refusals: nothing reaches the public repository.
out="$(mirror ablpol/stellarator "$version")"; is "no bun.lock: exit" "$?" 1
has "no bun.lock: says so" "bun.lock" "$out"
echo '{"lockfileVersion": 1}' > "$MONO/packages/stellarator/bun.lock"
out="$(mirror ablpol/stellarator "$version")"; is "uncommitted bun.lock: exit" "$?" 1
has "uncommitted changes: says so" "uncommitted" "$out"
commit "Add the lockfile"
# A private package is not published: the mirror refuses it, main included.
out="$(mirror ablpol/stellarator "$version")"; is "private: exit" "$?" 1
has "private: says so" "private" "$out"
out="$(mirror ablpol/stellarator)"; is "private, main only: exit" "$?" 1
is "private pushed nothing" "$(refs)" ""
node -e 'const f=process.argv[1],p=require(f);p.private=false;require("fs").writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$MONO/packages/stellarator/package.json"
commit "Ready to publish"
out="$(mirror ablpol/stellarator 9.9.9)"; is "other version: exit" "$?" 1
has "other version: names package.json" "package.json" "$out"
for bad in "v$version" 1.2 "1.2.3;rm" "../1.2.3"; do
  out="$(mirror ablpol/stellarator "$bad")"; is "bad version $bad: exit" "$?" 1
done
out="$(mirror not-a-repo "$version")"; is "bad repository: exit" "$?" 1
out="$(mirror)"; is "no arguments: exit" "$?" 1
has "no arguments: usage" "usage" "$out"
# A file that names the private repository stops the publish, and says where. The names are split
# here so that this test is not itself such a file; the engine's own id prefix alone is no such name.
for name in "mis""ix" "apps""/api/src/x.ts" "packages/sha""red" "docs/20""26-01-01-plan/a.md" "resea""rch/notes.md" "ben""ch/tbench/x.py"; do
  echo "// see $name" > "$MONO/packages/stellarator/src/leak.ts"
  commit "A comment that names $name"
  out="$(mirror ablpol/stellarator "$version")"; is "names $name: exit" "$?" 1
  has "names $name: says so" "names the private repository" "$out"
  has "names $name: says where" "src/leak.ts" "$out"
done
rm "$MONO/packages/stellarator/src/leak.ts"
commit "The comment is gone"
is "refusals pushed nothing" "$(refs)" ""

# A dry run stops before pushing.
out="$(MIRROR_DRY_RUN=1 mirror ablpol/stellarator "$version")"; is "dry run: exit" "$?" 0
has "dry run: says so" "dry run" "$out"
is "dry run pushed nothing" "$(refs)" ""

# The release: one snapshot commit of the package at the root, tagged.
out="$(mirror ablpol/stellarator "$version")"; is "release: exit" "$?" 0
is "release: main and the tag" "$(refs)" "refs/heads/main refs/tags/v$version "
is "tag on main" "$(git -C "$PUBLIC" rev-parse "v$version^{commit}")" "$(git -C "$PUBLIC" rev-parse main)"
is "commit message" "$(git -C "$PUBLIC" log -1 --format=%s main)" "Release v$version"
tree="$(git -C "$PUBLIC" ls-tree -r --name-only main)"
has "package.json at the root" "$(printf '\npackage.json\n')" "$(printf '\n%s\n' "$tree")"
has "the workflows" ".github/workflows/release.yml" "$tree"
has "the lockfile" "bun.lock" "$tree"
lacks "nothing from the monorepo" "secret.txt" "$tree"
lacks "no packages/ prefix" "packages/" "$tree"
lacks "no private history" "private commit" "$(git -C "$PUBLIC" log --all --format=%B)"
is "one commit" "$(git -C "$PUBLIC" rev-list --count main)" 1
is "file modes kept" "$(git -C "$PUBLIC" ls-tree main release/mirror.sh | cut -c1-6)" 100755

out="$(mirror ablpol/stellarator "$version")"; is "same version again: exit" "$?" 1
has "same version again: tag exists" "already" "$out"

# Promoting stable: main moves, no tag; a stable version with no release is refused.
mkdir -p "$MONO/packages/stellarator/release/channels"
echo 9.9.9 > "$MONO/packages/stellarator/release/channels/stable"; commit "Stable 9.9.9"
out="$(mirror ablpol/stellarator)"; is "stable without a release: exit" "$?" 1
has "stable without a release: says so" "9.9.9" "$out"
echo "$version" > "$MONO/packages/stellarator/release/channels/stable"; commit "Stable"
out="$(MIRROR_MESSAGE="Promote $version to stable" mirror ablpol/stellarator)"; is "promote stable: exit" "$?" 0
is "promote stable: the subject given" "$(git -C "$PUBLIC" log -1 --format=%s main)" "Promote $version to stable"
is "promote stable: no new tag" "$(refs)" "refs/heads/main refs/tags/v$version "
is "promote stable: the file" "$(git -C "$PUBLIC" show main:release/channels/stable)" "$version"
is "promote stable: on top of the release" "$(git -C "$PUBLIC" rev-list --count main)" 2

# The next release replaces the tree: a file removed here is removed there.
git -C "$MONO" rm -q packages/stellarator/vitest.config.ts
node -e 'const f=process.argv[1],p=require(f);p.version="7.8.9-rc.1";require("fs").writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$MONO/packages/stellarator/package.json"
commit "Next"
out="$(mirror ablpol/stellarator 7.8.9-rc.1)"; is "next release: exit" "$?" 0
lacks "removed file gone" "vitest.config.ts" "$(git -C "$PUBLIC" ls-tree -r --name-only main)"
is "next release: tag" "$(git -C "$PUBLIC" rev-parse "v7.8.9-rc.1^{commit}")" "$(git -C "$PUBLIC" rev-parse main)"
is "linear history" "$(git -C "$PUBLIC" rev-list --count main)" 3

# Main mirrored first, then released with nothing changed since: the tag goes on main as it is.
node -e 'const f=process.argv[1],p=require(f);p.version="7.9.0";require("fs").writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$MONO/packages/stellarator/package.json"
commit "7.9.0"
out="$(mirror ablpol/stellarator)"; is "main first: exit" "$?" 0
out="$(mirror ablpol/stellarator 7.9.0)"; is "then the release: exit" "$?" 0
is "then the release: tag on main" "$(git -C "$PUBLIC" rev-parse "v7.9.0^{commit}")" "$(git -C "$PUBLIC" rev-parse main)"
is "then the release: no new commit" "$(git -C "$PUBLIC" rev-list --count main)" 4

echo "mirror: $pass passed, $fail failed"
[ "$fail" = 0 ]

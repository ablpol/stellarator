#!/usr/bin/env bash
# Publishes packages/stellarator to its public repository as one snapshot commit, never this
# repository's history: clones the public repository, replaces its tree with the package as
# committed here, commits, and pushes main, plus the tag v<version> when a version is given
# (that tag starts release.yml there).
#
#   bash packages/stellarator/release/mirror.sh <owner/name> <version>   a release
#   bash packages/stellarator/release/mirror.sh <owner/name>             main only (e.g. promoting stable)
#
# Refuses: a package that names the private repository (its name, its other packages, its documents),
# uncommitted changes in packages/stellarator, no committed bun.lock (the release installs
# with --frozen-lockfile), a package.json whose "private" is true (the switch that holds a
# publish back; false since 2026-11-27), a version that is not package.json's or whose tag exists, and a
# release/channels/stable that names a version with no release.
# MIRROR_REMOTE overrides the remote (tests); MIRROR_DRY_RUN=1 does everything but push;
# MIRROR_MESSAGE is the subject of a main-only commit, in place of "Update".
set -euo pipefail

fail() { echo "mirror: $*" >&2; exit 1; }
[ "$#" -ge 1 ] && [ "$#" -le 2 ] || fail "usage: release/mirror.sh <owner/name> [version]"
repo="$1" version="${2:-}"
version_pattern='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "not a repository: $repo (expected owner/name)"
if [ -n "$version" ] && ! [[ "$version" =~ $version_pattern ]]; then
  fail "not a version: $version (expected 1.2.3 or 1.2.3-rc.1, no leading v)"
fi

root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
pkg=packages/stellarator
[ -z "$(git -C "$root" status --porcelain -- "$pkg")" ] \
  || fail "uncommitted changes in $pkg; commit them first, the mirror publishes what is committed."
git -C "$root" cat-file -e "HEAD:$pkg/bun.lock" 2>/dev/null \
  || fail "$pkg/bun.lock is not committed; the release installs with --frozen-lockfile."
private="$(git -C "$root" show "HEAD:$pkg/package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).private === true')"
[ "$private" = false ] || fail "$pkg/package.json is private: it is not ready to publish."
if [ -n "$version" ]; then
  committed="$(git -C "$root" show "HEAD:$pkg/package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
  [ "$version" = "$committed" ] || fail "version $version is not $committed, the version in $pkg/package.json."
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git clone -q "${MIRROR_REMOTE:-https://github.com/$repo.git}" "$tmp/public" 2>/dev/null \
  || fail "could not clone ${MIRROR_REMOTE:-https://github.com/$repo.git}"
cd "$tmp/public"
if git rev-parse -q --verify refs/remotes/origin/main >/dev/null; then git checkout -q -B main origin/main
else git symbolic-ref HEAD refs/heads/main
fi
if [ -n "$version" ] && git rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
  fail "the tag v$version already exists in $repo."
fi

git rm -rqf --ignore-unmatch .
git -C "$root" archive "HEAD:$pkg" | tar -xf -
# Only this package goes out: a file that names the private repository, another of its packages or
# its documents stops the publish. The quotes are split so that this script does not name them; the
# one id prefix the engine has always saved under is let through.
private_names="mis""ix|apps/(api|mobile|landing)|packages/sha""red|docs/20[0-9]{2}-|resea""rch/|ben""ch/tbench"
named="$(grep -rnIiE --exclude-dir=.git "$private_names" . | sed 's/msg_mis''ixnote_//g' | grep -iE "$private_names" | head -n 5 || true)"
[ -z "$named" ] || fail "the package names the private repository; remove these first:"$'\n'"$named"
if [ -f release/channels/stable ]; then
  stable="$(head -n 1 release/channels/stable)"
  [[ "$stable" =~ $version_pattern ]] || fail "release/channels/stable holds '$stable', not a version."
  [ "$stable" = "$version" ] || git rev-parse -q --verify "refs/tags/v$stable" >/dev/null \
    || fail "release/channels/stable names $stable, which has no release in $repo."
fi
git add -A
if [ -n "$version" ]; then
  # Nothing changed since main was last mirrored: the tag goes on main as it is.
  if ! git diff --cached --quiet || ! git rev-parse -q --verify HEAD >/dev/null; then
    git commit -qm "Release v$version"
  fi
  git tag -a "v$version" -m "v$version"
  refs=(HEAD:refs/heads/main "refs/tags/v$version")
else
  git diff --cached --quiet && { echo "mirror: nothing changed; nothing to push."; exit 0; }
  git commit -qm "${MIRROR_MESSAGE:-Update}"
  refs=(HEAD:refs/heads/main)
fi
git show --stat --format='%s' HEAD | tail -n 1
if [ "${MIRROR_DRY_RUN:-}" = 1 ]; then
  echo "mirror: dry run: would push ${refs[*]} to $repo."
  exit 0
fi
git push -q --atomic origin "${refs[@]}"
echo "mirror: pushed ${refs[*]} to $repo."

#!/usr/bin/env bash
# Names the release a push stands for, on standard output, or nothing when there is none.
#
#   bash release/tag.sh tag v1.2.3     a pushed tag is the release
#   bash release/tag.sh branch main    a push to main: the version in package.json, when it has
#                                      no tag yet, is tagged on this commit and is the release
#
# So merging a release's commit into main releases it, with no tag pushed by hand. Run in a
# checkout whose origin it may push to. It fails, naming nothing, on a version that is not one
# and when origin cannot be asked: no release starts on a guess.
set -euo pipefail

fail() { echo "tag: $*" >&2; exit 1; }
[ "$#" -eq 2 ] || fail "usage: release/tag.sh <tag|branch> <name>"
if [ "$1" = tag ]; then printf '%s\n' "$2"; exit 0; fi

version="$(node -p 'require("./package.json").version')"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] \
  || fail "package.json's version '$version' is not a version (expected 1.2.3 or 1.2.3-rc.1)."
tag="v$version"
# ls-remote answers 2 when origin has no such tag; anything else it could not say.
found=0
git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null 2>&1 || found=$?
case "$found" in
  0) echo "tag: $tag is released already; nothing to do." >&2; exit 0 ;;
  2) ;;
  *) fail "could not ask origin for $tag." ;;
esac
git push -q origin "HEAD:refs/tags/$tag" >&2
printf '%s\n' "$tag"

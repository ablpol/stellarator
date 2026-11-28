#!/usr/bin/env bash
# Writes <dir>/SHA256SUMS: one "<sha256>  <name>" line per stellarator-* binary in <dir>, sorted by
# name, in the format `sha256sum -c` reads.
#
#   release/sums.sh <dir>
set -euo pipefail
dir="${1:?usage: release/sums.sh <dir>}"
cd "$dir"
set -- stellarator-*
[ -e "$1" ] || { echo "sums: no stellarator-* files in $dir" >&2; exit 1; }
if command -v sha256sum >/dev/null; then sum() { sha256sum "$@"; }
else sum() { shasum -a 256 "$@"; }
fi
printf '%s\n' "$@" | LC_ALL=C sort | while IFS= read -r name; do sum "$name"; done > SHA256SUMS.tmp
mv SHA256SUMS.tmp SHA256SUMS

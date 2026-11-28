#!/usr/bin/env bash
# Builds the single-file binary for each platform with Bun's compiler.
#
#   release/build.sh <version> <outdir> [target...]
#
# Targets: linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl darwin-x64 darwin-arm64; none means
# all six. Writes <outdir>/stellarator-<target> for each and <outdir>/VERSION. The entry is src/cli.ts,
# or STELLARATOR_ENTRY. Bun cross-compiles every target from one machine; the release workflow
# builds the macOS two on macOS so they can be checked and signed there.
set -euo pipefail

usage() { echo "usage: release/build.sh <version> <outdir> [target...]" >&2; exit 1; }
[ "$#" -ge 2 ] || usage
version="$1" out="$2"; shift 2
if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  echo "build: not a version: $version (expected 1.2.3 or 1.2.3-rc.1)" >&2
  exit 1
fi

bun_target() {
  case "$1" in
    linux-x64 | linux-arm64 | linux-x64-musl | linux-arm64-musl | darwin-x64 | darwin-arm64) echo "bun-$1" ;;
    *) return 1 ;;
  esac
}

[ "$#" -gt 0 ] || set -- linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl darwin-x64 darwin-arm64
for target in "$@"; do
  bun_target "$target" >/dev/null || { echo "build: unknown target: $target" >&2; exit 1; }
done

here="$(cd "$(dirname "$0")" && pwd)"
entry="${STELLARATOR_ENTRY:-$here/../src/cli.ts}"
mkdir -p "$out"
for target in "$@"; do
  # No autoloading: the binary must not read a .env or run a bunfig.toml preload from the folder it is started in.
  bun build "$entry" --compile --bytecode --format=esm --minify --sourcemap=none --target="$(bun_target "$target")" \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile "$out/stellarator-$target"
done
printf '%s\n' "$version" > "$out/VERSION"

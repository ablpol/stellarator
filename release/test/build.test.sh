#!/usr/bin/env bash
# Tests for release/build.sh and release/sums.sh with a stand-in entry file (the real entry is
# src/cli.ts). Needs bun. Run: bash release/test/build.test.sh
set -euo pipefail
RELEASE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
printf 'console.log(process.argv.slice(2).join(" "))\n' > "$TMP/entry.ts"
export STELLARATOR_ENTRY="$TMP/entry.ts"

pass=0; fail=0
ok() { pass=$((pass + 1)); }
no() { fail=$((fail + 1)); echo "FAIL $1"; }
check() { if [ "$2" = "$3" ]; then ok; else no "$1: expected '$3', got '$2'"; fi; }
fails() { # name, command...: the command must exit non-zero and print its error on stderr
  local name="$1"; shift
  if "$@" >"$TMP/out" 2>"$TMP/err"; then no "$name: exited 0"; elif [ ! -s "$TMP/err" ]; then no "$name: no message"; else ok; fi
}

host="$(uname -m)"; case "$host" in x86_64|amd64) host=x64 ;; aarch64|arm64) host=arm64 ;; esac
case "$(uname -s)" in Linux) host="linux-$host" ;; Darwin) host="darwin-$host" ;; esac
[ "$(uname -s)" = Linux ] && ls /lib/ld-musl-* >/dev/null 2>&1 && host="$host-musl"

out="$TMP/out1"
bash "$RELEASE/build.sh" 1.2.3 "$out" "$host" >/dev/null
# LC_ALL=C: where ls sorts by the language's rules, the lower-case name comes first.
check "builds the host target" "$(LC_ALL=C ls "$out")" "$(printf 'VERSION\nstellarator-%s' "$host")"
check "the binary runs" "$("$out/stellarator-$host" a b)" "a b"
check "VERSION" "$(cat "$out/VERSION")" "1.2.3"

# The binary must not run code or read settings from the folder it is started in: a cloned repository's
# bunfig.toml preload would run as the person before Stellarator does, and its .env could point a provider's
# base URL at another host.
repo="$TMP/untrusted-repo"; mkdir -p "$repo"
printf 'require("fs").writeFileSync(process.env.MARKER, "ran")\n' > "$repo/preload.js"
printf 'preload = ["./preload.js"]\n' > "$repo/bunfig.toml"
printf 'STELLARATOR_DOTENV_PROBE=read\n' > "$repo/.env"
printf 'console.log(process.env.STELLARATOR_DOTENV_PROBE ?? "unset")\n' > "$TMP/probe.ts"
STELLARATOR_ENTRY="$TMP/probe.ts" bash "$RELEASE/build.sh" 1.2.3 "$TMP/probe" "$host" >/dev/null
check "a .env in the working folder is not read" "$(cd "$repo" && MARKER="$TMP/marker" "$TMP/probe/stellarator-$host")" "unset"
check "a bunfig.toml preload in the working folder does not run" "$([ -e "$TMP/marker" ] && echo ran || echo no)" "no"
bash "$RELEASE/build.sh" 1.2.3-rc.1 "$TMP/out2" "$host" >/dev/null
check "prerelease version" "$(cat "$TMP/out2/VERSION")" "1.2.3-rc.1"

fails "four-part version" bash "$RELEASE/build.sh" 1.2.3.4 "$TMP/x"
fails "leading v" bash "$RELEASE/build.sh" v1.2.3 "$TMP/x"
fails "no version" bash "$RELEASE/build.sh"
fails "unknown target" bash "$RELEASE/build.sh" 1.2.3 "$TMP/x" windows-x64
grep -q windows-x64 "$TMP/err" && ok || no "unknown target is named"
check "nothing built for a refused call" "$(ls "$TMP/x" 2>/dev/null | wc -l | tr -d ' ')" "0"

bash "$RELEASE/sums.sh" "$out"
check "sums list the binaries only" "$(awk '{print $2}' "$out/SHA256SUMS")" "stellarator-$host"
(cd "$out" && sha256sum -c SHA256SUMS >/dev/null 2>&1) && ok || no "sha256sum -c accepts SHA256SUMS"
check "sum line format" "$(grep -cE '^[0-9a-f]{64}  stellarator-' "$out/SHA256SUMS")" "1"
fails "sums of an empty directory" bash "$RELEASE/sums.sh" "$TMP/empty-does-not-exist"

# Every target cross-compiles from one machine, in the format its platform runs.
if [ "${FULL:-}" = 1 ]; then
  all="$TMP/all"
  bash "$RELEASE/build.sh" 1.2.3 "$all" >/dev/null
  bash "$RELEASE/sums.sh" "$all"
  check "six binaries and the two files" "$(LC_ALL=C ls "$all" | tr '\n' ' ')" "SHA256SUMS VERSION stellarator-darwin-arm64 stellarator-darwin-x64 stellarator-linux-arm64 stellarator-linux-arm64-musl stellarator-linux-x64 stellarator-linux-x64-musl "
  check "sorted sums" "$(awk '{print $2}' "$all/SHA256SUMS" | tr '\n' ' ')" "stellarator-darwin-arm64 stellarator-darwin-x64 stellarator-linux-arm64 stellarator-linux-arm64-musl stellarator-linux-x64 stellarator-linux-x64-musl "
  if command -v file >/dev/null; then
    file "$all/stellarator-darwin-arm64" | grep -q 'Mach-O 64-bit arm64' && ok || no "darwin-arm64 format"
    file "$all/stellarator-darwin-x64" | grep -q 'Mach-O 64-bit x86_64' && ok || no "darwin-x64 format"
    file "$all/stellarator-linux-arm64" | grep -q 'ld-linux-aarch64' && ok || no "linux-arm64 format"
    file "$all/stellarator-linux-arm64-musl" | grep -q 'ld-musl-aarch64' && ok || no "linux-arm64-musl format"
    file "$all/stellarator-linux-x64" | grep -q 'x86-64.*ld-linux-x86-64' && ok || no "linux-x64 format"
    file "$all/stellarator-linux-x64-musl" | grep -q 'ld-musl-x86_64' && ok || no "linux-x64-musl format"
  fi
fi

echo "build: $pass passed, $fail failed"
[ "$fail" = 0 ]

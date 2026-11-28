#!/usr/bin/env bash
# Tests for release/install.sh against a fake release, offline, each scenario in a new HOME.
#   bash release/test/install.test.sh
# Starts release/test/fake-release.mjs itself (needs node), unless FAKE_URL and FAKE_ROOT name a
# server already running over that directory (release/test/install-docker.sh does that, so the
# containers need no node). Runs under bash 3.2 too, as macOS has it. IN_CONTAINER=1 also runs the scenarios that need a throwaway machine:
# a real sudo from the user alice.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
INSTALL="$HERE/../install.sh"
TMP="$(mktemp -d)"
SERVER=''
cleanup() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT

if [ -z "${FAKE_URL:-}" ]; then
  FAKE_ROOT="$TMP/srv"
  mkdir -p "$FAKE_ROOT"
  node "$HERE/fake-release.mjs" "$FAKE_ROOT" > "$TMP/port" &
  SERVER=$!
  for _ in $(seq 50); do [ -s "$TMP/port" ] && break; node -e 'setTimeout(()=>{},100)'; done
  FAKE_URL="http://127.0.0.1:$(cat "$TMP/port")"
fi

# Where the installer puts PATH for bash: .bashrc, and on macOS the profile its login shells read.
PROFILE=.bashrc
if [ "$(uname -s)" = Darwin ]; then PROFILE=.profile; fi

pass=0; fail=0
ok() { pass=$((pass + 1)); }
no() { fail=$((fail + 1)); echo "FAIL $1"; }
# grep reads all of it: with -q it leaves at its first match, printf's next line then breaks the pipe,
# and under pipefail a text that is there counts as missing.
has() { if printf '%s' "$3" | grep -F -- "$2" >/dev/null; then ok; else no "$1: expected '$2' in: $3"; fi; }
lacks() { if printf '%s' "$3" | grep -F -- "$2" >/dev/null; then no "$1: did not expect '$2' in: $3"; else ok; fi; }
is() { if [ "$2" = "$3" ]; then ok; else no "$1: expected '$3', got '$2'"; fi; }

TARGETS="linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl darwin-x64 darwin-arm64"
sha() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
# publish <version> [broken|silent]: a release with a fake binary per platform that prints
# "stellarator <version>"; broken: the binaries change after SHA256SUMS was written; silent: a
# binary that cannot run (--version exits 1).
publish() {
  local dir="$FAKE_ROOT/releases/download/v$1" t
  mkdir -p "$dir"
  for t in $TARGETS; do
    if [ "${2:-}" = silent ]; then printf '#!/bin/sh\nexit 1\n' > "$dir/stellarator-$t"
    else printf '#!/bin/sh\necho "stellarator %s $*"\n' "$1" > "$dir/stellarator-$t"
    fi
  done
  (cd "$dir" && sha stellarator-* > SHA256SUMS)
  [ "${2:-}" = broken ] && for t in $TARGETS; do echo tampered >> "$dir/stellarator-$t"; done
  printf '%s\n' "$1" > "$dir/VERSION"
}
latest() { printf '%s\n' "$1" > "$FAKE_ROOT/latest"; }
stable() { mkdir -p "$FAKE_ROOT/channels"; printf '%s\n' "$1" > "$FAKE_ROOT/channels/stable"; }

# A PATH that keeps the system's tools but none of the names given, as links in a directory.
without() {
  local shim="$TMP/without-$*" dir file name
  shim="${shim// /-}"
  if [ ! -d "$shim" ]; then
    mkdir -p "$shim"
    for dir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
      [ -d "$dir" ] || continue
      for file in "$dir"/*; do
        name="${file##*/}"
        case " $* " in *" $name "*) continue ;; esac
        [ -e "$shim/$name" ] || ln -s "$file" "$shim/$name"
      done
    done
  fi
  printf '%s' "$shim"
}

H=''
fresh() { H="$TMP/home-$RANDOM$RANDOM"; mkdir -p "$H"; }
BASEPATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
OUT='' CODE=0
# run [VAR=value...] -- [args...]: the installer from the file, in HOME=$H.
run() {
  local vars=()
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do vars+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift
  OUT="$(env -i HOME="$H" PATH="$BASEPATH" SHELL=/bin/bash TERM=dumb \
    STELLARATOR_DOWNLOAD_URL="$FAKE_URL/releases" STELLARATOR_CHANNEL_URL="$FAKE_URL/channels" \
    ${vars[@]+"${vars[@]}"} bash "$INSTALL" "$@" 2>&1)"
  CODE=$?
}
link() { readlink "$H/.local/bin/$1" 2>/dev/null; }
versions() { ls "$H/.local/share/stellarator/versions" 2>/dev/null | tr '\n' ' '; }
V="$H/.local/share/stellarator/versions"

rm -rf "${FAKE_ROOT:?}"/*
publish 1.0.0; publish 1.1.0; publish 1.2.0; publish 2.0.0-rc.1
publish 3.0.0 broken; publish 4.0.0 silent
latest 1.1.0

# 1. A good install, piped as the one-liner runs it.
fresh
OUT="$(env -i HOME="$H" PATH="$BASEPATH" SHELL=/bin/bash STELLARATOR_DOWNLOAD_URL="$FAKE_URL/releases" \
  STELLARATOR_CHANNEL_URL="$FAKE_URL/channels" bash -c "cat '$INSTALL' | bash" 2>&1)"; CODE=$?
is "good: exit" "$CODE" 0
is "good: link" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.1.0/stellarator"
is "good: short alias" "$(link stella)" "$H/.local/share/stellarator/versions/1.1.0/stellarator"
is "good: runs" "$("$H/.local/bin/stella" --version)" "stellarator 1.1.0 --version"
is "good: mode" "$(stat -c %a "$H/.local/share/stellarator/versions/1.1.0/stellarator" 2>/dev/null || stat -f %Lp "$H/.local/share/stellarator/versions/1.1.0/stellarator")" 755
is "good: channel" "$(cat "$H/.local/share/stellarator/channel")" latest
if [ "$(uname -s)" = Linux ] && ls /lib/ld-musl-* >/dev/null 2>&1; then
  has "good: musl picks the musl file" "for linux-$( [ "$(uname -m)" = x86_64 ] && echo x64 || echo arm64 )-musl" "$OUT"
fi
has "good: says what it installed" "Installed stellarator 1.1.0" "$OUT"
has "good: verify line 1" "gh attestation verify" "$OUT"
has "good: verify names the repo" "--repo ablpol/stellarator" "$OUT"
has "good: verify sums" "--ignore-missing -c SHA256SUMS" "$OUT"
has "good: profile" "# >>> stellarator >>>" "$(cat "$H/$PROFILE")"
has "good: profile path" 'export PATH="$HOME/.local/bin:$PATH"' "$(cat "$H/$PROFILE")"
is "good: no temp files left in bin" "$(ls -A "$H/.local/bin" | tr '\n' ' ')" "stella stellarator "

# 2. A newer version: the links flip, the previous version stays; the profile is not touched twice.
latest 1.2.0
run --
is "update: exit" "$CODE" 0
is "update: link flips" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.2.0/stellarator"
is "update: both kept" "$(versions)" "1.1.0 1.2.0 "
is "update: one block" "$(grep -c '# >>> stellarator >>>' "$H/$PROFILE")" 1
has "update: profile already set" "already" "$OUT"

# 3. A third version: the oldest goes, the previous stays.
run -- 1.0.0
is "pin: exit" "$CODE" 0
is "pin: link" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.0.0/stellarator"
is "pin: keeps new and previous" "$(versions)" "1.0.0 1.2.0 "
is "pin: channel" "$(cat "$H/.local/share/stellarator/channel")" pinned
run -- v1.1.0
is "pin with v: link" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.1.0/stellarator"
run -- 2.0.0-rc.1
is "prerelease pin" "$(link stellarator)" "$H/.local/share/stellarator/versions/2.0.0-rc.1/stellarator"
run -- 1.1.0
run -- 1.1.0
is "same version twice" "$CODE" 0
is "same version twice keeps it" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.1.0/stellarator"
is "same version twice: one block" "$(grep -c '# >>> stellarator >>>' "$H/$PROFILE")" 1

# 4. A corrupted download fails closed: nothing new on disk, the links unchanged.
before="$(link stellarator)"
run -- 3.0.0
is "corrupt: exit" "$CODE" 1
has "corrupt: says so" "checksum mismatch" "$OUT"
is "corrupt: no version dir" "$([ -e "$V/3.0.0" ] && echo yes || echo no)" no
is "corrupt: link unchanged" "$(link stellarator)" "$before"
lacks "corrupt: no success line" "Installed" "$OUT"

# 5. A binary that cannot run on this machine is not linked.
run -- 4.0.0
is "does not run: exit" "$CODE" 1
has "does not run: says so" "does not run on this machine" "$OUT"
is "does not run: link unchanged" "$(link stellarator)" "$before"
is "does not run: removed" "$([ -e "$V/4.0.0" ] && echo yes || echo no)" no

# 5b. The same version again, now a binary that cannot run: the working one stays.
fresh
run -- 1.0.0
cp -r "$FAKE_ROOT/releases/download/v1.0.0" "$TMP/v1.0.0.bak"
publish 1.0.0 silent
run -- 1.0.0
is "same version, does not run: exit" "$CODE" 1
is "same version, does not run: still runs" "$("$H/.local/bin/stellarator" --version)" "stellarator 1.0.0 --version"
rm -rf "$FAKE_ROOT/releases/download/v1.0.0"; mv "$TMP/v1.0.0.bak" "$FAKE_ROOT/releases/download/v1.0.0"

# 5c. HOME given with a trailing slash still keeps the previous version.
fresh
run -- 1.0.0
run HOME="$H/" -- 1.2.0
is "trailing slash: previous kept" "$(versions)" "1.0.0 1.2.0 "

# 6. A file SHA256SUMS does not list.
fresh
d="$FAKE_ROOT/releases/download/v1.2.0"; cp "$d/SHA256SUMS" "$TMP/sums"; : > "$d/SHA256SUMS"
run -- 1.2.0
cp "$TMP/sums" "$d/SHA256SUMS"
is "unlisted: exit" "$CODE" 1
has "unlisted: says so" "not listed in SHA256SUMS" "$OUT"
is "unlisted: nothing installed" "$([ -e "$H/.local" ] && echo yes || echo no)" no

# 7. No checksum tool: refuses, naming the tools, before downloading anything.
fresh
run PATH="$(without sha256sum shasum)" --
is "no sha tool: exit" "$CODE" 1
has "no sha tool: names them" "sha256sum or shasum" "$OUT"
is "no sha tool: nothing installed" "$([ -e "$H/.local" ] && echo yes || echo no)" no

# 8. The stable channel, and before there is one.
fresh
run -- stable
is "no stable yet: exit" "$CODE" 1
has "no stable yet: says so" "no stable version yet" "$OUT"
stable 1.0.0
run -- stable
is "stable: link" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.0.0/stellarator"
is "stable: channel" "$(cat "$H/.local/share/stellarator/channel")" stable

# 9. A version from the network or the command line that is not a version is refused.
fresh
publish 5.0.0; latest 5.0.0
printf '../../../x\n' > "$FAKE_ROOT/releases/download/v5.0.0/VERSION"
run --
is "bad network version: exit" "$CODE" 1
has "bad network version: says so" "not a version" "$OUT"
printf '1.2.0;touch %s/pwned\n' "$TMP" > "$FAKE_ROOT/releases/download/v5.0.0/VERSION"
run --
is "metachar version: exit" "$CODE" 1
is "metachar version: nothing ran" "$([ -e "$TMP/pwned" ] && echo yes || echo no)" no
latest 1.1.0
run -- '1.2'
is "bad pin: exit" "$CODE" 1
has "bad pin: says so" "not a version" "$OUT"
run -- 9.9.9
is "missing release: exit" "$CODE" 1
has "missing release: names it" "v9.9.9" "$OUT"
run -- --frobnicate
is "unknown option: exit" "$CODE" 1
has "unknown option: named" "--frobnicate" "$OUT"
run -- 1.0.0 1.1.0
is "two versions: exit" "$CODE" 1
is "refusals install nothing" "$([ -e "$H/.local" ] && echo yes || echo no)" no
rm -f "$FAKE_ROOT/latest"
run --
is "no release yet: exit" "$CODE" 1
has "no release yet: says so" "no release" "$OUT"
latest 1.1.0

# 10. Under sudo: refused before anything else.
fresh
if [ "$(id -u)" = 0 ]; then run SUDO_USER=alice --
else
  mkdir -p "$TMP/idshim"; printf '#!/bin/sh\n[ "$1" = -u ] && echo 0 || exec /usr/bin/id "$@"\n' > "$TMP/idshim/id"; chmod +x "$TMP/idshim/id"
  run SUDO_USER=alice PATH="$TMP/idshim:$BASEPATH" --
fi
is "sudo: exit" "$CODE" 1
has "sudo: says so" "do not run this installer with sudo" "$OUT"
is "sudo: nothing installed" "$([ -e "$H/.local" ] && echo yes || echo no)" no
if [ "$(id -u)" = 0 ]; then run SUDO_USER=root --; is "root's own sudo is root" "$CODE" 0; fi
if [ "${IN_CONTAINER:-}" = 1 ] && id alice >/dev/null 2>&1 && command -v sudo >/dev/null; then
  cp "$INSTALL" /tmp/install.sh; chmod 644 /tmp/install.sh
  OUT="$(su alice -s /bin/sh -c "sudo env STELLARATOR_DOWNLOAD_URL=$FAKE_URL/releases bash /tmp/install.sh" 2>&1)"; CODE=$?
  is "real sudo: exit" "$CODE" 1
  has "real sudo: says so" "do not run this installer with sudo" "$OUT"
  is "real sudo: nothing in root's home" "$([ -e /root/.local/share/stellarator ] && echo yes || echo no)" no
fi

# 11. Platforms it does not support.
uname_shim() { # <os> <arch>
  local dir="$TMP/uname-$1-$2"; mkdir -p "$dir"
  printf '#!/bin/sh\ncase "$1" in -s) echo %s ;; -m) echo %s ;; *) echo %s ;; esac\n' "$1" "$2" "$1" > "$dir/uname"
  chmod +x "$dir/uname"; printf '%s' "$dir"
}
fresh
run PATH="$(uname_shim FreeBSD amd64):$BASEPATH" --
is "freebsd: exit" "$CODE" 1
has "freebsd: says so" "unsupported platform: FreeBSD" "$OUT"
run PATH="$(uname_shim Linux riscv64):$BASEPATH" --
is "riscv64: exit" "$CODE" 1
has "riscv64: says so" "riscv64" "$OUT"
run PATH="$(uname_shim MINGW64_NT-10.0 x86_64):$BASEPATH" --
is "windows: exit" "$CODE" 1
has "windows: points to WSL" "WSL" "$OUT"
is "unsupported: nothing installed" "$([ -e "$H/.local" ] && echo yes || echo no)" no
run PATH="$(uname_shim Darwin arm64):$BASEPATH" --
is "macOS arm64 picks its file" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.1.0/stellarator"
is "macOS: login bash reads .profile when nothing else" "$([ -f "$H/.profile" ] && [ ! -e "$H/.bash_profile" ] && echo yes || echo no)" yes
fresh
touch "$H/.bash_profile"
run PATH="$(uname_shim Darwin arm64):$BASEPATH" --
has "macOS: an existing .bash_profile" "# >>> stellarator >>>" "$(cat "$H/.bash_profile")"

# 12. --no-modify-path, a PATH that already has ~/.local/bin, zsh and fish.
fresh
OUT="$(env -i HOME="$H" PATH="$BASEPATH" SHELL=/bin/bash STELLARATOR_DOWNLOAD_URL="$FAKE_URL/releases" \
  STELLARATOR_CHANNEL_URL="$FAKE_URL/channels" bash -c "cat '$INSTALL' | bash -s -- --no-modify-path 1.0.0" 2>&1)"; CODE=$?
is "no-modify-path: exit" "$CODE" 0
is "no-modify-path: pinned" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.0.0/stellarator"
is "no-modify-path: no profile" "$(ls -A "$H" | tr '\n' ' ')" ".local "
has "no-modify-path: says how" 'export PATH="$HOME/.local/bin:$PATH"' "$OUT"
fresh
run PATH="$H/.local/bin:$BASEPATH" --
is "on PATH: no profile" "$(ls -A "$H" | tr '\n' ' ')" ".local "
fresh
run SHELL=/bin/zsh --
has "zsh: zshrc" "# >>> stellarator >>>" "$(cat "$H/.zshrc" 2>/dev/null)"
fresh
run SHELL=/usr/bin/fish --
has "fish: config" "fish_add_path" "$(cat "$H/.config/fish/config.fish" 2>/dev/null)"
fresh
run SHELL=/bin/sh --
has "sh: profile" "# >>> stellarator >>>" "$(cat "$H/.profile" 2>/dev/null)"
fresh
printf 'alias ll="ls -l"\n# >>> stellarator >>>\nexport PATH="$HOME/.local/bin:$PATH"\n# <<< stellarator <<<\n' > "$H/$PROFILE"
run --
is "block already there: once" "$(grep -c '# >>> stellarator >>>' "$H/$PROFILE")" 1
has "block already there: rest kept" 'alias ll="ls -l"' "$(cat "$H/$PROFILE")"

# 13. A file of someone else's where the link goes.
fresh
mkdir -p "$H/.local/bin"; echo 'old' > "$H/.local/bin/stellarator"
run --
is "foreign file: exit" "$CODE" 1
has "foreign file: names it" "$H/.local/bin/stellarator" "$OUT"
is "foreign file: untouched" "$(cat "$H/.local/bin/stellarator")" old

# 14. A credential in the environment is never printed or written.
fresh
run GITHUB_TOKEN=ghp_doNotLeak0123456789 NPM_TOKEN=npm_doNotLeak --
is "token: exit" "$CODE" 0
lacks "token: not printed" "doNotLeak" "$OUT"
is "token: not stored" "$(grep -rl doNotLeak "$H" 2>/dev/null | wc -l | tr -d ' ')" 0

# 15. No curl.
fresh
run PATH="$(without curl)" --
is "no curl: exit" "$CODE" 1
has "no curl: says so" "needs curl" "$OUT"

# 16. A truncated script runs nothing: cut at many points and piped to bash.
size="$(wc -c < "$INSTALL")"
tail_len="$(tail -n 1 "$INSTALL" | wc -c)"
cuts="$(seq "$((size - tail_len))" "$((size - 2))" | tr '\n' ' ') $(seq 1 211 "$size" | tr '\n' ' ')"
ran=0
for cut in $cuts; do
  fresh
  head -c "$cut" "$INSTALL" > "$TMP/cut.sh"
  env -i HOME="$H" PATH="$BASEPATH" SHELL=/bin/bash STELLARATOR_DOWNLOAD_URL="$FAKE_URL/releases" \
    bash -c "cat '$TMP/cut.sh' | bash -s -- --no-modify-path 1.0.0" >/dev/null 2>&1
  if [ -e "$H/.local" ] || [ -e "$H/$PROFILE" ]; then ran=$((ran + 1)); echo "ran at byte $cut"; fi
done
is "truncated: nothing installed at any cut" "$ran" 0
fresh
cp "$INSTALL" "$TMP/whole.sh"
env -i HOME="$H" PATH="$BASEPATH" SHELL=/bin/bash STELLARATOR_DOWNLOAD_URL="$FAKE_URL/releases" \
  bash -c "cat '$TMP/whole.sh' | bash -s -- --no-modify-path 1.0.0" >/dev/null 2>&1
is "whole script with the same arguments installs" "$(link stellarator)" "$H/.local/share/stellarator/versions/1.0.0/stellarator"

echo "install: $pass passed, $fail failed"
[ "$fail" = 0 ]

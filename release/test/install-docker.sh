#!/usr/bin/env bash
# Runs release/test/install.test.sh in clean containers, offline against a fake release served
# from this machine: Debian (glibc, bash 5), Alpine (musl, busybox) and bash 3.2 (the bash macOS
# ships), each with a user alice who may sudo, so the sudo refusal is tested with real sudo. In
# Debian it also lints the scripts: install.sh at every level, the rest for warnings and
# errors. Needs docker and node.
#   bash release/test/install-docker.sh
# CA_BUNDLE names a CA file the containers trust while they install curl, sudo and shellcheck,
# for a network behind an intercepting proxy.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
RELEASE="$(cd "$HERE/.." && pwd)"
ROOT="$(mktemp -d)"
node "$HERE/fake-release.mjs" "$ROOT" > "$ROOT.port" &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; rm -rf "$ROOT" "$ROOT.port"' EXIT
for _ in $(seq 50); do [ -s "$ROOT.port" ] && break; node -e 'setTimeout(()=>{},100)'; done
URL="http://127.0.0.1:$(cat "$ROOT.port")"

ca=()
if [ -n "${CA_BUNDLE:-}" ]; then ca=(-v "$CA_BUNDLE:/etc/ssl/certs/ca-certificates.crt:ro"); fi
setup_apk='apk add -q bash curl sudo shellcheck coreutils >/dev/null && adduser -D alice'
setup_apt='apt-get update -qq >/dev/null && apt-get install -y -qq curl sudo shellcheck >/dev/null && useradd -m alice'
sudoers='echo "alice ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/alice'

status=0
for image in debian:stable-slim alpine:3 bash:3.2; do
  # Debian installs from its http mirrors; its own ca-certificates package must own the CA file.
  case "$image" in debian*) setup="$setup_apt" mount=() ;; *) setup="$setup_apk" mount=("${ca[@]}") ;; esac
  echo "== $image"
  # bash:3.2 keeps bash 3.2 at /usr/local/bin/bash, ahead of the apk bash on PATH.
  docker run --rm --network host ${mount[@]+"${mount[@]}"} -v "$RELEASE:/release:ro" -v "$ROOT:$ROOT" \
    -e FAKE_URL="$URL" -e FAKE_ROOT="$ROOT" -e IN_CONTAINER=1 "$image" sh -c \
    "$setup && $sudoers && bash --version | head -1 && cp -r /release /r && bash /r/test/install.test.sh \
     && if [ -f /etc/debian_version ]; then shellcheck /r/install.sh && shellcheck -S warning /r/*.sh /r/test/*.sh \
     && echo 'shellcheck: clean'; fi" \
    || status=1
done
exit "$status"

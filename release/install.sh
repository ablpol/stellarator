#!/usr/bin/env bash
# Installs Stellarator, the terminal harness from Polytrope, for the person running it.
#
#   curl -fsSL https://polytrope.ai/install.sh | bash                       the latest version
#   curl -fsSL https://polytrope.ai/install.sh | bash -s 1.2.3              a pinned version
#   curl -fsSL https://polytrope.ai/install.sh | bash -s stable             the stable channel
#   curl -fsSL https://polytrope.ai/install.sh | bash -s -- --no-modify-path
#
# What it does: refuses to run under sudo; finds your platform; downloads the binary and the
# release's SHA256SUMS from GitHub Releases; checks the SHA-256 and stops on any mismatch, or when
# it has no tool to check with; puts the binary in ~/.local/share/stellarator/versions/<version>/
# and links ~/.local/bin/stellarator and ~/.local/bin/stella to it, so an update is a link flip and
# the previous version stays; adds ~/.local/bin to PATH in one marked block of your shell profile,
# once, unless it is already on PATH or you pass --no-modify-path. It needs no credential and
# keeps none. The whole script is one function called on the last line, so a download cut short
# runs nothing.

# The public repository the releases come from.
REPO="ablpol/stellarator"

if [ -z "${BASH_VERSION:-}" ]; then
  echo "stellarator install: run this with bash: curl -fsSL https://polytrope.ai/install.sh | bash" >&2
  exit 1
fi

main() {
  set -euo pipefail
  local download_url="${STELLARATOR_DOWNLOAD_URL:-https://github.com/$REPO/releases}"
  local channel_url="${STELLARATOR_CHANNEL_URL:-https://raw.githubusercontent.com/$REPO/main/release/channels}"
  local data="$HOME/.local/share/stellarator" bin="$HOME/.local/bin"
  local version_pattern='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'

  fail() { printf 'stellarator install: %s\n' "$*" >&2; exit 1; }

  if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
    fail "do not run this installer with sudo. It installs for your own user, under $HOME/.local; run it again without sudo."
  fi

  local want='' modify_path=1 arg
  for arg in "$@"; do
    case "$arg" in
      --no-modify-path) modify_path=0 ;;
      -h | --help)
        printf 'usage: install.sh [--no-modify-path] [latest|stable|<version>]\n'
        return 0
        ;;
      -*) fail "unknown option: $arg" ;;
      *)
        [ -z "$want" ] || fail "give one version or channel, not '$want' and '$arg'"
        want="$arg"
        ;;
    esac
  done
  want="${want:-latest}"

  # Tools: curl, and a SHA-256 tool. Never install without checking.
  command -v curl >/dev/null 2>&1 || fail "needs curl to download; install it and run this again."
  local sha
  if command -v sha256sum >/dev/null 2>&1; then sha='sha256sum'
  elif command -v shasum >/dev/null 2>&1; then sha='shasum -a 256'
  else fail "needs sha256sum or shasum to check the download, and found neither. It will not install a file it cannot check. Install coreutils (sha256sum) and run this again."
  fi

  # get <url> <file>: fails on any HTTP error. HTTPS only, redirects included, and no ~/.curlrc (-q);
  # plain HTTP only when a test points the URLs at a local server.
  local proto='=https'
  case "$download_url $channel_url" in *http://*) proto='=https,http' ;; esac
  get() { curl -q -fsSL --proto "$proto" --proto-redir "$proto" --retry 2 -o "$2" "$1"; }
  sha256() { $sha "$1" | cut -d' ' -f1; }

  # The platform: <os>-<arch>, with -musl for a Linux on musl.
  local os arch platform
  os="$(uname -s)" arch="$(uname -m)"
  case "$os" in
    Linux) platform=linux ;;
    Darwin) platform=darwin ;;
    MINGW* | MSYS* | CYGWIN*) fail "native Windows is not supported yet. Install inside WSL: https://learn.microsoft.com/windows/wsl/install" ;;
    *) fail "unsupported platform: $os $arch. Stellarator runs on macOS and Linux, x64 and arm64." ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "unsupported platform: $os $arch. Stellarator runs on macOS and Linux, x64 and arm64." ;;
  esac
  # A shell under Rosetta on an Apple silicon Mac reports x86_64; the native binary is faster.
  if [ "$platform" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ]; then
    arch=arm64
  fi
  platform="$platform-$arch"
  if [ "$os" = Linux ]; then
    # ldd names its libc; a glibc system with the musl package also installed stays glibc. Alpine
    # without musl-utils has no ldd, only the musl loader.
    local libc
    libc="$(ldd --version 2>&1 || true)"
    if printf '%s' "$libc" | grep -qi musl; then platform="$platform-musl"
    elif printf '%s' "$libc" | grep -qiE 'glibc|gnu libc'; then :
    elif compgen -G '/lib/ld-musl-*' >/dev/null; then platform="$platform-musl"
    fi
  fi

  local tmp
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064 # expand now: tmp is local
  trap "rm -rf '$tmp'" EXIT

  # The version: pinned, or what the channel names.
  local version channel
  case "$want" in
    latest)
      channel=latest
      get "$download_url/latest/download/VERSION" "$tmp/VERSION" \
        || fail "found no release at $download_url (no release yet, or no network)."
      version="$(head -n 1 "$tmp/VERSION")"
      ;;
    stable)
      channel=stable
      get "$channel_url/stable" "$tmp/VERSION" \
        || fail "there is no stable version yet, or it could not be read. Install the latest: curl -fsSL https://polytrope.ai/install.sh | bash"
      version="$(head -n 1 "$tmp/VERSION")"
      ;;
    *)
      channel=pinned
      version="${want#v}"
      ;;
  esac
  version="${version%$'\r'}"
  [[ "$version" =~ $version_pattern ]] || fail "not a version: '$version' (expected latest, stable or a version such as 1.2.3)."

  # Download and check.
  local file="stellarator-$platform" from="$download_url/download/v$version"
  echo "Downloading stellarator $version for $platform"
  get "$from/$file" "$tmp/$file" || fail "could not download $from/$file (is v$version a release?)."
  get "$from/SHA256SUMS" "$tmp/SHA256SUMS" || fail "could not download $from/SHA256SUMS."
  local expected actual
  expected="$(awk -v f="$file" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] || fail "$file is not listed in SHA256SUMS of v$version; nothing was installed."
  actual="$(sha256 "$tmp/$file")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $file: expected $expected, got $actual. The download is corrupt or was changed; nothing was installed."
  echo "Checked SHA-256 $actual"

  # Refuse to replace a file of someone else's where the links go.
  local name
  for name in stellarator stella; do
    if [ -e "$bin/$name" ] && [ ! -L "$bin/$name" ]; then
      fail "$bin/$name exists and is not a link this installer made. Move it away and run this again."
    fi
  done

  # Install the version, then make sure it runs here before pointing the links at it.
  # The binary is staged beside its final name (the same file system, so the move is a rename) and
  # run there; only a binary that runs replaces anything.
  local dir="$data/versions/$version" previous='' existed=0 staged
  # The version folder each link points at now, by name: the one to keep.
  previous="$(readlink "$bin/stellarator" 2>/dev/null || true)"
  previous="${previous%/stellarator}" previous="${previous##*/}"
  [ -d "$dir" ] && existed=1
  mkdir -p "$dir" "$bin"
  staged="$dir/.stellarator.$$"
  cp "$tmp/$file" "$staged"
  chmod 755 "$staged"
  if ! "$staged" --version >/dev/null 2>&1; then
    rm -f "$staged"
    [ "$existed" = 1 ] || rm -rf "$dir"
    fail "the downloaded binary does not run on this machine ($platform). Nothing was changed."
  fi
  mv -f "$staged" "$dir/stellarator"
  for name in stellarator stella; do
    ln -sfn "$dir/stellarator" "$bin/.$name.$$"
    mv -f "$bin/.$name.$$" "$bin/$name"
  done
  printf '%s\n' "$channel" > "$data/channel.$$"
  mv -f "$data/channel.$$" "$data/channel"

  # Keep this version and the one before it; remove the others this installer put there.
  # Reinstalling the current version keeps whatever is there.
  if [ -n "$previous" ] && [ "$previous" != "$version" ]; then
    local old
    for old in "$data"/versions/*; do
      [ -d "$old" ] || continue
      [[ "${old##*/}" =~ $version_pattern ]] || continue
      [ "${old##*/}" = "$version" ] || [ "${old##*/}" = "$previous" ] || rm -rf "$old"
    done
  fi

  echo "Installed stellarator $version to $dir"
  echo "Linked $bin/stellarator and $bin/stella"

  # PATH: one marked block in one profile, once. The profile expands $HOME and $PATH, not this.
  # shellcheck disable=SC2016
  local line='export PATH="$HOME/.local/bin:$PATH"' profile=''
  case ":${PATH:-}:" in
    *":$bin:"*) ;;
    *)
      if [ "$modify_path" = 0 ]; then
        echo "$bin is not on your PATH. Add it with: $line"
      else
        case "${SHELL:-}" in
          */zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
          */fish)
            profile="$HOME/.config/fish/config.fish"
            # shellcheck disable=SC2016
            line='fish_add_path "$HOME/.local/bin"'
            ;;
          */bash)
            # macOS opens login shells, which read the first of these that exists; creating
            # .bash_profile would stop an existing .profile from loading.
            profile="$HOME/.bashrc"
            if [ "$os" = Darwin ]; then
              profile="$HOME/.profile"
              [ -e "$HOME/.bash_login" ] && profile="$HOME/.bash_login"
              [ -e "$HOME/.bash_profile" ] && profile="$HOME/.bash_profile"
            fi
            ;;
          *) profile="$HOME/.profile" ;;
        esac
        if [ -f "$profile" ] && grep -qF '# >>> stellarator >>>' "$profile"; then
          echo "$profile already adds $bin to PATH; open a new terminal to use it."
        else
          mkdir -p "$(dirname "$profile")"
          printf '\n# >>> stellarator >>>\n%s\n# <<< stellarator <<<\n' "$line" >> "$profile"
          echo "Added $bin to PATH in $profile. Open a new terminal, or run: $line"
        fi
      fi
      ;;
  esac

  cat <<EOF

Run stellarator (or stella) in a project to start.
Sign in with stellarator login, or set ANTHROPIC_API_KEY.

Check this download yourself, with GitHub's CLI and the release's checksums:
  gh attestation verify "$dir/stellarator" --repo $REPO
  curl -fsSLO https://github.com/$REPO/releases/download/v$version/SHA256SUMS
  cp "$dir/stellarator" $file && $sha --ignore-missing -c SHA256SUMS
EOF
}

# In braces: a download cut anywhere in this line leaves the group open, and bash runs nothing.
{ main "$@"; }

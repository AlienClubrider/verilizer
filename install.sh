#!/bin/sh
# Install or update Verilizer on a Mac or Linux (Apple Silicon, Intel, x64 or arm64):
#   curl -fsSL https://raw.githubusercontent.com/AlienClubrider/verilizer/main/install.sh | sh
# Downloads the ready-built package for this machine from the latest GitHub release, checks its SHA-256, unpacks it in
# ~/.local/share/verilizer and puts a `verilizer` command on the PATH. The package brings its own Node, so there is nothing
# to build and nothing else to install; Docker is the one thing Verilizer needs. Nothing is sent anywhere.
# Settings: VERILIZER_APP (install folder), VERILIZER_BIN (folder for the command), VERILIZER_VERSION (a release tag such
# as v0.2.0; default the latest), VERILIZER_DOWNLOAD_URL (where the release files are, instead of GitHub).
set -eu

REPO="AlienClubrider/verilizer"
APP="${VERILIZER_APP:-$HOME/.local/share/verilizer}"
VERSION="${VERILIZER_VERSION:-latest}"

say() { printf '%s\n' "$*"; }
die() { printf 'verilizer install: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) die "Verilizer runs on macOS and Linux; this is $(uname -s)." ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) die "there is no Verilizer package for $(uname -m) yet (arm64 and x64 only)." ;;
esac
# A Terminal running under Rosetta reports x86_64 on an Apple Silicon Mac; take the native package.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi
name="verilizer-$os-$arch.tar.gz"

if [ -n "${VERILIZER_DOWNLOAD_URL:-}" ]; then base="$VERILIZER_DOWNLOAD_URL"
elif [ "$VERSION" = latest ]; then base="https://github.com/$REPO/releases/latest/download"
else base="https://github.com/$REPO/releases/download/$VERSION"; fi

fetch() {
  if has curl; then curl -fsSL --retry 3 -o "$2" "$1"
  elif has wget; then wget -q -O "$2" "$1"
  else die "curl or wget is needed to download Verilizer."; fi
}
sha256() {
  if has sha256sum; then sha256sum "$1" | cut -d' ' -f1
  elif has shasum; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "sha256sum or shasum is needed to check the download."; fi
}
has tar || die "tar is needed."

parent=$(dirname "$APP")
mkdir -p "$parent"
tmp="$APP.download.$$"
new="$APP.new.$$"
rm -rf "$tmp" "$new"
mkdir -p "$tmp" "$new"
trap 'rm -rf "$tmp" "$new"' EXIT INT TERM

say "Downloading Verilizer ($VERSION, $os-$arch)..."
fetch "$base/$name" "$tmp/$name" || die "could not download $base/$name."
fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || die "could not download $base/SHA256SUMS."
want=$(grep " \*\{0,1\}$name\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)
[ -n "$want" ] || die "SHA256SUMS has no line for $name."
got=$(sha256 "$tmp/$name")
[ "$want" = "$got" ] || die "the download does not match its checksum (expected $want, got $got); nothing was changed."
say "Checksum ok."

tar -xzf "$tmp/$name" -C "$new" --strip-components 1
[ -x "$new/node/bin/node" ] && [ -f "$new/bin/verilizer.mjs" ] && [ -f "$new/recorder/wizualizer/cli.py" ] \
  || die "the package does not look like Verilizer (no node/bin/node, bin/verilizer.mjs or recorder/)."
"$new/node/bin/node" -e "" 2>/dev/null || die "the Node inside the package does not run on this machine ($os-$arch)."

# Where the command goes: VERILIZER_BIN, else where the last install put it, else the first of these that is on the PATH
# and writable.
on_path() { case ":$PATH:" in *":$1:"*) return 0 ;; *) return 1 ;; esac; }
bin="${VERILIZER_BIN:-}"
if [ -z "$bin" ] && [ -s "$APP/.link" ]; then bin=$(dirname "$(cat "$APP/.link")"); fi
if [ -z "$bin" ]; then
  for d in "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin "$HOME/bin"; do
    if on_path "$d" && [ -d "$d" ] && [ -w "$d" ]; then bin="$d"; break; fi
  done
fi
[ -n "$bin" ] || bin="$HOME/.local/bin"

# Swap the new version in; a running server keeps the files it already loaded.
if [ -d "$APP" ]; then rm -rf "$APP.old"; mv "$APP" "$APP.old"; fi
mv "$new" "$APP"
rm -rf "$APP.old"

# The command: a small script that runs Verilizer on the Node it brought (it replaces the link an older install made).
mkdir -p "$bin"
rm -f "$bin/verilizer"
printf '#!/bin/sh\nexec "%s/node/bin/node" "%s/bin/verilizer.mjs" "$@"\n' "$APP" "$APP" > "$bin/verilizer"
chmod 755 "$bin/verilizer"
printf '%s\n' "$bin/verilizer" > "$APP/.link"

version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$APP/package.json" | head -n 1)
say ""
say "Verilizer $version is installed: $bin/verilizer"
if ! on_path "$bin"; then
  shell_rc="$HOME/.profile"
  case "${SHELL:-}" in */zsh) shell_rc="$HOME/.zshrc" ;; */bash) shell_rc="$HOME/.bashrc" ;; esac
  say "$bin is not on your PATH. Add it, then open a new terminal:"
  say "  echo 'export PATH=\"$bin:\$PATH\"' >> $shell_rc"
fi
if ! has docker && [ ! -x /usr/local/bin/docker ] && [ ! -x "$HOME/.docker/bin/docker" ] && [ ! -x "$HOME/.orbstack/bin/docker" ]; then
  say ""
  if [ "$os" = darwin ]; then say "Docker is the one thing Verilizer needs and it is not installed yet: get Docker Desktop, OrbStack or Colima, and open it once."
  else say "Docker is the one thing Verilizer needs and it is not installed yet: https://docs.docker.com/engine/install/"; fi
fi
say ""
say "Next:"
say "  verilizer doctor          # checks Docker and the rest"
say "  verilizer mcp install     # adds it to Claude Code / Codex (or: claude mcp add verilizer -- verilizer mcp)"
say "  verilizer start           # the screen at http://127.0.0.1:8895 (the MCP starts it by itself too)"

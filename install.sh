#!/bin/sh
# Install or update Verilizer (Mac or Linux; needs Node 22+, npm, git and Docker):
#   curl -fsSL https://raw.githubusercontent.com/AlienClubrider/verilizer/main/install.sh | sh
# Fetches the source from GitHub, builds it in ~/.local/share/verilizer and puts a `verilizer` command on the PATH.
# Nothing is sent anywhere: npm runs with audit, fund and update notices off.
# Settings: VERILIZER_APP (install folder), VERILIZER_BIN (folder for the command), VERILIZER_REF (branch or tag),
# VERILIZER_SOURCE (a local .tar.gz or folder to install instead of downloading).
set -eu

REPO="AlienClubrider/verilizer"
REF="${VERILIZER_REF:-main}"
APP="${VERILIZER_APP:-$HOME/.local/share/verilizer}"

say() { printf '%s\n' "$*"; }
die() { printf 'verilizer install: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

has node || die "Node 22 or newer is needed (https://nodejs.org, or: brew install node)."
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] || die "Node 22 or newer is needed; this is Node $(node -v)."
has npm || die "npm is needed (it comes with Node)."
has git || die "git is needed (on a Mac: xcode-select --install)."
has tar || die "tar is needed."
has docker || say "Note: Docker is not installed yet. Verilizer needs it to run environments (verilizer doctor says how)."

export npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false npm_config_loglevel=error
export DO_NOT_TRACK=1 NEXT_TELEMETRY_DISABLED=1

parent=$(dirname "$APP")
mkdir -p "$parent"
new="$APP.new.$$"
rm -rf "$new"
mkdir -p "$new"
trap 'rm -rf "$new"' EXIT INT TERM

src="${VERILIZER_SOURCE:-}"
if [ -n "$src" ] && [ -d "$src" ]; then
  say "Copying Verilizer from $src..."
  (cd "$src" && tar -cf - --exclude ./node_modules --exclude '*/node_modules' --exclude ./.git .) | (cd "$new" && tar -xf -)
elif [ -n "$src" ]; then
  say "Unpacking Verilizer from $src..."
  tar -xzf "$src" -C "$new" --strip-components 1
else
  url="https://codeload.github.com/$REPO/tar.gz/$REF"
  say "Downloading Verilizer ($REPO@$REF)..."
  if has curl; then curl -fsSL "$url" | tar -xzf - -C "$new" --strip-components 1
  elif has wget; then wget -qO- "$url" | tar -xzf - -C "$new" --strip-components 1
  else die "curl or wget is needed to download Verilizer."; fi
fi
[ -f "$new/bin/verilizer.mjs" ] && [ -f "$new/recorder/wizualizer/cli.py" ] || die "The download does not look like Verilizer (no bin/verilizer.mjs or recorder/)."

say "Building (about a minute the first time)..."
log="$new/install.log"
if ! (cd "$new" && npm run setup >"$log" 2>&1); then
  tail -n 30 "$log" >&2
  die "the build failed; the lines above say why."
fi
chmod +x "$new/bin/verilizer.mjs"

# Swap the new build in; a running server keeps the files it already loaded.
if [ -d "$APP" ]; then rm -rf "$APP.old"; mv "$APP" "$APP.old"; fi
mv "$new" "$APP"
rm -rf "$APP.old"
trap - EXIT INT TERM

# Where the command goes: VERILIZER_BIN, else the first of these that is on the PATH and writable.
on_path() { case ":$PATH:" in *":$1:"*) return 0 ;; *) return 1 ;; esac; }
bin="${VERILIZER_BIN:-}"
if [ -z "$bin" ]; then
  npm_bin="$(npm prefix -g 2>/dev/null)/bin"
  for d in "$HOME/.local/bin" "$npm_bin" /opt/homebrew/bin /usr/local/bin "$HOME/bin"; do
    if on_path "$d" && [ -d "$d" ] && [ -w "$d" ]; then bin="$d"; break; fi
  done
fi
path_hint=""
if [ -z "$bin" ]; then
  bin="$HOME/.local/bin"
  path_hint=yes
fi
mkdir -p "$bin"
ln -sf "$APP/bin/verilizer.mjs" "$bin/verilizer"
printf '%s\n' "$bin/verilizer" > "$APP/.link"

say ""
say "Verilizer $(node -p "require('$APP/package.json').version") is installed: $bin/verilizer"
if [ -n "$path_hint" ]; then
  shell_rc="$HOME/.profile"
  case "${SHELL:-}" in */zsh) shell_rc="$HOME/.zshrc" ;; */bash) shell_rc="$HOME/.bashrc" ;; esac
  say "$bin is not on your PATH. Add it, then open a new terminal:"
  say "  echo 'export PATH=\"$bin:\$PATH\"' >> $shell_rc"
fi
say ""
say "Next:"
say "  verilizer doctor          # checks Docker and the rest"
say "  verilizer mcp install     # adds it to Claude Code / Codex (or: claude mcp add verilizer -- verilizer mcp)"
say "  verilizer start           # the screen at http://127.0.0.1:8895 (the MCP starts it by itself too)"

#!/bin/sh
# Build the ready-to-run release packages: the built JS with its production dependencies, the recorder, and the official
# Node binary for each machine, one verilizer-<os>-<arch>.tar.gz per machine plus SHA256SUMS.
#   scripts/package.sh <version> [out-dir] [targets...]
# Needs Node 22+, npm and curl (CI has them; users never run this). No module has native code, so one build serves all.
# Settings: NODE_VERSION (the Node the packages carry).
set -eu

version="${1:?give the version, like 0.2.0}"
version="${version#v}"
out="${2:-dist-release}"
targets="darwin-arm64 darwin-x64 linux-x64 linux-arm64"
if [ $# -gt 2 ]; then shift 2; targets="$*"; fi
node_version="${NODE_VERSION:-v22.24.0}"
root=$(cd "$(dirname "$0")/.." && pwd)
die() { printf 'package: %s\n' "$*" >&2; exit 1; }
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

export npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false npm_config_loglevel=error DO_NOT_TRACK=1
mkdir -p "$out"
out=$(cd "$out" && pwd)
work="$out/work"
rm -rf "$work"
mkdir -p "$work/node"

echo "Building Verilizer $version..."
(cd "$root" && npm run setup >/dev/null)

app="$work/app/verilizer"
mkdir -p "$app/server/dist" "$app/server/src/adapters" "$app/mcp/dist" "$app/web"
cp "$root/install.sh" "$root/README.md" "$root/LICENSE" "$app/"
cp -R "$root/bin" "$root/recorder" "$app/"
cp -R "$root/web/dist" "$app/web/dist"
for p in server mcp; do
  cp "$root/$p/package.json" "$root/$p/package-lock.json" "$app/$p/"
  cp -R "$root/$p/dist/src" "$app/$p/dist/src"
  (cd "$app/$p" && npm ci --omit=dev --ignore-scripts >/dev/null)
  rm -f "$app/$p/package-lock.json"
done
cp -R "$root/server/src/adapters/edge" "$app/server/src/adapters/edge"
sed "s/\"version\": \"[^\"]*\"/\"version\": \"$version\"/" "$root/package.json" > "$app/package.json"
find "$app" -name '*.map' -delete
find "$app" -name '__pycache__' -type d -prune -exec rm -rf {} +

echo "Fetching Node $node_version..."
curl -fsSL -o "$work/node/SHASUMS256.txt" "https://nodejs.org/dist/$node_version/SHASUMS256.txt"
for t in $targets; do
  case "$t" in darwin-arm64|darwin-x64|linux-x64|linux-arm64) ;; *) die "unknown target $t" ;; esac
  nt="node-$node_version-$t"
  curl -fsSL -o "$work/node/$nt.tar.gz" "https://nodejs.org/dist/$node_version/$nt.tar.gz"
  want=$(grep " $nt.tar.gz\$" "$work/node/SHASUMS256.txt" | cut -d' ' -f1)
  got=$(sha "$work/node/$nt.tar.gz" | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$got" ] || die "$nt.tar.gz does not match nodejs.org's SHASUMS256.txt"
  stage="$work/$t"
  rm -rf "$stage"
  mkdir -p "$stage"
  cp -R "$app" "$stage/verilizer"
  mkdir -p "$stage/verilizer/node/bin"
  tar -xzf "$work/node/$nt.tar.gz" -C "$work/node" "$nt/bin/node" "$nt/LICENSE"
  mv "$work/node/$nt/bin/node" "$stage/verilizer/node/bin/node"
  mv "$work/node/$nt/LICENSE" "$stage/verilizer/node/LICENSE"
  rm -rf "$work/node/$nt"
  printf '%s\n' "$t" > "$stage/verilizer/node/PLATFORM"
  tar -czf "$out/verilizer-$t.tar.gz" -C "$stage" verilizer
  rm -rf "$stage"
  echo "  verilizer-$t.tar.gz"
done
rm -rf "$work"
(cd "$out" && sha verilizer-*.tar.gz > SHA256SUMS)
echo "Packages and SHA256SUMS are in $out"

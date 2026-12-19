#!/bin/sh
# Make a folder of links to this machine's system commands (/usr/bin, /bin, /usr/sbin, /sbin) minus Node, npm, mise,
# Java, Maven, Gradle, Python and git, to use as the whole PATH of a "clean machine". Homebrew and /usr/local are left
# out entirely. Usage: clean-path.sh <dir> [with-git] [no-docker]
set -eu
dir="$1"
shift
block='node|nodejs|npm|npx|corepack|mise|java|javac|javadoc|javap|jar|jshell|jlink|keytool|mvn|mvnDebug|gradle|python.*|pip.*|pydoc.*|2to3.*|idle.*'
git=no
for a in "$@"; do
  case "$a" in with-git) git=yes ;; no-docker) block="$block|docker.*" ;; *) echo "unknown option $a" >&2; exit 2 ;; esac
done
[ "$git" = yes ] || block="$block|git|git-.*"
rm -rf "$dir"
mkdir -p "$dir"
for d in /usr/sbin /usr/bin /sbin /bin; do
  [ -d "$d" ] || continue
  for f in "$d"/*; do
    n=$(basename "$f")
    if printf '%s\n' "$n" | grep -Eqx "$block"; then continue; fi
    [ -e "$dir/$n" ] || [ -L "$dir/$n" ] || ln -s "$f" "$dir/$n"
  done
done
echo "$dir: $(ls "$dir" | wc -l | tr -d ' ') commands; hidden: node npm mise java mvn gradle python$([ "$git" = yes ] || echo ' git')"

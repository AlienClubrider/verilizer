#!/bin/sh
# Refresh the built-in recorder (recorder/wizualizer) from a Wizualizer checkout's committed source.
#   scripts/sync-recorder.sh [path to the wizualizer repo, default ../wizualizer next to this repo]
# Copies only tracked files of src/wizualizer plus its LICENSE, and notes the commit in recorder/VERSION.
set -eu
here=$(git rev-parse --show-toplevel)
from="${1:-$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/../wizualizer}"
[ -f "$from/src/wizualizer/cli.py" ] || { echo "sync-recorder: no Wizualizer checkout at $from" >&2; exit 1; }
rm -rf "$here/recorder/wizualizer"
mkdir -p "$here/recorder"
git -C "$from" archive HEAD src/wizualizer LICENSE | tar -x -C "$here/recorder"
mv "$here/recorder/src/wizualizer" "$here/recorder/wizualizer"
rmdir "$here/recorder/src"
# The public repo names the author by GitHub account (the publish block list keeps personal names out); same holder.
sed 's/^Copyright (c) \([0-9]*\) .*/Copyright (c) \1 AlienClubrider (https:\/\/github.com\/AlienClubrider)/' "$here/recorder/LICENSE" > "$here/recorder/LICENSE.new"
mv "$here/recorder/LICENSE.new" "$here/recorder/LICENSE"
printf '%s\n' "$(git -C "$from" rev-parse --short HEAD)" > "$here/recorder/VERSION"
echo "recorder/ now has Wizualizer $(cat "$here/recorder/VERSION")."

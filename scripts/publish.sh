#!/bin/sh
# Publish main to the public repo as one new commit on top of its main (never a force push).
#   scripts/publish.sh ["commit message"] [--dry-run]
# Exports `git archive main`, drops what is private (deploy/, docs/spec.md, docs/mockup/build.py), then refuses to go on
# if gitleaks finds a secret or any line matches a pattern in the block list (one grep -E pattern per line, kept
# outside this repo). Settings: VERILIZER_PUBLIC_DIR (a clone of the public repo, default ../verilizer-public next
# to this repo), VERILIZER_PUBLISH_BLOCKLIST (default ~/.config/verilizer/publish-blocklist).
set -eu

msg="Update Verilizer"
dry=""
for a in "$@"; do
  case "$a" in --dry-run) dry=yes ;; *) msg="$a" ;; esac
done

src=$(git rev-parse --show-toplevel)
dest="${VERILIZER_PUBLIC_DIR:-$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/../verilizer-public}"
block="${VERILIZER_PUBLISH_BLOCKLIST:-$HOME/.config/verilizer/publish-blocklist}"
die() { printf 'publish: %s\n' "$*" >&2; exit 1; }

[ -s "$block" ] || die "no block list at $block (one grep -E pattern per line)."
command -v gitleaks >/dev/null || die "gitleaks is needed."
[ -d "$dest/.git" ] || die "no clone of the public repo at $dest."
[ -z "$(git -C "$dest" status --porcelain)" ] || die "$dest has uncommitted changes."

tmp=$(mktemp -d "${TMPDIR:-/tmp}/verilizer-publish.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM
git -C "$src" archive main | tar -x -C "$tmp"
rm -rf "$tmp/deploy" "$tmp/docs/spec.md" "$tmp/docs/mockup/build.py"

echo "Scanning for secrets..."
gitleaks dir --no-banner --redact "$tmp" || die "gitleaks found something; nothing was published."
echo "Scanning for private details..."
if grep -rInE -f "$block" "$tmp"; then die "the lines above match the block list; nothing was published."; fi
echo "Both scans passed."

git -C "$dest" fetch -q origin main
git -C "$dest" checkout -q main
git -C "$dest" merge -q --ff-only origin/main
git -C "$dest" rm -rq --ignore-unmatch . >/dev/null
(cd "$tmp" && tar -cf - .) | (cd "$dest" && tar -xf -)
git -C "$dest" add -A
if git -C "$dest" diff --cached --quiet; then echo "The public repo already has this version."; exit 0; fi
git -C "$dest" diff --cached --stat | tail -n 1

if [ -n "$dry" ]; then
  git -C "$dest" reset -q --hard HEAD
  echo "Dry run: nothing committed or pushed."
  exit 0
fi
git -C "$dest" -c user.name=Verilizer -c user.email=verilizer@users.noreply.github.com commit -q -m "$msg"
git -C "$dest" push origin main
echo "Published $(git -C "$dest" rev-parse --short HEAD)."

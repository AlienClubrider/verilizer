#!/bin/sh
# Make a git repo from examples/shop at <dest>: branch main = the shop, branch feature/gift-note = main plus
# shop-gift-note.patch (orders get a gift_note column). Used by the end-to-end test; handy for trying Verilizer by hand.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dest=${1:?usage: make-shop-repo.sh <dest folder>}
if [ -e "$dest" ]; then echo "$dest already exists" >&2; exit 1; fi
mkdir -p "$dest"
cp -R "$here/shop/." "$dest/"
cd "$dest"
git init -q -b main
git -c user.name=verilizer -c user.email=verilizer@localhost add -A
git -c user.name=verilizer -c user.email=verilizer@localhost commit -q -m "Shop: orders and fulfillment"
git checkout -q -b feature/gift-note
git apply "$here/shop-gift-note.patch"
git -c user.name=verilizer -c user.email=verilizer@localhost commit -q -am "Let customers add a gift note to an order"
git checkout -q main
echo "$dest: branches main and feature/gift-note"

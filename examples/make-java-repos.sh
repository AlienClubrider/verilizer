#!/bin/sh
# Make two Java git repos under <dest> to try Verilizer's Java support (docs/java.md):
#   ledger/  Maven multi-module with the Maven wrapper, JDK 17 (pom.xml), plain main class, a library module.
#            Branch feature/express-fee = main plus java/ledger-express-fee.patch (express fee and a fee cap).
#   rates/   Gradle Kotlin DSL without a wrapper (Gradle 8.14.3 from .tool-versions), JDK 21 toolchain, Java 21 code.
#            Branch feature/weekend-spread = main plus java/rates-weekend-spread.patch (weekend spread, forward limit).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dest=${1:?usage: make-java-repos.sh <dest folder>}
if [ -e "$dest" ]; then echo "$dest already exists" >&2; exit 1; fi
mkdir -p "$dest"
make() { # name sample branch patch message
  mkdir "$dest/$1"
  cp -R "$here/java/$2/." "$dest/$1/"
  cd "$dest/$1"
  git init -q -b main
  git -c user.name=verilizer -c user.email=verilizer@localhost add -A
  git -c user.name=verilizer -c user.email=verilizer@localhost commit -q -m "$1"
  git checkout -q -b "$3"
  git apply "$here/java/$4"
  git -c user.name=verilizer -c user.email=verilizer@localhost commit -q -am "$5"
  git checkout -q main
  cd - >/dev/null
  echo "$dest/$1: branches main and $3"
}
make ledger ledger-maven feature/express-fee ledger-express-fee.patch "Charge double for express payments, and cap the fee"
make rates rates-gradle feature/weekend-spread rates-weekend-spread.patch "Widen the spread on weekends, and limit forwards to a year"

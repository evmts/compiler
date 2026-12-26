#!/usr/bin/env bash
set -euo pipefail

install_solc() (
  local version="$1" commit="$2" checksum="$3" dir binary reported expected
  dir="$HOME/.svm/$version"
  mkdir -p "$dir"
  binary=$(mktemp "$dir/.solc.XXXXXX")
  trap 'rm -f -- "$binary"' EXIT
  curl --fail --silent --show-error --location --retry 3 \
    "https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v$version+commit.$commit" \
    --output "$binary"
  printf '%s  %s\n' "$checksum" "$binary" | sha256sum --check -
  chmod +x "$binary"
  reported=$("$binary" --version)
  expected="Version: $version+commit.$commit"
  if [[ "${reported##*$'\n'}" != "$expected" && "${reported##*$'\n'}" != "$expected".* ]]; then
    echo "Unexpected solc version, expected $expected, got $reported" >&2
    exit 1
  fi
  mv -f -- "$binary" "$dir/solc-$version"
)
install_solc 0.8.29 ab55807c 18d418a40dc04d17656b1b5c8a7b35cfbab8942b51f38d005d5b59e8aa6637e0
install_solc 0.8.30 73712a01 f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7

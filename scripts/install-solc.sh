#!/usr/bin/env bash
set -euo pipefail

# Replace an installed compiler only after the download passes its checksum and
# reports the requested version, so a failed run leaves the old binary intact.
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
    echo "Expected solc $expected, got: $reported" >&2
    exit 1
  fi
  mv -f -- "$binary" "$dir/solc-$version"
)
install_solc 0.4.11 68ef5810 0a8d138ee245039e6f8312edc024ba3c4739cc3c013b47dc7fc9196a2e327fea
install_solc 0.4.26 4563c3fc 5d577b3f7918dd735ab157e2f37a21d06c90469f13868359874f15184f2fa4d0
install_solc 0.5.17 d19bba13 c35ce7a4d3ffa5747c178b1e24c8541b2e5d8a82c1db3719eb4433a1f19e16f3
install_solc 0.6.8 0bbfe453 9f76167c78635cd048ca30e75d9dade57ea6f0d03b83384d640d5da38e8c580d
install_solc 0.6.12 27d51765 f6cb519b01dabc61cab4c184a3db11aa591d18151e362fcae850e42cffdfb09a
install_solc 0.8.4 c7e474f2 f7115ccaf11899dcf3aaa888949f8614421f2d10af65a74870bcfd67010da7f8
install_solc 0.8.7 e28d00a7 003d75383e45212f9812d0b6add90329fd3b239e6c378d2882f61f9345896d99
install_solc 0.8.20 a1b79de6 0479d44fdf9c501c25337fdc540419f1593b884a87b47f023da4f1c700fda782
install_solc 0.8.29 ab55807c 18d418a40dc04d17656b1b5c8a7b35cfbab8942b51f38d005d5b59e8aa6637e0
install_solc 0.8.30 73712a01 f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7

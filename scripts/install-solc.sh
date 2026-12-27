install_solc() {
  local version="$1" commit="$2" checksum="$3" binary
  binary="$HOME/.svm/$version/solc-$version"
  mkdir -p "$(dirname "$binary")"
  curl --fail --silent --show-error --location --retry 3 \
    "https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v$version+commit.$commit" \
    --output "$binary"
  printf '%s  %s\n' "$checksum" "$binary" | sha256sum --check
  chmod +x "$binary"
}
install_solc 0.8.20 a1b79de6 0479d44fdf9c501c25337fdc540419f1593b884a87b47f023da4f1c700fda782
install_solc 0.8.29 ab55807c 18d418a40dc04d17656b1b5c8a7b35cfbab8942b51f38d005d5b59e8aa6637e0
install_solc 0.8.30 73712a01 f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7

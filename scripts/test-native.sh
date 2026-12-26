#!/usr/bin/env bash
set -euo pipefail

if ! command -v cargo >/dev/null; then
  echo 'Reduced checks only. Cargo is missing, skipping the Rust suite.'
  exit 0
fi

require_installer_platform() {
  if [[ "$(uname -sm)" != 'Linux x86_64' ]]; then
    echo "Missing $1. Automatic installation requires Linux x86_64." >&2
    exit 1
  fi
}

for version in 0.8.29 0.8.30; do
  solc="$HOME/.svm/$version/solc-$version"
  if [[ ! -x "$solc" ]] || ! "$solc" --version | grep -Fq "Version: $version+commit."; then
    require_installer_platform "solc $version in the SVM cache"
    bash scripts/install-solc.sh
    break
  fi
done

export PATH="${VYPER_INSTALL_DIR:-$HOME/.local/bin}:$PATH"
if ! vyper --version 2>/dev/null | grep -Eq '^0\.4\.3(\+|$)'; then
  require_installer_platform 'Vyper 0.4.3 on PATH'
  bash scripts/install-vyper.sh
fi

if [[ "${1:-}" == --lint ]]; then
  cargo fmt --all -- --check
  cargo clippy --locked --all-targets
fi
cargo test --locked

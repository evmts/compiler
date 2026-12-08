install_vyper() (
  set -eu
  local version="$1" commit="$2" checksum="$3" dir binary
  dir="${VYPER_INSTALL_DIR:-$HOME/.local/bin}"
  mkdir -p "$dir"
  binary=$(mktemp "$dir/.vyper.XXXXXX")
  trap 'rm -f -- "$binary"' EXIT
  curl --fail --silent --show-error --location --retry 3 \
    "https://github.com/vyperlang/vyper/releases/download/v$version/vyper.$version%2Bcommit.$commit.linux" \
    --output "$binary"
  printf '%s  %s\n' "$checksum" "$binary" | sha256sum -c -
  chmod +x "$binary"
  test "$("$binary" --version)" = "$version+commit.$commit"
  mv -f -- "$binary" "$dir/vyper"
  if [ -n "${GITHUB_PATH:-}" ]; then
    printf '%s\n' "$dir" >>"$GITHUB_PATH"
  fi
)
install_vyper 0.4.3 bff19ea2 c986ec370f18d20ee8f8607b25c504c2795d73211662a05c3a1114a6320db0db

#!/usr/bin/env bash
set -euo pipefail

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The verifier resolves its own path before reporting the mismatched file.
tmp=$(cd "$tmp" && pwd -P)
mkdir -p "$tmp/verify" "$tmp/libs/compiler"
cp -R verify/smt "$tmp/verify/"
cp -R libs/compiler/src "$tmp/libs/compiler/"
suite="$tmp/verify/smt/run_smt_suite.py"
source_file="$tmp/libs/compiler/src/ast/utils.rs"

python3 "$suite" --check
echo '// drift' >> "$source_file"
if python3 "$suite" --check > /dev/null 2>"$tmp/error"; then
  echo "Verifier accepted a change to $source_file" >&2
  exit 1
else
  status=$?
fi
error=$(<"$tmp/error")
if [[ $status != 1 || "$error" != "Review model drift: $source_file" ]]; then
  echo "Unexpected verification failure ($status): $error" >&2
  exit 1
fi

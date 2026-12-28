#!/usr/bin/env bash
# Negative control: the verifier must accept an exact copy of the sources and
# then name each modeled file that changes. Any other failure is not evidence.
set -euo pipefail

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The verifier resolves its own path before reporting the mismatched file.
tmp=$(cd "$tmp" && pwd -P)
cp -R verify libs "$tmp/"
suite="$tmp/verify/smt/run_smt_suite.py"

python3 "$suite" --check
for source in src/ast/utils.rs zig/Compiler.zig zig/Project.zig zig/Bytecode.zig zig/ast/tree.zig zig/ast/stitch.zig zig/ast/edges.zig; do
  file="$tmp/libs/compiler/$source"
  echo '// drift' >> "$file"
  if python3 "$suite" --check > /dev/null 2> "$tmp/error"; then
    echo "Verifier accepted a change to $source" >&2
    exit 1
  fi
  error=$(<"$tmp/error")
  if [[ "$error" != "Review model drift: $file" ]]; then
    echo "Unexpected verification failure for $source: $error" >&2
    exit 1
  fi
  cp "libs/compiler/$source" "$file"
done

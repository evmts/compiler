set -eu
python3 scripts/check-memory-audit.py
python3 verify/smt/run_smt_suite.py --check
python3 verify/smt/run_smt_suite.py
(
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  cp -R verify libs "$tmp/"
  for source in src/ast/utils.rs zig/Compiler.zig zig/Project.zig zig/Bytecode.zig zig/ast/tree.zig zig/ast/stitch.zig zig/ast/edges.zig; do
    echo '// drift' >> "$tmp/libs/compiler/$source"
    if python3 "$tmp/verify/smt/run_smt_suite.py" --check; then exit 1; fi
    cp "libs/compiler/$source" "$tmp/libs/compiler/$source"
  done
)
cd verify/lean
lake build

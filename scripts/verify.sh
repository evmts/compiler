set -eu
python3 scripts/check-memory-audit.py
python3 verify/smt/run_smt_suite.py --check
python3 verify/smt/run_smt_suite.py
(
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  cp -R verify libs "$tmp/"
  echo '// drift' >> "$tmp/libs/compiler/src/ast/utils.rs"
  if python3 "$tmp/verify/smt/run_smt_suite.py" --check; then exit 1; fi
)
cd verify/lean
lake build

set -eu
metric() {
  result=pass
  python3 "$2" --check || result=fail
  echo "$1 $2 $result" >> "${UPHILL_METRICS:?}"
}
metric audit-drift scripts/check-memory-audit.py
metric model-drift verify/smt/run_smt_suite.py

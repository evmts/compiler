set -eu
python3 scripts/check-memory-audit.py
python3 verify/smt/run_smt_suite.py --check
python3 verify/smt/run_smt_suite.py
bash scripts/check-model-drift.sh
cd verify/lean
lake build

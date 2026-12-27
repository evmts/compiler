import argparse
import hashlib
import json
from pathlib import Path
import subprocess

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true", help="only verify source and proof inventory")
args = parser.parse_args()
pins = json.loads((here / "model_pins.json").read_text())
sources = dict(ids="ast/utils", snapshot="ast/stitcher", hooks="ast/instrumenter", paths="internal/path")
sources = {name: f"src/{module}.rs" for name, module in sources.items()}
sources.update(cache="zig/Compiler.zig", hex="zig/Bytecode.zig", generation="zig/Compiler.zig", publication="zig/Project.zig")
# The Rust oracle and native Zig implementation share these models.
native = dict(ids="tree", snapshot="stitch", hooks="edges")
if pins.keys() != sources.keys() or {p.stem for p in (here / "proofs").glob("*.smt2")} != sources.keys():
    raise SystemExit("Incomplete proof inventory")
for name, source in sources.items():
    path = here.parents[1] / f"libs/compiler/{source}"
    proof = here / "proofs" / (name + ".smt2")
    checks = [(path, "source"), (proof, "proof")]
    if name in native:
        checks.append((here.parents[1] / f"libs/compiler/zig/ast/{native[name]}.zig", "zig"))
    for file, key in checks:
        if hashlib.sha256(file.read_bytes()).hexdigest() != pins[name][key]:
            raise SystemExit(f"Review model drift: {file}")
    if not args.check:
        for query, expected in [(proof.read_text().split("(assert")[:-1], "sat"), (None, "unsat")]:
            script = proof.read_text() if query is None else "(assert".join(query) + "(check-sat)"
            result = subprocess.run(["z3", "-in"], input=script, text=True, capture_output=True, timeout=15, check=True)
            if result.stderr or result.stdout.strip() != expected:
                raise SystemExit(f"{name}: expected {expected}, got {result}")
    print(name, "OK")

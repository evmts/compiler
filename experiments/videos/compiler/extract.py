"""Copies the short excerpts the engineering video shows out of a checkout.

usage: python3 extract.py <checkout>   (writes data/excerpts.json)
"""

import json
import sys
from pathlib import Path

WANTED = {
    "wrap": ("libs/compiler/src/ast/parser.rs", "pub fn wrap_fragment_source", 11),
    "max": ("libs/compiler/src/ast/orchestrator.rs", "    let max_target_id = utils::max_id(target);", 8),
    "renumber": ("libs/compiler/src/ast/utils.rs", "fn walk_renumber", 10),
    "stitch": ("libs/compiler/src/ast/stitcher.rs", "      for part in fragment_nodes {", 4),
    "ast_input": ("libs/compiler/src/compiler/core.rs", '  let input = json!({', 5),
}

if __name__ == "__main__":
    root, out = Path(sys.argv[1]), {}
    for name, (path, first, count) in WANTED.items():
        lines = (root / path).read_text().splitlines()
        hits = [i for i, line in enumerate(lines) if line.startswith(first)]
        if len(hits) != 1:
            raise SystemExit(f"{name}: expected one match for {first!r} in {path}, found {len(hits)}")
        out[name] = {"path": path, "start": hits[0] + 1, "lines": lines[hits[0] : hits[0] + count]}
    target = Path(__file__).parent / "data" / "excerpts.json"
    target.write_text(json.dumps(out, indent=2) + "\n")

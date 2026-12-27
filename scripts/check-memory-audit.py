"""Bind each reviewed Rust and Zig module to its complete contents."""
from hashlib import sha256
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1]
audit = (root / "MEMORY.md").read_text()
files = sorted((root / "libs/compiler/src").rglob("*.rs"))
files += sorted((root / "libs/compiler/zig").rglob("*.zig"))
rows = re.findall(r"^- `([^\x60]+)` ([a-f0-9]{64})$", audit, re.M)
expected = [(str(p.relative_to(root)), sha256(p.read_bytes()).hexdigest()) for p in files]
if not files or rows != expected:
    raise SystemExit(f"Review module changes: {set(expected) ^ set(rows)}")
print(len(rows), "reviewed modules, zero drift")

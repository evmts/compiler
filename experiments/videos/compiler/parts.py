"""Shared drawing pieces for the three videos."""

from __future__ import annotations

import json
import re
from pathlib import Path

from engine import BLUE, CARD, GREEN, INK, MARGIN, MUTED, PAPER, RULE, RUST, Canvas, ease, text_width

DATA = Path(__file__).parent / "data"
FACTS = json.loads((DATA / "facts.json").read_text())
TRACE = json.loads((DATA / "trace.json").read_text())
EXCERPTS = json.loads((DATA / "excerpts.json").read_text())

WORDS = set(
    "const new await if else for let mut fn pub match return contract function private external view "
    "returns import from true false null".split()
)
TOKEN = re.compile(r"//.*|'[^']*'|\"[^\"]*\"|\w+|\s+|.")


def heading(c: Canvas, s: str) -> None:
    c.text(MARGIN, 44, s, 42, "serif", INK)


def code_line(c: Canvas, x, y, s, size=24, a=1.0, on=CARD, box=None, chars=None):
    """One highlighted line; `chars` limits it for a typing effect. All one text box for the checks."""
    advance = text_width("0", size, "mono")
    limit = len(s) if chars is None else max(0, chars)
    if not s[:limit].strip():
        return
    before = len(c.texts)
    at = 0
    for token in TOKEN.findall(s):
        color, face = INK, "mono"
        if token.startswith("//"):
            color = MUTED
        elif token[0] in "'\"":
            color = GREEN
        elif token in WORDS:
            color, face = BLUE, "monob"
        if at < limit and not token.isspace():
            c.text(x + at * advance, y, token[: limit - at], size, face, color, "la", a, on, box)
        at += len(token)
    parts = c.texts[before:]
    del c.texts[before:]
    if parts:
        merged = parts[0]
        merged.text = s[:limit].strip()
        merged.bbox = (
            min(p.bbox[0] for p in parts), min(p.bbox[1] for p in parts),
            max(p.bbox[2] for p in parts), max(p.bbox[3] for p in parts),
        )
        c.texts.append(merged)


def code_card(c: Canvas, x, y, w, lines, size=24, a=1.0, label=None, mark=(), chars=None, lead=None, mark_a=1.0):
    """White card with code. `mark` lists line indexes to emphasise; returns the card height."""
    lead = lead or round(size * 1.5)
    top = 50 if label else 20
    h = top + lead * len(lines) + 14
    c.rect(x, y, w, h, CARD, RULE, 2, 10, a)
    box = (x + 8, y, w - 16, h)
    if label:
        c.text(x + 24, y + 14, label, 20, "sans", MUTED, "la", a, CARD, box)
    budget = chars
    for i, line in enumerate(lines):
        ly = y + top + i * lead
        on = CARD
        if i in mark and mark_a * a > 0.01:
            on = "#FBE6DD"
            c.rect(x + 12, ly - 5, w - 24, lead, on, None, 0, 0, mark_a * a, CARD)
            on = CARD if mark_a * a < 0.5 else on
        code_line(c, x + 24, ly, line, size, a, on, box, budget)
        if budget is not None:
            budget -= len(line)
    return h


def excerpt(name: str) -> tuple[list[str], str]:
    item = EXCERPTS[name]
    indent = min(len(s) - len(s.lstrip()) for s in item["lines"] if s.strip())
    first, last = item["start"], item["start"] + len(item["lines"]) - 1
    return [s[indent:] for s in item["lines"]], f"{item['path']}, lines {first} to {last}"


def tick(c: Canvas, x, y, a=1.0, ok=True, on=PAPER):
    color = GREEN if ok else RUST
    c.circle(x, y, 17, color, a=a, on=on)
    if ok:
        c.line([(x - 8, y), (x - 2, y + 7), (x + 8, y - 6)], "#FFFFFF", 4, a, color)
    else:
        c.line([(x - 6, y - 6), (x + 6, y + 6)], "#FFFFFF", 4, a, color)
        c.line([(x + 6, y - 6), (x - 6, y + 6)], "#FFFFFF", 4, a, color)


def tree_node(c: Canvas, x, y, w, name, number, color, a=1.0, h=44):
    """AST node as a card with its id in a coloured tab."""
    c.rect(x, y, w, h, CARD, color, 2, 6, a)
    c.rect(x, y, 48, h, color, None, 0, 6, a)
    c.text(x + 24, y + h / 2, str(number), 22, "monob", "#FFFFFF", "mm", a, color, (x, y, 48, h))
    c.text(x + 60, y + h / 2, name, 22, "sans", INK, "lm", a, CARD, (x + 50, y, w - 54, h))


def reveal(t: float, first: float, step: float, i: int, dur: float = 0.5) -> float:
    return ease(t, first + step * i, dur)

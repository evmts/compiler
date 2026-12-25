"""Engineering: how eight borrowed tree nodes join a contract without an id clash."""

from engine import BLUE, GREEN, INK, MARGIN, MUTED, PAPER, RULE, RUST, Scene, Video, ease, lerp
from parts import FACTS, TRACE, code_card, excerpt, heading, reveal, tree_node

SHA = FACTS["commit"][:7]
TARGET = TRACE["before"]
# The contract wrapper around the fragment stays behind; its members are what gets copied.
MEMBERS = TRACE["fragmentNodes"][3:]
ADDED = TRACE["after"][len(TARGET):]
CALLS = TRACE["calls"]
SHORT = {"FunctionDefinition": "Function", "ContractDefinition": "Contract", "VariableDeclaration": "Variable",
         "ElementaryTypeName": "Type name", "SourceUnit": "Source unit", "ParameterList": "Parameters"}


def opening(c, t):
    c.text(MARGIN, 150, "How a new function joins", 68, "serif", INK)
    c.text(MARGIN, 232, "a contract's syntax tree", 68, "serif", INK)
    c.rect(MARGIN, 336, 300 * ease(t, 0.7, 0.9), 5, RUST, None, 0, 0)
    c.text(MARGIN, 372, "One injectShadow call, traced through evmts/compiler", 30, "sans", MUTED, a=ease(t, 0.8))


def route(c, t):
    heading(c, "Five files do most of the work")
    stops = [
        ("ast/mod.rs", "Receives the call from JavaScript"),
        ("ast/parser.rs", "Turns the function text into a tree"),
        ("ast/stitcher.rs", "Copies its nodes into the contract"),
        ("ast/utils.rs", "Gives each copied node a new id"),
        ("compiler/core.rs", "Sends the finished tree to solc"),
    ]
    c.line([(MARGIN + 20, 160), (MARGIN + 20, lerp(160, 160 + 84 * 4, ease(t, 0.6, 5.2)))], RUST, 4)
    for i, (path, says) in enumerate(stops):
        a, y = reveal(t, 0.4, 1.2, i), 160 + 84 * i
        c.circle(MARGIN + 20, y, 13, RUST, PAPER, 3, a)
        c.text(MARGIN + 62, y, path, 28, "monob", INK, "lm", a)
        c.text(470, y, says, 30, "sans", INK, "lm", a)


def wrapping(c, t):
    heading(c, "solc only parses whole files, so wrap the function")
    lines, where = excerpt("wrap")
    code_card(c, MARGIN, 118, 1136, lines, 22, 1, where, mark=(5, 6, 7), mark_a=ease(t, 3.0), lead=30)
    c.text(MARGIN, 528, "The braces are doubled because this is a Rust format string.", 26, "sans", INK, a=ease(t, 5.0))


def scale(i):
    return 210 + (i - 1) * 82


def id_row(c, y, label, nodes, color, a=1.0):
    c.text(MARGIN, y, label, 26, "sans", INK, "lm", a)
    for number, _ in nodes:
        dot(c, scale(number), y, number, color, a)


def dot(c, x, y, number, color, a=1.0):
    c.circle(x, y, 24, color, a=a)
    c.text(x, y, str(number), 24, "monob", "#FFFFFF", "mm", a, color)


def clash(c, t):
    heading(c, "Both trees count from one, so ids collide")
    a = ease(t, 0.4)
    b = ease(t, 1.8)
    overlap = sorted({n for n, _ in TARGET} & {n for n, _ in MEMBERS})
    m = ease(t, 4.2)
    left, right = scale(overlap[0]) - 36, scale(overlap[-1]) + 36
    c.rect(left, 152, right - left, 216, "#FBE6DD", None, 0, 10, m)
    id_row(c, 200, "Contract", sorted(TARGET), BLUE, a)
    id_row(c, 320, "Function", sorted(MEMBERS), RUST, b)
    c.text((left + right) / 2, 396, f"{len(overlap)} ids used twice", 28, "bold", INK, "ma", m)
    c.text(MARGIN, 476, "References inside the tree use these ids, so two nodes must never share one.", 28, "sans", INK, a=ease(t, 6.0))


def renumbering(c, t):
    heading(c, "Start after the highest id and keep counting")
    lines, where = excerpt("renumber")
    code_card(c, MARGIN, 122, 1136, lines, 24, 1, where, mark=(4, 5), mark_a=ease(t, 2.4), lead=33)
    c.text(MARGIN, 548, "next_id starts at the contract's highest id, which is 4 here.", 26, "sans", INK, "lm", ease(t, 4.6))


def shifted(c, t):
    heading(c, "The eight copied nodes become 5 to 12")
    id_row(c, 164, "Contract", sorted(TARGET), BLUE)
    c.text(MARGIN, 252, "Function", 26, "sans", INK, "lm")
    c.text(MARGIN, 352, "Copies", 26, "sans", INK, "lm")
    # One node at a time, in the order the walk visits them.
    for i, ((old, _), (new, _)) in enumerate(zip(MEMBERS, ADDED)):
        k = ease(t, 0.8 + 0.42 * i, 0.4)
        dot(c, scale(old), 252, old, RUST, lerp(1, 0.3, k))
        if 0 < k < 1:
            c.circle(lerp(scale(old), scale(new), k), lerp(252, 352, k), 12, RUST)
        elif k >= 1:
            dot(c, scale(new), 352, new, RUST)
    a = ease(t, 4.8)
    c.line([(scale(1) - 24, 410), (scale(12) + 24, 410)], GREEN, 4, a)
    c.text((scale(1) + scale(12)) / 2, 424, "12 nodes, 12 different ids", 28, "bold", INK, "ma", a)
    c.text(MARGIN, 500, "The contract keeps its own ids. Only the copies change.", 28, "sans", INK, a=ease(t, 5.4))


def stitched(c, t):
    heading(c, "The function is now a member of Counter")
    x0 = MARGIN
    names = dict(TARGET)
    tree_node(c, x0, 140, 230, SHORT[names[4]], 4, BLUE)
    tree_node(c, x0 + 60, 206, 230, SHORT[names[3]], 3, BLUE)
    tree_node(c, x0 + 120, 272, 230, SHORT[names[2]], 2, BLUE)
    tree_node(c, x0 + 180, 338, 230, SHORT[names[1]], 1, BLUE)
    c.line([(x0 + 24, 184), (x0 + 24, 228), (x0 + 60, 228)], BLUE, 3)
    c.line([(x0 + 84, 250), (x0 + 84, 294), (x0 + 120, 294)], BLUE, 3)
    c.line([(x0 + 144, 316), (x0 + 144, 360), (x0 + 180, 360)], BLUE, 3)
    # Parent of each added node, by position in the walk that numbered them.
    layout = [(0, 0), (1, 1), (2, 2), (3, 3), (1, 4), (1, 5), (2, 6), (3, 7)]
    k = ease(t, 0.8, 1.4)
    px, py = lerp(760, 610, k), 132
    c.line([(x0 + 290, 228), (lerp(x0 + 290, px, ease(t, 1.8, 0.8)), 228)], RUST, 3)
    if k > 0.99:
        c.line([(px, 228), (px, py + 22)], RUST, 3)
    for i, ((number, kind), (depth, row)) in enumerate(zip(ADDED, layout)):
        a = reveal(t, 0.4, 0.22, i)
        x, y = px + 50 * depth, py + 54 * row
        if depth:
            parent = max(j for j in range(i) if layout[j][0] == depth - 1)
            c.line([(x - 26, py + 54 * parent + 44), (x - 26, y + 22), (x, y + 22)], RUST, 3, a)
        tree_node(c, x, y, 230, SHORT.get(kind, kind), number, RUST, a)
    c.text(x0, 440, "Blue: parsed from the contract", 26, "sans", MUTED, a=ease(t, 3.2))
    c.text(x0, 478, "Orange: copied and renumbered", 26, "sans", MUTED, a=ease(t, 3.2))


def recompile(c, t):
    heading(c, "solc accepts a tree in place of text")
    lines, where = excerpt("ast_input")
    code_card(c, MARGIN, 134, 1136, lines, 28, 1, where, mark=(1,), mark_a=ease(t, 2.2))
    c.text(MARGIN, 440, "solc rebuilds the program from the tree, then checks types and", 30, "sans", INK, a=ease(t, 3.8))
    c.text(MARGIN, 480, "produces bytecode as usual.", 30, "sans", INK, a=ease(t, 3.8))


def cost(c, t):
    heading(c, "The whole path runs solc three times")
    labels = ["Read the contract", "Parse the function", "Compile the joined tree"]
    top = max(call["requestBytes"] for call in CALLS)
    c.text(MARGIN, 126, "Size of the JSON sent to solc, in bytes", 26, "sans", MUTED)
    for i, (call, label) in enumerate(zip(CALLS, labels)):
        y = 176 + 110 * i
        a = reveal(t, 0.4, 1.5, i)
        kind = "tree" if call["language"] == "SolidityAST" else "text"
        c.text(MARGIN, y, label, 30, "bold", INK, a=a)
        c.text(MARGIN, y + 38, f"Sends {kind}" + (", stops after parsing" if call["stopAfter"] else ""), 26, "sans", MUTED, a=a)
        width = 640 * call["requestBytes"] / top * ease(t, 0.6 + 1.5 * i, 0.9)
        c.rect(440, y + 8, width, 44, RUST if kind == "tree" else BLUE, None, 0, 4)
        c.text(440 + width + 16, y + 30, f"{call['requestBytes']:,}", 30, "bold", INK, "lm", ease(t, 1.1 + 1.5 * i, 0.4))
    c.line([(440, 168), (440, 492)], INK, 2)


def closing(c, t):
    heading(c, "Why the ids stay unique")
    rows = [
        ("Rule", "New ids start above the highest one already in use."),
        ("Random tests", "512 generated trees check that numbering has no gaps."),
        ("Real request", "12 nodes came out with 12 different ids."),
    ]
    for i, (name, says) in enumerate(rows):
        a, y = reveal(t, 0.4, 1.5, i), 162 + 106 * i
        c.text(MARGIN, y, name, 32, "bold", INK, a=a)
        c.text(320, y, says, 32, "sans", INK, a=a)
        c.line([(MARGIN, y + 68), (1208, y + 68)], RULE, 2, a)


VIDEO = Video("engineering", "evmts/compiler: how a new function joins a contract's syntax tree", [
    Scene("opening", 6.5, opening, ["What happens inside when you add a function to a contract that is already parsed?"]),
    Scene("route", 9.5, route, [
        "The added function passes through five main Rust files.",
        "They parse the function, copy it in, renumber the copy, and compile the result."],
        f"Source: libs/compiler/src at {SHA}"),
    Scene("wrapping", 10, wrapping, [
        "A function on its own is not a valid Solidity file.",
        "So the parser places it inside a temporary contract, and keeps only what is inside."],
        f"Source: libs/compiler/src/ast/parser.rs at {SHA}"),
    Scene("clash", 10, clash, [
        "Each time solc runs, it numbers the tree's nodes from one.",
        "The contract and the function both use 2, 3 and 4, and the finished tree can't have duplicates."],
        "Measured with capture/capture.cjs, solc 0.8.30, 25 Dec 2026"),
    Scene("renumbering", 9.5, renumbering, [
        "The fix is a short recursive walk.",
        "Every syntax node gets the next number, then the walk visits its children."],
        ""),
    Scene("shifted", 9, shifted, [
        "The contract's highest id is 4, so the copied nodes take 5 to 12.",
        "Nothing overlaps any more."],
        "Measured with capture/capture.cjs, solc 0.8.30, 25 Dec 2026"),
    Scene("stitched", 9, stitched, [
        "The function now sits beside the private variable.",
        "That is why its code can read the value."],
        ""),
    Scene("recompile", 8.5, recompile, [
        "The finished tree goes back to solc as SolidityAST input.",
        "It never becomes source text again."],
        f"Source: libs/compiler/src/compiler/core.rs at {SHA}"),
    Scene("cost", 9.5, cost, [
        "Reading, adding and compiling each start solc once.",
        "The joined tree is about ten times the size of the first text request."],
        "Measured with capture/capture.cjs, solc 0.8.30, 25 Dec 2026"),
    Scene("closing", 8, closing, ["Counting up from the highest id is simple, and the project tests it on random trees."],
        f"Sources: libs/compiler/src/ast/utils.rs at {SHA}; cargo test and capture run, 25 Dec 2026"),
])

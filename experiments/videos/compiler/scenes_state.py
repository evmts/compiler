"""State: a compiler that works and has no package name yet."""

from datetime import date

from engine import BLUE, CARD, GREEN, INK, MARGIN, MUTED, PAPER, RULE, RUST, Scene, Video, ease, lerp
from parts import FACTS, heading, reveal

SHA = FACTS["commit"][:7]


def day(iso):
    d = date.fromisoformat(iso)
    return f"{d.day} {d:%b %Y}"


def opening(c, t):
    c.text(MARGIN, 190, "evmts/compiler", 76, "serif", INK)
    c.text(MARGIN, 296, "Working code, waiting for a package name", 38, "sans", INK, a=ease(t, 0.5))
    c.rect(MARGIN, 372, 300 * ease(t, 0.9, 0.9), 5, RUST, None, 0, 0)
    c.text(MARGIN, 404, "State of the project on 25 December 2026", 28, "sans", MUTED, a=ease(t, 1.1))


def bridge(c, t):
    heading(c, "A bridge from JavaScript to Foundry's compiler")
    boxes = [
        (72, "Your script", ["Node.js", "or Bun"], INK),
        (482, "evmts/compiler", ["Rust, loaded as", "a native add-on"], RUST),
        (892, "Compilers", ["solc for Solidity", "and Yul, or Vyper"], BLUE),
    ]
    for i, (x, name, lines, color) in enumerate(boxes):
        a = reveal(t, 0.4, 1.1, i)
        c.rect(x, 210, 316, 200, CARD, color, 3, 10, a)
        c.text(x + 28, 238, name, 34, "bold", INK, a=a, on=CARD, box=(x, 210, 316, 200))
        for j, line in enumerate(lines):
            c.text(x + 28, 298 + 38 * j, line, 28, "sans", MUTED, a=a, on=CARD, box=(x, 210, 316, 200))
        if i:
            c.arrow(x - 84, x - 10, 310, INK, reveal(t, 0.0, 1.1, i))
    c.text(MARGIN, 456, "Caching, project layout and syntax tree editing live in the middle box.", 28, "sans", INK, a=ease(t, 3.6))


def names(c, t):
    heading(c, "You cannot install it from npm yet")
    for i, item in enumerate(FACTS["names"]):
        a, y = reveal(t, 0.5, 1.7, i), 146 + 128 * i
        other = item["npm"] is not None
        c.rect(MARGIN, y, 1136, 108, CARD, RULE, 2, 10, a)
        box = (MARGIN, y, 1136, 108)
        c.text(MARGIN + 28, y + 18, item["name"], 30, "monob", INK, a=a, on=CARD, box=box)
        c.text(MARGIN + 28, y + 62, item["note"][0].upper() + item["note"][1:], 26, "sans", MUTED, a=a, on=CARD, box=box)
        label = f"{item['npm']}" if other else "Not found (404)"
        c.text(1180, y + 54, label, 28, "bold", BLUE if other else RUST, "rm", a, CARD, box)


def workflows(c, t):
    heading(c, "What a built checkout can do today")
    rows = [
        ("Compile text held in memory", "compileSources"),
        ("Compile a Foundry project", "Compiler.fromFoundryRoot"),
        ("Compile a Hardhat project", "Compiler.fromHardhatRoot"),
        ("Add code to a contract's syntax tree", "Ast.injectShadow"),
    ]
    for i, (what, call) in enumerate(rows):
        a, y = reveal(t, 0.4, 1.0, i), 150 + 96 * i
        c.text(MARGIN, y, what, 32, "sans", INK, a=a)
        c.text(1208, y + 4, call, 26, "mono", BLUE, "ra", a)
        c.line([(MARGIN, y + 62), (1208, y + 62)], RULE, 2, a)


def releases(c, t):
    heading(c, "Ten Solidity releases since the default version")
    points = [(v, date.fromisoformat(d)) for v, d in FACTS["solc_releases"]]
    first, last = date(2025, 5, 1), date(2026, 12, 31)
    x0, x1, y = 110, 1170, 380
    where = lambda d: lerp(x0, x1, (d - first).days / (last - first).days)
    c.line([(x0, y), (x1, y)], RULE, 3)
    for year, month, label in [(2025, 7, "Jul 2025"), (2026, 1, "Jan 2026"), (2026, 7, "Jul 2026")]:
        x = where(date(year, month, 1))
        c.line([(x, y + 22), (x, y + 34)], MUTED, 2)
        c.text(x, y + 42, label, 24, "sans", MUTED, "ma")
    sweep = lerp(x0 - 10, x1 + 10, ease(t, 1.2, 4.0))
    seen = {}
    for i, (version, when) in enumerate(points):
        x = where(when)
        stack = seen.get(when, 0)
        seen[when] = stack + 1
        if x > sweep:
            continue
        c.circle(x, y - 26 * stack, 11, RUST if i == 0 else BLUE, PAPER, 2)
    a = ease(t, 0.6)
    x = where(points[0][1])
    c.line([(x, y - 18), (x, 262)], RUST, 2, a)
    c.text(x - 8, 180, "0.8.30, 7 May 2025", 28, "bold", INK, a=a)
    c.text(x - 8, 218, "Default in this repository", 26, "sans", MUTED, a=a)
    a = ease(t, 5.0)
    x = where(points[-1][1])
    c.line([(x, y - 18), (x, 262)], BLUE, 2, a)
    c.text(x + 8, 180, "0.9.0, 8 Dec 2026", 28, "bold", INK, "ra", a)
    c.text(x + 8, 218, "Newest on npm", 26, "sans", MUTED, "ra", a)
    c.text(MARGIN, 486, "Each dot is one release of the solc package. Callers can ask for another version.", 26, "sans", INK, a=ease(t, 5.6))


def alternatives(c, t):
    heading(c, "What people can install instead")
    c.text(MARGIN, 128, "Package", 24, "sans", MUTED)
    c.text(1208, 128, "Newest release", 24, "sans", MUTED, "ra")
    for i, item in enumerate(FACTS["alternatives"]):
        a, y = reveal(t, 0.5, 1.4, i), 172 + 118 * i
        c.text(MARGIN, y, item["name"], 30, "monob", INK, a=a)
        c.text(MARGIN, y + 44, item["what"], 28, "sans", MUTED, a=a)
        c.text(1208, y, item["version"], 30, "bold", INK, "ra", a)
        c.text(1208, y + 44, day(item["date"]), 26, "sans", MUTED, "ra", a)
        c.line([(MARGIN, y + 96), (1208, y + 96)], RULE, 2, a)


def missing(c, t):
    heading(c, "Adoption could not be measured")
    for i, name in enumerate(FACTS["unavailable"]):
        a = reveal(t, 0.4, 0.8, i)
        x, y = MARGIN + 580 * (i % 2), 150 + 142 * (i // 2)
        c.rect(x, y, 556, 118, CARD, RULE, 2, 10, a)
        c.text(x + 28, y + 20, name, 30, "bold", INK, a=a, on=CARD, box=(x, y, 556, 118))
        c.text(x + 28, y + 64, "Unavailable", 28, "sans", RUST, a=a, on=CARD, box=(x, y, 556, 118))
    a = ease(t, 4.2)
    c.text(MARGIN, 458, f"Known activity: {FACTS['commits_on_main']} commits on main and {FACTS['pull_request_refs']} pull requests.", 30, "sans", INK, a=a)


def closing(c, t):
    heading(c, "The Rust tests pass. Release work is left.")
    a = ease(t, 0.4)
    c.text(MARGIN, 138, str(round(FACTS["rust_tests"]["passed"] * ease(t, 0.5, 1.4))), 150, "serif", GREEN)
    c.text(MARGIN, 318, "Rust tests passed", 32, "bold", INK, a=a)
    c.text(MARGIN, 360, "0 failed, run on 25 Dec 2026", 28, "sans", MUTED, a=a)
    c.text(560, 146, "Still open, from the README", 28, "sans", MUTED, a=ease(t, 1.8))
    todo = ["Choose the final npm name", "Set up trusted publishing", "Build for every platform", "Test an installed package"]
    for i, item in enumerate(todo):
        a, y = reveal(t, 2.2, 0.8, i), 212 + 70 * i
        c.rect(562, y - 15, 30, 30, PAPER, INK, 3, 5, a)
        c.text(616, y, item, 34, "sans", INK, "lm", a)


VIDEO = Video("state", "evmts/compiler: state of the project, 25 December 2026", [
    Scene("opening", 6.5, opening, ["This is where evmts/compiler stands on the 25th of December, 2026."],
          f"Source: repository main at {SHA}, committed 18 Dec 2026"),
    Scene("bridge", 9.5, bridge, [
        "It lets JavaScript programs use Foundry's compiler tools for Ethereum contracts.",
        "The middle layer is written in Rust and calls solc or Vyper."],
        f"Source: README.md at {SHA}"),
    Scene("names", 11.5, names, [
        "There is no published package. Two possible names return nothing on npm.",
        "The third name is taken by an older, different library, so installing it gives you the wrong code."],
        "Source: registry.npmjs.org, checked 25 Dec 2026"),
    Scene("workflows", 9.5, workflows, [
        "Anyone who builds the repository can already compile loose files and whole projects.",
        "It can also add code to a parsed contract."],
        f"Source: libs/compiler/README.md at {SHA}"),
    Scene("releases", 11.5, releases, [
        "The default Solidity version is 0.8.30, from May 2025.",
        "Ten more releases have followed, including 0.9.0 this month. You can choose a version yourself."],
        f"Sources: internal/solc.rs at {SHA}; registry.npmjs.org/solc, checked 25 Dec 2026"),
    Scene("alternatives", 10.5, alternatives, [
        "Published alternatives are active. All three of these shipped a release in December.",
        "They overlap with this project only in part. We did not compare their speed."],
        "Source: registry.npmjs.org, checked 25 Dec 2026"),
    Scene("missing", 10.5, missing, [
        "We could not get downloads, stars, issues or named users, so this video gives no adoption figure.",
        "The repository itself shows 98 commits and 16 pull requests."],
        "Source: anonymous git refs and history, 25 Dec 2026. npm download and GitHub APIs were not reachable."),
    Scene("closing", 10.5, closing, [
        "We built it from source, and all 104 Rust tests passed.",
        "What remains is release work: a name, publishing, builds for each platform and an install test."],
        f"Sources: cargo test at {SHA}, using solc's npm build; libs/compiler/README.md, Release Status"),
])

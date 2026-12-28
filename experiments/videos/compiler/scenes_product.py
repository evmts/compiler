"""Product: read a private variable without editing the contract."""

from engine import BLUE, CARD, GREEN, INK, MARGIN, MUTED, RULE, RUST, Scene, Video, ease
from parts import FACTS, TRACE, code_card, heading, reveal, tick

SHA = FACTS["commit"][:7]
SMOKE = f"Source: libs/compiler/test/node-smoke.cjs at {SHA}"
CONTRACT = ["contract Counter {", "  uint256 private value;", "}"]


def opening(c, t):
    c.text(MARGIN, 150, "Read a private variable", 68, "serif", INK)
    c.text(MARGIN, 232, "without editing the contract", 68, "serif", INK)
    c.rect(MARGIN, 336, 300 * ease(t, 0.7, 0.9), 5, RUST, None, 0, 0)
    c.text(MARGIN, 372, "A tutorial for evmts/compiler", 30, "sans", MUTED, a=ease(t, 0.8))


def problem(c, t):
    heading(c, "The contract hides its value")
    code_card(c, MARGIN, 150, 540, CONTRACT, 28, ease(t, 0.2), "Counter.sol", mark=(1,), mark_a=ease(t, 2.0))
    a = ease(t, 3.2)
    c.arrow(632, 700, 254, INK, ease(t, 2.9))
    c.rect(720, 150, 488, 190, CARD, RULE, 2, 10, a)
    box = (720, 150, 488, 190)
    c.text(744, 164, "Public functions after compiling", 20, "sans", MUTED, a=a, on=CARD, box=box)
    c.text(744, 206, "[ ]", 44, "monob", RUST, a=a, on=CARD, box=box)
    c.text(744, 282, "The list is empty", 28, "sans", INK, a=a, on=CARD, box=box)
    c.text(MARGIN, 400, "Goal: a copy with one extra function, readValue(), and the original left alone.", 30, "sans", INK, a=ease(t, 5.0))


def setup(c, t):
    heading(c, "Build it once")
    lines = ["pnpm install --frozen-lockfile", "pnpm nx run compiler:build", "pnpm nx run compiler:post-build"]
    code_card(c, MARGIN, 134, 1136, lines, 28, 1, "In a checkout, with Rust, Node.js 22 and pnpm", chars=int(max(0, t - 0.4) * 34))
    a = ease(t, 4.4)
    code_card(c, MARGIN, 346, 1136, ["await Compiler.installSolcVersion('0.8.30')"], 28, a, "Once per machine, from JavaScript")
    c.text(MARGIN, 470, "There is no npm package yet, so the import path points at the build folder.", 28, "sans", INK, a=ease(t, 5.4))


def inject(c, t):
    heading(c, "Step 1: add a function to the parsed contract")
    lines = [
        "const { Ast, Compiler } = require('..')",
        "",
        "const ast = new Ast()",
        "  .fromSource('contract Counter { uint256 private value; }')",
        "  .injectShadow('function readValue() external view returns (uint256) { return value; }')",
    ]
    code_card(c, MARGIN, 130, 1136, lines, 20, 1, None, chars=int(max(0, t - 0.4) * 42), mark=(4,), mark_a=ease(t, 6.2), lead=38)
    for i, (name, says) in enumerate([("fromSource", "parses the contract into a tree"), ("injectShadow", "adds your function to that tree")]):
        a, y = reveal(t, 6.4, 1.4, i), 384 + 56 * i
        c.text(MARGIN, y, name, 28, "monob", BLUE if i == 0 else RUST, a=a)
        c.text(330, y, says, 30, "sans", INK, a=a)
    c.text(MARGIN, 510, "Here '..' is libs/compiler, because the script sits in its test folder.", 26, "sans", MUTED, a=ease(t, 8.6))


def compile_step(c, t):
    heading(c, "Step 2: compile the edited tree")
    lines = [
        "const compiler = new Compiler({ cacheEnabled: false })",
        "const output = compiler.compileSources({",
        "  'Counter.sol': ast.sourceUnit()",
        "})",
    ]
    code_card(c, MARGIN, 140, 1136, lines, 28, 1, None, chars=int(max(0, t - 0.4) * 40), mark=(2,), mark_a=ease(t, 4.2))
    c.text(MARGIN, 394, "sourceUnit() returns the whole tree. It goes in where source text would.", 30, "sans", INK, a=ease(t, 4.4))
    c.text(MARGIN, 444, "The Solidity compiler checks the result like any other contract.", 30, "sans", INK, a=ease(t, 5.6))


def result(c, t):
    heading(c, "The compiled copy has the new function")
    stitched, original = TRACE["stitched"], TRACE["original"]
    entry = stitched["abi"][0]
    rows = [
        ("Public functions", "none", f"{entry['name']}()"),
        ("Returns", "nothing", entry["outputs"][0]["type"]),
        ("Function selector", "none", "0x" + stitched["methodIdentifiers"]["readValue()"]),
        ("Deployed bytecode", f"{original['deployedBytes']} bytes", f"{stitched['deployedBytes']} bytes"),
    ]
    c.text(520, 134, "Original", 28, "bold", INK)
    c.text(860, 134, "With readValue", 28, "bold", INK, a=ease(t, 0.8))
    c.rect(840, 124, 368, 392, None, RUST, 3, 10, ease(t, 0.8))
    for i, (label, was, now) in enumerate(rows):
        y = 200 + 78 * i
        c.line([(MARGIN, y - 18), (826, y - 18)], RULE, 2)
        c.text(MARGIN, y, label, 30, "sans", MUTED)
        c.text(520, y, was, 30, "sans", INK)
        c.text(860, y, now, 28, "monob", INK, a=reveal(t, 1.4, 1.3, i), box=(840, 124, 368, 392))


def verify(c, t):
    heading(c, "Three checks tell you it worked")
    rows = [
        ("output.hasCompilerErrors()", "is false"),
        ("contract.deployedBytecode.hex", "starts with 0x and holds hex digits"),
        ("contract.abi", "lists a function named readValue"),
    ]
    for i, (call, says) in enumerate(rows):
        a, y = reveal(t, 0.5, 1.7, i), 146 + 92 * i
        tick(c, MARGIN + 20, y + 22, a)
        c.text(MARGIN + 62, y, call, 28, "monob", INK, a=a)
        c.text(MARGIN + 62, y + 40, says, 28, "sans", MUTED, a=a)
    a = ease(t, 6.2)
    c.rect(MARGIN, 438, 1136, 106, CARD, RULE, 2, 10, a)
    box = (MARGIN, 438, 1136, 106)
    c.text(MARGIN + 24, 454, "node --test test/node-smoke.cjs", 26, "mono", INK, a=a, on=CARD, box=box)
    c.text(MARGIN + 24, 496, "pass 2, fail 0", 26, "monob", GREEN, a=ease(t, 7.2), on=CARD, box=box)


def failure(c, t):
    heading(c, "When the added code is wrong")
    code_card(c, MARGIN, 134, 1136, ["function readValue() external view returns (uint256) { return missing; }"], 24, ease(t, 0.2),
              "There is no variable called missing")
    a = ease(t, 2.4)
    tick(c, MARGIN + 20, 306, a, ok=False)
    c.text(MARGIN + 62, 288, "output.hasCompilerErrors()", 28, "monob", INK, a=a)
    c.text(620, 287, "is true", 30, "sans", INK, a=a)
    b = ease(t, 3.8)
    c.text(MARGIN + 62, 344, "First entry in output.diagnostics:", 28, "sans", MUTED, a=b)
    c.text(MARGIN + 62, 386, TRACE["broken"]["diagnostics"][0]["message"], 30, "bold", RUST, a=b)
    c.text(MARGIN, 466, "The message does not name the variable. For a precise error, paste the", 28, "sans", INK, a=ease(t, 5.8))
    c.text(MARGIN, 502, "function into a copy of the contract and compile that as plain text.", 28, "sans", INK, a=ease(t, 5.8))


def closing(c, t):
    heading(c, "The whole path")
    steps = [("fromSource", "parse"), ("injectShadow", "add code"), ("sourceUnit", "get the tree"), ("compileSources", "compile")]
    for i, (call, says) in enumerate(steps):
        a, x = reveal(t, 0.4, 0.7, i), MARGIN + 292 * i
        c.rect(x, 190, 256, 130, CARD, RUST if i == 1 else BLUE, 3, 10, a)
        c.text(x + 128, 232, call, 24, "monob", INK, "mm", a, CARD, (x, 190, 256, 130))
        c.text(x + 128, 278, says, 28, "sans", MUTED, "mm", a, CARD, (x, 190, 256, 130))
        if i:
            c.arrow(x - 33, x - 4, 255, INK, reveal(t, 0.2, 0.7, i))
    c.text(MARGIN, 392, "The original source never changed. Only the compiled copy did.", 34, "sans", INK, a=ease(t, 3.2))


VIDEO = Video("product", "evmts/compiler: read a private variable without editing the contract", [
    Scene("opening", 6, opening, ["Here is how to look inside a contract without changing its source file."]),
    Scene("problem", 10, problem, [
        "This contract stores a private value, so nothing outside can read it.",
        "Compiled as written, its list of public functions is empty."], SMOKE),
    Scene("setup", 10, setup, [
        "First, build the library from a checkout. That takes three commands.",
        "Then install the Solidity compiler version you want to use."],
        f"Source: README.md and libs/compiler/README.md at {SHA}"),
    Scene("inject", 12, inject, [
        "Load the contract with fromSource, then hand injectShadow the function you wish it had.",
        "The new function can use the private value, because it now lives inside the contract."], SMOKE),
    Scene("compile", 9, compile_step, ["Next, pass the edited tree to compileSources.", "You don't need to turn it back into text."], SMOKE),
    Scene("result", 10.5, result, [
        "The output now lists readValue, which returns a number.",
        "The bytecode grew from 62 to 175 bytes to hold it."],
        "Measured with capture/capture.cjs, solc 0.8.30, 25 Dec 2026"),
    Scene("verify", 11, verify, [
        "Check for errors, for bytecode, and for the function name in the output.",
        "The project's own test makes these same checks, and it passed here."], SMOKE + ", run 25 Dec 2026"),
    Scene("failure", 10.5, failure, [
        "If the added code is wrong, hasCompilerErrors returns true.",
        "The message for an edited tree can be vague, so compile it as plain text to see the cause."],
        "Measured with capture/capture.cjs, solc 0.8.30, 25 Dec 2026"),
    Scene("closing", 7, closing, ["Parse, add, compile. The original source stays exactly as it was."], SMOKE),
])

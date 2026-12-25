# Delta compilation for Solidity (experiment)

Given an edit, returns the artifacts a clean `solc` build would produce, while generating code only
for the contracts the edit can reach. Uses an unmodified solc 0.8.30 binary. Standalone: nothing in
`libs/compiler` imports it.

```js
import { DeltaCompiler } from './src/engine.mjs'

const engine = new DeltaCompiler({ solc: '/path/to/solc-0.8.30', settings: { optimizer: { enabled: true } } })
await engine.update({ 'A.sol': sourceA, 'lib/B.sol': sourceB }) // in memory, relative imports work
const { ok, diagnostics, stats } = await engine.update({ 'lib/B.sol': editedB })
engine.artifact('A.sol', 'A').deployedBytecode.object
```

## How it works

| Edit | solc runs | Code generated for |
| --- | --- | --- |
| Whitespace or ordinary comment | none, unless a warning in that file has to move | nothing |
| Inside function bodies | reached contracts and changed files | contracts that can reach the function |
| Anything else (signatures, imports, NatSpec) | every file that imports the change | contracts that can reach it |

Reach is computed from tokens, by matching names against every visible declaration. It
over-approximates what solc resolves. A file the tokenizer cannot describe is handled as a whole.
Reused contracts get their source maps, metadata and embedded metadata hashes rebased. If a source
map would point at code that no longer exists, reading it throws.

## Run

```sh
npm install                      # @noble/hashes, or set NOBLE_HASHES_SHA3 to its sha3.js
export SOLC=/path/to/solc-0.8.30
npm test                         # includes negative controls
npm run demo
node test/differential.mjs --solc $SOLC --tree <dir> --seed 1 --steps 100 [--focus regex] [--ir]
node bench/edits.mjs --solc $SOLC --tree <dir | fixture:25> --binding <repo>/libs/compiler/build/index.js [--ir]
```

The benchmark needs a built binding, solc 0.8.30 in the `svm` cache and `vyper` on `PATH`: the binding
refuses to open any project without it.

## Limits

- State lives in memory. A new process starts with a cold build.
- Not supported: Yul, Vyper, AST output, `bzzr1` metadata, literal sources, context remappings.
- `immutableReferences` keep the AST ids of the run that generated the code.
- Offsets into solc's generated Yul refer to the text of the run that generated the code.
- Warning 2394 is reported once, but its location can differ from a clean build.

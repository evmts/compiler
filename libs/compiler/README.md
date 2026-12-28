# @tevm/compiler-rs

Zig bindings for Solidity, Yul and Vyper on Node.js and Bun. The package uses local solc and Vyper binaries, exposes typed artifacts and AST instrumentation, and reads Foundry and Hardhat project layouts. Rust is only needed for the historical comparison suite.

## Quick Start

1. **Install toolchains**
   - Node.js 22 or later and pnpm 12.30.1
   - Bun 1.4.5 for the JavaScript integration suite
   - Zig 0.17.1 and solc 0.8.30 on PATH for native tests
   - Install `solc` 0.8.29 and 0.8.30 with `svm install 0.8.29` and `svm install 0.8.30`. Once the bindings are built, `Compiler.installSolcVersion(version)` also installs them.
   - Install `vyper` 0.4.3 on your `PATH` for the full suite. The Solidity and Yul APIs can run without it.
2. **Install dependencies**

   ```bash
   pnpm install --frozen-lockfile
   ```
3. **Build native bindings**

   ```bash
   pnpm nx run compiler:build
   pnpm nx run compiler:post-build   # copies curated .d.ts files, type-checks, regenerates build/llms.txt
   ```
4. **Run the full test matrix**

   ```bash
   pnpm all                        # lint, format check, build, and test
   pnpm bench                      # uncached and warm-cache compilation timings
   ```

## Migration from the Rust binding

The package keeps its name and five JavaScript classes. The compiler bridge uses Zig and stable Node-API calls. Use a trusted project directory and compiler installation. The default in-memory cache holds one complete successful request per instance. Reopened projects also reuse checksummed responses under `.tevm/cache/zig-v1`. The key includes a digest of the selected solc binary and the complete standard JSON input. Use a trusted workspace, since a writer with directory access can replace the cache. Existing Foundry caches are left alone.

Inline Solidity in synthetic projects writes the source and a standard JSON artifact under `.tevm`. Project and single-contract builds publish per-contract JSON in the project's `artifacts/tevm-zig` subdirectory. Cache hits restore missing or changed artifacts and preserve identical files. Set `buildInfoEnabled` to include the input, output, version and build ID in a separate build record. Set `noArtifacts` to suppress all disk writes. The native cache and artifact formats are specific to this package.

Relative `includePaths` and `libraryPaths` resolve from the project root. Relative `allowPaths` use the calling process's working directory. The bridge looks for `~/.svm` first, then the platform data directory used by svm-rs. Linux ARM64 uses the pinned svm-rs community builds through solc 0.8.30 and official releases from 0.8.31 onward.

Foundry projects use the profile, `FOUNDRY_*` variables, remappings and skipped files that forge would use. Hardhat projects read the newest build-info JSON and do not execute JavaScript configuration. Project builds use one installed compiler version. Supply all files for a hermetic source map. Use `compileProject` to resolve filesystem dependencies. See the [native API guide](https://github.com/evmts/compiler/blob/main/libs/compiler/zig/README.md) for limits and verification.

## Usage

- Feed `libs/compiler/build/llms.txt` to your favourite LLM and ask how to adapt the compiler for your workflow—the bundle includes the public API surface, curated `.d.ts`, and executable specs.
- The examples use the `@tevm/compiler-rs` import name. To run them against this checkout, import the generated `libs/compiler/build/index.js` after `post-build`.
- You will also find realistic use cases in [test/integrations.spec.ts](test/integrations.spec.ts).

### Compile inline sources

```ts
import { Compiler } from '@tevm/compiler-rs'

await Compiler.installSolcVersion('0.8.30')

const compiler = new Compiler({
	solcVersion: '0.8.30',
	cacheEnabled: false,
	solcSettings: { optimizer: { enabled: true, runs: 200 } },
})

const output = compiler.compileSources({
	'Example.sol': `
    // SPDX-License-Identifier: MIT
    pragma solidity ^0.8.20;

    contract Example {
      uint256 public value;
    }
  `,
})

if (output.hasCompilerErrors()) {
	console.error(output.diagnostics)
} else {
	console.log(output.artifacts['Example.sol'].contracts.Example.toJson())
}
```

With caching enabled, synthetic projects store inline inputs under `.tevm/virtual-sources` and can return artifact keys based on those paths. For one source, `compileSource` returns the single source through `output.artifact`. Pass on-disk sources and their imports together to `compileFiles`, or use `compileProject` to discover imports and reuse the project cache. All compilation methods accept per-call compiler options. Select `{ language: 'vyper', vyperSettings: { ... } }` for Vyper or `{ language: 'yul' }` for Yul.

### Target existing projects

```ts
import { Compiler } from '@tevm/compiler-rs'
import { join } from 'node:path'

// Read foundry.toml, FOUNDRY_PROFILE and the remappings of every library.
const foundryRoot = join(process.cwd(), 'projects', 'foundry-sample')
const foundryCompiler = Compiler.fromFoundryRoot(foundryRoot, {
	solcVersion: '0.8.30',
})

// Compile everything the project declares in its remappings/sources
const projectSnapshot = foundryCompiler.compileProject()
// Narrow to a single contract that will be resolved with the project graph
const counterSnapshot = foundryCompiler.compileContract('Counter')

// Hardhat projects automatically normalise cache + build-info placement
const hardhatRoot = join(process.cwd(), 'projects', 'hardhat-sample')
const hardhatCompiler = Compiler.fromHardhatRoot(hardhatRoot)
const compiledHardhat = hardhatCompiler.compileSources({
	'Inline.sol': 'contract Inline { function value() public {} }',
})

// Work inside an arbitrary directory while still persisting .tevm artifacts.
const syntheticRoot = join(process.cwd(), 'tmp', 'inline-only')
const syntheticCompiler = Compiler.fromRoot(syntheticRoot)
// or `new Compiler()` which will use the current workspace as root
const inlineSnapshot = syntheticCompiler.compileSource('contract Foo { }')
```

### Manipulate ASTs for shadowing contracts

```ts
import { Ast, Compiler } from '@tevm/compiler-rs'

await Compiler.installSolcVersion('0.8.30')

const ast = new Ast({
	solcVersion: '0.8.30',
	instrumentedContract: 'Example', // this is not necessary if there is only one contract
})
	.fromSource('contract Example { uint256 private value; }')
	.injectShadow('function getValue() public returns (uint256) { return value; }') // any inline Solidity (contract body)
	.exposeInternalFunctions() // promote private/internal functions
	.exposeInternalVariables() // promote private/internal variables
	.validate() // optional: recompiles to ensure the AST is sound

const stitched = ast.sourceUnit() // SourceUnit ready for compilation

// Compile the instrumented AST
const compiled = ast.compile()
// Or compile the stitched source unit under a stable filename.
const compiler = new Compiler({ solcVersion: '0.8.30', cacheEnabled: false })
const output = compiler.compileSources({ 'Example.sol': stitched })
if (output.hasCompilerErrors()) throw new Error(JSON.stringify(output.diagnostics))
const compiledAst = output.artifacts['Example.sol'].ast
```

When a fragment redefines existing members you can switch the conflict strategy to replace the matching node while still appending the rest:

```ts
ast.injectShadow(
	'function getValue() public view returns (uint256) { return value + 1; }',
	// 'safe' is the default strategy (will fail to compile if conflicting members are found)
	// 'replace' will overwrite the existing members when conflicting
	{ resolveConflictStrategy: 'replace' },
)
```

For quick instrumentation (e.g. invariants, guards), `injectShadowAtEdges` injects your snippets directly into the original body without changing the function signature. Each `return` path receives the "after" statements and the fallthrough path is automatically covered so the original control-flow remains intact while your instrumentation runs.

```ts
// Inject invariants before and after an existing function body.
new Ast({ solcVersion: '0.8.30', instrumentedContract: 'Token' })
	.fromSource(readFileSync('Token.sol', 'utf8'))
	.injectShadowAtEdges('mint(address, uint256)', {
		// signature can be important if there are overloads
		before: 'uint256 __totalSupplyBefore = totalSupply();',
		after: 'require(totalSupply() == __totalSupplyBefore + amount);',
	})
	.validate()
```

```ts
// Emit a shadow event inside a function
new Ast({ solcVersion: '0.8.30', instrumentedContract: 'Token' })
	.fromSource(readFileSync('Token.sol', 'utf8'))
	.injectShadow(`
    event BalanceChangeTrace(address account, uint256 balanceAfter);
  `)
	.injectShadowAtEdges('transfer', {
		after: [
			'emit BalanceChangeTrace(msg.sender, balanceOf(msg.sender));',
			'emit BalanceChangeTrace(to, balanceOf(to));',
		],
	})
	.validate()
```

AST helpers only support Solidity targets; requests for other languages throw with actionable guidance. Node IDs remain unique after fragment injection, making the resulting tree safe to feed back into the compiler.

### Contract snapshots

```ts
import { Contract } from '@tevm/compiler-rs'

const counter = new Contract({ name: 'Counter' })
	.withAddress('0x0000000000000000000000000000000000000001')
	.withDeployedBytecode('0x6000')

const snapshot = counter.toJson()
console.log(snapshot.deployedBytecode.bytes) // [96, 0]
const restored = new Contract(snapshot)
console.log(restored.deployedBytecode.bytes) // Uint8Array [96, 0]
```

Missing contract fields return `null` through getters and are omitted from `toJson()`. Both creation and deployed bytecode use `Uint8Array` in getters and `number[]` in JSON.

`CompileOutput.artifacts` maps paths to all emitted sources. `.artifact` returns the primary inline source or the sole emitted source, and is `undefined` otherwise. Check `.hasCompilerErrors()`, `.errors`, and `.diagnostics` for compiler feedback. Call `.toJson()` to save the full result.

## Build & Test Commands

```bash
# Build native bindings and emit build/index.{js,d.ts}
pnpm nx run compiler:build

# Copy curated types, generate llms.txt, type-check declarations
pnpm nx run compiler:post-build

# Execute Zig tests, Bun specs, TypeScript assertions, and the Node.js smoke tests
pnpm nx run compiler:test
```

Useful sub-targets:

- `pnpm nx run compiler:test:rust` – Rust unit and property tests. Set `PROPTEST_CASES=1024` for a longer run.
- `pnpm nx run compiler:test:js` – Bun specs in `test/**/*.spec.ts`.
- `pnpm nx run compiler:test:typecheck` – Validates the published `.d.ts` surface.
- `pnpm nx run compiler:test:e2e` – Loads the package entry point from Node.js and checks AST compilation and project caching.
- `pnpm nx run compiler:lint` / `:format` – Check Biome and Zig formatting. Use `zig fmt libs/compiler/zig` and `pnpm exec biome format --write libs/compiler` to apply formatting.
- `pnpm bench` – Compiles two Solidity fixtures with caching disabled and with a warm cache, checks bytecode consistency, and reports the mean time per operation.

## What Lives Here

- `src/ast` – Solidity-only AST orchestration (`Ast` class) for stitching fragments, promoting visibility, and validating stitched trees.
- `src/compiler` – Project-aware compilation core (`Compiler`) that understands Foundry, Hardhat, inline sources, and language overrides.
- `src/contract` – Ergonomic wrappers around standard JSON artifacts (`Contract`, `JsContract`) with mutation helpers for downstream tooling.
- `src/internal` – Shared config parsing, compiler orchestration, filesystem discovery, and error translation surfaced through N-API.
- `src/types` – Hand-authored `.d.ts` extensions copied into `build/` after every release.
- `test/` – Bun-powered specs and TypeScript assertion suites describing expected behaviour.

## API Highlights

- `Compiler.installSolcVersion(version)` downloads solc releases into the Foundry `svm` cache. `Compiler.isSolcVersionInstalled` performs fast existence checks.
- `new Compiler(options)` compiles inline sources or AST units. `.fromFoundryRoot`, `.fromHardhatRoot`, and `.fromRoot` bootstrap project-aware compilers.
- `compileSource(s)`, `compileFiles`, `compileProject`, `compileContract` return `CompileOutput` snapshots with structured diagnostics, contract wrappers, and standard JSON.
- `Ast` instances parse Solidity sources, inject fragment sources or AST objects (`injectShadow`), expose internal members, and emit unique-ID `SourceUnit`s ready for compilation.
- `Contract` wrappers provide `.withAddress`, `.withCreationBytecode`, `.withDeployedBytecode`, and `.toJson()` for ergonomic artifact manipulation.

## Release Status

The release workflow targets native Node bindings for glibc Linux and macOS on x64 and ARM64, plus Windows x64. The x64 bindings run on any x86-64 CPU, and the Linux bindings need glibc 2.28 or newer. Use Node.js 22 or newer. The other development targets in the N-API configuration do not ship in the npm tarball.

Build a local checkout with the quick start above. For a release candidate, install the verified `compiler.tgz` in an empty directory and run:

```sh
npm install --save-exact ./compiler.tgz
node -e "const {Compiler}=require('@tevm/compiler-rs'); console.log(typeof Compiler)"
```

Expected output is `function`. If the native binding fails to load, confirm the OS and architecture are supported and use the complete release tarball. A source checkout needs the native build first. After publication, install the verified version with `npm install --save-exact @tevm/compiler-rs@<version>`. This package does not replace the separate `@tevm/compiler` bundler helper.

The `libs/compiler/build/llms.txt` bundle is regenerated automatically during `post-build` so AI assistants stay in sync with the public surface.

## Troubleshooting Notes

- Always call `Compiler.installSolcVersion(version)` (or ensure Foundry's `svm` cache is primed) before running tests locally. Specs assert that required solc versions exist.
- Vyper workflows depend on a `vyper` executable available on `PATH`. Missing binaries throw actionable N-API errors; install via `pipx install vyper`.
- AST helpers reject non-Solidity `solcLanguage` overrides—limit them to Solidity and feed the resulting tree back into `compiler.compileSources`.

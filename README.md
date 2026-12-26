# `@tevm/compiler`

[![CI](https://github.com/evmts/compiler/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/compiler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Rust + N-API bindings that expose Foundry's multi-language compiler stack (**Solidity**, **Yul**, and **Vyper**) to Node.js and Bun with project-aware caching (Foundry, Hardhat, or custom roots), AST instrumentation, and typed contract artifacts.

> Looking for bundler plugins (Vite, Webpack, esbuild, Rollup) or the TypeScript LSP? See [`evmts/tevm-bundler`](https://github.com/evmts/tevm-bundler) ([bundler.tevm.sh](https://bundler.tevm.sh)).

## Quick Start

```ts
import { Compiler } from '@tevm/compiler'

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
  console.log(output.artifacts['Example.sol'])
}
```

**Not on npm yet.** This package is `@compiler/compiler` 0.0.0 in [`libs/compiler/`](libs/compiler/) and has not been published; its npm name is not final. `npm install @tevm/compiler` installs `1.0.0-next.148`, a different library from `evmts/tevm-monorepo` (`bundler-packages/compiler`) that exports `resolveArtifacts` and `resolveArtifactsSync` and has no `Compiler` class. Check with `npm view @tevm/compiler repository.directory`. To run the example above, build this checkout (see [Development](#development)) and import `libs/compiler/build/index.js` in place of `@tevm/compiler`.

## Development

The active Nx package lives in [`libs/compiler/`](libs/compiler/).

```bash
# Install workspace dependencies
pnpm install --frozen-lockfile

# Build native N-API bindings and curated TypeScript declarations
pnpm nx run compiler:build
pnpm nx run compiler:post-build

# Run workspace checks, then pnpm all and the generated documentation drift check
pnpm run test:workspace
node scripts/check-generated.mjs --all

# Run Rust property-based fuzzing & formal AST/contract invariant suites (512+ cases each)
pnpm run test:fuzz

# Run reproducible benchmarks (Solidity compile uncached/cached, AST stitch, edge instrumentation)
pnpm bench
node bench/run.mjs --smoke
```

### Verification, Fuzzing & Formal Invariants

- **Rust `proptest` invariant suites** run as part of the full locked Rust suite with `pnpm run test:fuzz`. It runs 512+ randomized cases per property covering
  - `ast/stitcher.rs`: canonical syntax-AST signature matching (`uint`/`uint256` & `int`/`int256` aliasing, metadata invariance, overload preservation, `Safe`/`Replace` conflict resolution, and global AST node ID uniqueness).
  - `ast/instrumenter.rs`: control-flow AST instrumentation invariants across arbitrary nested `Block`, `UncheckedBlock`, `IfStatement`, `ForStatement`, `WhileStatement`, `DoWhileStatement`, and `TryStatement` trees (exact pre-return hook coverage, single-statement branch wrapping, return-count preservation, unique fresh ID allocation, `ensure_block` idempotence, and sound/complete `InlineAssembly` rejection).
  - `ast/utils.rs`: tree-preserving contiguous AST node ID renumbering.
  - `contract/mod.rs` and `contract/core.rs`: `JsContract` copy-on-write immutability across chained `with_*` updates, `ContractBytecode` hex/bytes bijection & malformed-hex rejection, and `ContractState` JSON + `immutableReferences` round-trips.
- **Benchmarks (`bench/run.mjs`)**: measures warmup-stabilized p50/p95/p99 latency and ops/sec for uncached & warm-cache Solidity compilation, `Ast.injectShadow` (`Safe` + `Replace`), and `Ast.injectShadowAtEdges` instrumentation.

### More Documentation

- [`AGENTS.md`](AGENTS.md) — maintainer & agent workflow, VCS (`jj`), and verification gates
- [`libs/compiler/README.md`](libs/compiler/README.md) — full API reference, toolchain prerequisites (`solc`/`svm`, `vyper`), and troubleshooting
- [`libs/compiler/test/integrations.spec.ts`](libs/compiler/test/integrations.spec.ts) — end-to-end compilation examples
- [`libs/compiler/examples/storage-upgrade/`](libs/compiler/examples/storage-upgrade/README.md) — CI gate that stops a proxy upgrade from corrupting storage
- [`libs/compiler/build/llms.txt`](libs/compiler/build/llms.txt) — LLM-ready bundle of docs, types, and specs

## Coding agents

```bash
npx skills add evmts/compiler --skill tevm-compiler
```

[`skills/tevm-compiler/SKILL.md`](skills/tevm-compiler/SKILL.md) tells an agent which package it has, how to build the checkout, and what needs solc, Vyper or the network. Its example, [`libs/compiler/examples/skill/contract-snapshot.mjs`](libs/compiler/examples/skill/contract-snapshot.mjs), runs offline. `libs/compiler/test/skill.test.ts` runs it and checks every export and method the skill names against the built binding. The library has no MCP server.

## License

[MIT](LICENSE)

## Verification and performance

| Gate | Reproduce | Scope |
| --- | --- | --- |
| Formal and memory audit | `bash scripts/verify.sh` | 4 Lean theorems and 4 Z3 models, source pins, drift injection and 27-module [memory review](MEMORY.md) |
| Rust properties | `pnpm run test:fuzz` | Tree renumbering, replacement snapshots, instrumentation and contract values |
| Solidity differential | `node scripts/fuzz.mjs` | Seeded valid and malformed inputs through cached and uncached native builds |
| Benchmarks | `node bench/run.mjs --json` | Interleaved compile, stitch and instrumentation with output equality, percentiles and IQR |

Build the native binding before running Node workloads. Formal models cover
selected algorithms under their stated assumptions. Source pins trigger review
when implementations change and do not prove model equivalence.

Cache comparisons disable the Solidity metadata hash because virtual source paths differ. Successful fuzz cases must return matching creation and deployed bytecode and ABI on replay, including after reopening the cache. Warm benchmark samples must also show that compilation was skipped. Timings exclude result checks.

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

## Development

The active Nx package lives in [`libs/compiler/`](libs/compiler/).

```bash
# Install workspace dependencies
pnpm install --frozen-lockfile

# Build native N-API bindings and curated TypeScript declarations
pnpm nx run compiler:build
pnpm nx run compiler:post-build

# Run lint, format check, build, and full test suite
pnpm all

# Run Rust property-based fuzzing & formal AST/contract invariant suites (512+ cases each)
pnpm run test:fuzz

# Run reproducible benchmarks (Solidity compile uncached/cached, AST stitch, edge instrumentation)
pnpm bench
node bench/run.mjs --smoke
```

### Verification, Fuzzing & Formal Invariants

- **Rust `proptest` invariant suites (`pnpm run test:fuzz` / `cargo test --locked proptest`)**: 512+ randomized test cases per property verifying:
  - `ast/stitcher.rs`: canonical syntax-AST signature matching (`uint`/`uint256` & `int`/`int256` aliasing, metadata invariance, overload preservation, `Safe`/`Replace` conflict resolution, and global AST node ID uniqueness).
  - `ast/instrumenter.rs`: control-flow AST instrumentation invariants across arbitrary nested `Block`, `UncheckedBlock`, `IfStatement`, `ForStatement`, `WhileStatement`, `DoWhileStatement`, and `TryStatement` trees (exact pre-return hook coverage, single-statement branch wrapping, return-count preservation, unique fresh ID allocation, `ensure_block` idempotence, and sound/complete `InlineAssembly` rejection).
  - `ast/utils.rs`: tree-preserving contiguous AST node ID renumbering.
  - `contract/mod.rs`: `JsContract` copy-on-write immutability across chained `with_*` updates, `ContractBytecode` hex/bytes bijection & malformed-hex rejection, and `ContractState` JSON + `immutableReferences` round-trips.
- **Benchmarks (`bench/run.mjs`)**: measures warmup-stabilized p50/p95/p99 latency and ops/sec for uncached & warm-cache Solidity compilation, `Ast.injectShadow` (`Safe` + `Replace`), and `Ast.injectShadowAtEdges` instrumentation.

### More Documentation

- [`AGENTS.md`](AGENTS.md) — maintainer & agent workflow, VCS (`jj`), and verification gates
- [`libs/compiler/README.md`](libs/compiler/README.md) — full API reference, toolchain prerequisites (`solc`/`svm`, `vyper`), and troubleshooting
- [`libs/compiler/test/integrations.spec.ts`](libs/compiler/test/integrations.spec.ts) — end-to-end compilation examples
- [`libs/compiler/build/llms.txt`](libs/compiler/build/llms.txt) — LLM-ready bundle of docs, types, and specs

## License

[MIT](LICENSE)

# `@tevm/compiler-rs`

[![CI](https://github.com/evmts/compiler/actions/workflows/ci.yml/badge.svg)](https://github.com/evmts/compiler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Zig and Node-API bindings that expose local compiler binaries (**Solidity**, **Yul**, and **Vyper**) to Node.js and Bun with project-aware caching (Foundry, Hardhat, or custom roots), AST instrumentation, and typed contract artifacts.

> Looking for bundler plugins (Vite, Webpack, esbuild, Rollup) or the TypeScript LSP? See [`evmts/tevm-bundler`](https://github.com/evmts/tevm-bundler) ([bundler.tevm.sh](https://bundler.tevm.sh)).

## Native Zig API

The [Zig module](libs/compiler/zig/README.md) compiles Solidity, Solidity AST,
Yul and Vyper directly with local compiler binaries. It also edits Solidity ASTs. Try `zig build example`
with Zig 0.17.1 and solc 0.8.30 on PATH. The Node and Bun package uses the same Zig implementation. Its existing npm name
and public classes are unchanged. Rust remains a test and benchmark oracle.
See the [migration notes](libs/compiler/zig/README.md#migration-and-verification)
for cache, configuration and toolchain differences.

## Quick Start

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
  console.log(output.artifacts['Example.sol'].contracts.Example.name) // Prints Example
}
```

The workspace package is `@tevm/compiler-rs` 0.0.0. Check availability with `npm view @tevm/compiler-rs version`. Until publication, build this checkout and import `./libs/compiler/build/index.js` instead. The existing `@tevm/compiler` package provides bundler helpers. Check its source with `npm view @tevm/compiler repository.directory`.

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

# Run Zig tests with solc 0.8.30 and Vyper 0.4.3 on PATH
zig build test integration --summary all
# Run the historical Rust property tests (512+ cases each)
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

See [paired binding measurements](bench/README.md) for the method, raw samples and cache limitations.

| Gate | Reproduce | Scope |
| --- | --- | --- |
| Formal and memory audit | `bash scripts/verify.sh` | 37 Lean theorems and 8 Z3 models, source pins, drift injection and 46-module [memory review](MEMORY.md) |
| Zig implementation | `zig build test integration` | Allocation failures, property tests and live compiler checks |
| Binding comparison | `node scripts/build-oracle.mjs && node scripts/build-native.mjs --production && node bench/bindings.mjs` | 13 paired Rust and Zig workloads including artifact reads |
| Rust properties | `cargo test --locked` | Tree renumbering, replacement snapshots, instrumentation and contract values |
| Solidity differential | `node scripts/fuzz.mjs` | Seeded valid and malformed inputs through cached and uncached native builds |
| Benchmarks | `node bench/run.mjs --json` | Interleaved compile, stitch and instrumentation with output equality, percentiles and IQR |

Build the native binding before running Node workloads. Formal models cover
selected algorithms under their stated assumptions. Source pins trigger review
when implementations change and do not prove model equivalence.

Cache comparisons disable the Solidity metadata hash because virtual source paths differ. The entire resulting deployed bytecode must match.

## Tested behavior

The [benchmark harness](bench/workload.test.mjs) verifies the compiled output during warmups and timed samples. It excludes verification time from the reported duration and rejects a changed result even if the warmup succeeded.

Run from the repository root.

```sh
node --test --test-concurrency=1 bench/workload.test.mjs scripts/check-release.test.mjs
```

If you change a linked test, update this guide in the same change. [How Smithers checks changes](https://github.com/smithersai/action/blob/201f5da6e2334d60b13ad220f33c391a5403cbab/docs/impact.md)

<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

# Agent Onboarding

- **VCS:** Use **Jujutsu (`jj`)** for all repository operations (`jj status`, `jj diff`, `jj describe`, `jj git fetch`, `jj git push`). Never invoke raw `git` commands directly.
- **Project scope:** Maintain `@tevm/compiler-rs`, a Zig + Node-API compiler bridge consumed from Node.js/Bun. Core exports live in `libs/compiler/build/index.{js,d.ts}` after running the Nx build.
- **Workspace layout:** Use `pnpm nx graph --focus=compiler` to visualise dependencies. The active package is `libs/compiler`, with tests under `libs/compiler/test/` (fixtures in `libs/compiler/test/fixtures/`) and reproducible benchmarks in `bench/run.mjs`.
- **Environment:** CI uses Node 22+, pnpm 12.30.1, Bun 1.4.5, Zig 0.17.1, and Rust stable for the comparison oracle. Put solc 0.8.30 on PATH for native integration tests. Install `solc` 0.8.20, 0.8.29 and 0.8.30 in the `svm` cache and put `vyper` 0.4.3 on `PATH` before running the full suite.
- **Common commands:**
  - Install deps: `pnpm install --frozen-lockfile`
  - Build native bindings: `pnpm nx run compiler:build`
  - Post-build (copies `.d.ts`, type-checks, regenerates `llms.txt`): `pnpm nx run compiler:post-build`
  - Full test matrix: `pnpm nx run compiler:test` (or targeted `:test:zig`, `:test:rust`, `:test:js`, `:test:typecheck`, `:test:e2e`)
  - Property-based fuzzing & AST/contract invariants (Rust `proptest`, 512+ cases each): `pnpm run test:fuzz` (`cargo test --locked proptest`)
  - Benchmarks (compile uncached/cached, AST stitch, AST edge instrumentation with warmup + p50/p95/p99 + ops/sec): `pnpm bench` (or `node bench/run.mjs --smoke`)
  - Formatting & linting: `pnpm nx run compiler:format`, `pnpm nx run compiler:lint` (`zig fmt --check build.zig build.zig.zon libs/compiler/zig`, `biome lint .`, `biome format .`)
  - Full CI gate locally: `pnpm all && pnpm bench`
- **Change workflow:**
  - Edit the Zig API, Node bindings and TypeScript declarations in tandem so generated `.d.ts` stays truthful.
  - Every AST/stitcher/instrumenter/contract invariant change must maintain or strengthen the 512-case `proptest` suites in `libs/compiler/src/ast/{stitcher,instrumenter,utils}.rs` and `libs/compiler/src/contract/mod.rs`.
  - Keep error messages descriptive—CLI users read them directly.
- **Gotchas:**
  - Never hand-edit `libs/compiler/build/**`; regenerate via `pnpm nx run compiler:post-build` and verify double-run idempotency (`index.d.ts` and `llms.txt` must not drift).
  - Never reintroduce legacy `github.com/tevm/compiler` links (guarded by `.smithers/workflows/docs-lint.ts`).

<!-- nx configuration end-->

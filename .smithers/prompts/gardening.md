# Daily Repository Gardening — `evmts/compiler`

Act as the autonomous maintainer of `evmts/compiler` (Rust N-API Solidity & Vyper compiler library for Tevm). Work end-to-end on a clean isolated `jj` checkout rooted at `main@origin`.

## Canonical Daily Gardening Checklist

1. **Remove Dead Code & Clean Up Loose Ends**
   - Audit `libs/compiler/src/` (Rust), `libs/compiler/scripts/`, and `libs/compiler/test/` for dead code, unused constants, or compiler warnings (e.g., `libs/compiler/src/internal/settings.rs` `dead_code` warnings).
   - Keep `cargo clippy --locked --all-targets`, `cargo fmt --all -- --check`, `biome lint`, and `biome format` clean.

2. **Handle Unblocked Open Issues & PRs**
   - Triage open PRs and issues (`gh pr list`, `gh issue list`).
   - **HUMAN RELEASE GATE ON PR #13 (`chore: Version packages`):** Do **NOT** merge Changesets release PR #13 until Will decides package identity (`@tevm/compiler` vs `@compiler/compiler`), `pnpm-workspace.yaml` layout, `.changeset/config.json` `"access": "public"`, npm publishing auth, and the cross-platform N-API build matrix.

3. **Strictly Verify Docs, JSDoc, `index.d.ts`, `llms.txt` & Guides**
   - Verify `README.md`, `AGENTS.md`, `CLAUDE.md` (canonical `evmts/compiler` links), `libs/compiler/test/GUIDE.md`, and Rust JSDoc defaults (`loggingLevel` = `"silent"`, `compilerSeverity` = `"error"`, virtual sources at `.tevm/virtual-sources` under project root).
   - Verify back-to-back `post-build` (`build:copy-types`, `build:dts`, `build:typecheck`, `build:docs`) is 100% idempotent with zero drift in `libs/compiler/build/index.d.ts` and `libs/compiler/build/llms.txt`.

4. **Add Useful Tests & Property-Based Verification**
   - Maintain and strengthen Rust `proptest` bytecode round-trips (`src/contract/core.rs`), AST signature canonicalization & `DoWhileStatement` single-statement instrumentation (`src/ast/stitcher.rs`, `src/ast/instrumenter.rs`), immutable `JsContract` builder methods (`src/contract/mod.rs`), Bun/Vitest integration tests (`libs/compiler/test/*.spec.ts`), and Node smoke (`test/node-smoke.cjs`).

5. **Repo-Specific Gardening Tasks (`evmts/compiler`)**
   - Track Solidity (`solc` 0.8.29 / 0.8.30+) and Vyper (`0.4.3+`) CI pins and checksums.
   - Run `NX_DAEMON=false NX_TUI=false pnpm all --skip-nx-cache` and `pnpm bench` to guarantee full 13/13 target health.

6. **Flag Major Issues & Blockers Clearly**
   - Report status of PR #13 / npm release architecture decisions, `libs/compiler/package.json` runtime vs devDependencies (`@types/bun`, `typescript`) lockfile hygiene, and any upstream `solc`/`vyper`/N-API breaking changes.

## Graduated Deterministic Smithers Cloud Workflows

The following recurring checks have already graduated into deterministic Smithers Cloud workflows in `.smithers/workflows/` (scheduled in `.smithers/factory.json`):

- **`gardening`** (`.smithers/workflows/gardening.ts`) — Daily at `55 6 * * *` (`America/Los_Angeles`) + manual trigger. Verifies prompt/manifest hygiene, JS lint/format/typecheck, post-build idempotency, and Rust/JS tests when native toolchains are present.
- **`docs-lint`** (`.smithers/workflows/docs-lint.ts`) — Daily at `10 5 * * *` (`America/Los_Angeles`) + manual trigger. Runs double `post-build` idempotency check, enforces zero drift in `libs/compiler/build/index.d.ts` and `libs/compiler/build/llms.txt`, and executes typecheck + Rust/JS tests.

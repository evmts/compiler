# Sources

Everything was read or run on 25 December 2026. "Repo" means https://github.com/evmts/compiler at `d7a39213bd4ab68729db5aecf18fd34b22c848f8`, which was the head of main that day.

| Claim | Source |
| --- | --- |
| Last commit 18 Dec 2026, 98 commits on main | Repo history |
| 16 pull requests | Refs `pull/1` to `pull/13` and `pull/15` to `pull/17` |
| What the project is, and what it can compile | Repo `README.md`, `libs/compiler/README.md` |
| `@compiler/compiler` and `@evmts/compiler` are not published | https://registry.npmjs.org/@compiler%2fcompiler and https://registry.npmjs.org/@evmts%2fcompiler returned 404 |
| `@tevm/compiler` 1.0.0-next.148 is another library | https://registry.npmjs.org/@tevm%2fcompiler (its `repository.directory` is `bundler-packages/compiler` in tevm-monorepo) |
| Default Solidity version 0.8.30 | Repo `libs/compiler/src/internal/solc.rs` |
| Solidity release dates | https://registry.npmjs.org/solc |
| Alternatives, versions and dates | https://registry.npmjs.org/solc, https://registry.npmjs.org/hardhat, https://registry.npmjs.org/@nomicfoundation%2fslang |
| Remaining release work | Repo `libs/compiler/README.md`, "Release Status" |
| 104 Rust tests passed, 0 failed | `cargo test --locked` |
| Not shown in the videos: 114 upstream Bun tests in 7 files passed | `bun test` on all spec files except `integrations.spec.ts` and `typecheck.spec.ts` |
| Tutorial code and its three checks | Repo `libs/compiler/test/node-smoke.cjs`; `node --test` gave 2 passes, 0 failures |
| Function list, bytecode sizes, error messages, node ids, request sizes | `capture/capture.cjs`, recorded in `data/trace.json` |
| 512 generated trees | Repo `libs/compiler/src/ast/utils.rs` |
| Code excerpts | Paths and line numbers in `data/excerpts.json` |

Repo excerpts are used under its MIT License. Diagrams and layouts are original.

## Not available

- npm downloads: api.npmjs.org was blocked in the sandbox.
- Stars, forks and open issues: the GitHub API and website were not enabled for the session.
- Named users: no public source was found among those that could be reached.

## Limits

- Tests and the capture used the official WebAssembly build of solc from npm, through `capture/solc-shim.cjs`, because the native download was blocked. The compiler version and commit are the same. No timings are shown, because this setup does not represent a native one.
- The binding was a debug build made with `cargo build`. The `pnpm` commands and `Compiler.installSolcVersion` in the product video come from the project's documentation and were not run.
- The Lean and Z3 proofs in the repository were not run, and the videos do not mention them.
- The three alternatives are our selection. Release dates show activity, not popularity.

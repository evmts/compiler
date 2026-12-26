---
name: tevm-compiler
description: Use when compiling Solidity, Yul or Vyper from Node.js or Bun with the Rust and N-API compiler in evmts/compiler (the Compiler, Ast, Contract and CompileOutput classes), or when code imports @tevm/compiler and expects that API. Start here - the npm package named @tevm/compiler is a different library, and this one runs only from a built checkout.
---

# evmts/compiler

Rust and N-API bindings that give Node.js and Bun Foundry's compiler stack: Solidity, Yul and Vyper, project-aware caching, AST instrumentation and typed contract artifacts.

## Step 0: check which package you have

The repository's documentation writes `import { Compiler } from '@tevm/compiler'`. No published package has that API yet.

| | npm `@tevm/compiler` | checkout of `evmts/compiler` |
| --- | --- | --- |
| Version | `1.0.0-next.148` on 2026-12-07 | `@compiler/compiler` 0.0.0, not published |
| Source | `evmts/tevm-monorepo`, `bundler-packages/compiler` | `libs/compiler` in this repository |
| Exports | `resolveArtifacts`, `resolveArtifactsSync` | `Ast`, `CompileOutput`, `Compiler`, `Contract`, `SourceArtifacts` |
| Runs on | JavaScript and solc-js | a native binary that you build with Rust |

Run `npm view @tevm/compiler repository.directory`. While it prints `bundler-packages/compiler`, `npm install @tevm/compiler` gives you the bundler helper, and `import { Compiler } from '@tevm/compiler'` finds no `Compiler`. Use a built checkout and import `libs/compiler/build/index.js`.

## Build the checkout

CI builds with Rust stable, Node.js 26.15.1 and pnpm 12.30.1. It uses Bun 1.4.5 for the test suite.

```bash
pnpm install --frozen-lockfile
pnpm nx run compiler:build        # native binding, libs/compiler/build/index.js
pnpm nx run compiler:post-build   # curated .d.ts files and build/llms.txt
```

The build writes one `compiler.<platform>.node` file beside `build/index.js`. Never edit `libs/compiler/build/` by hand.

## Contract snapshots: no solc, no network

`Contract` wraps one contract's compiler output. It needs the built binding and nothing else. This file is `libs/compiler/examples/skill/contract-snapshot.mjs`; run it with `node` from any directory.

```js
import { Compiler, Contract } from '../../build/index.js'

// One contract entry from solc's standard JSON output. A JSON string works too.
const solcOutput = {
	abi: [
		{ type: 'function', name: 'value', inputs: [], outputs: [{ name: '', type: 'uint256' }], stateMutability: 'view' },
	],
	evm: {
		bytecode: { object: '6080604052', linkReferences: {}, sourceMap: '0:1:0' },
		deployedBytecode: { object: '60806040', linkReferences: {}, immutableReferences: {} },
		methodIdentifiers: { 'value()': '3fa4f245' },
	},
}

const counter = Contract.fromSolcContractOutput('Counter', solcOutput)
console.log(counter.name, counter.creationBytecode.hex) // => Counter 0x6080604052
console.log(counter.methodIdentifiers) // => { 'value()': '3fa4f245' }
console.log(counter.address) // => null

// The with* methods return a new wrapper. The original does not change.
const deployed = counter.withAddress('0x00000000000000000000000000000000000000aa').withDeployedBytecode('0x6001')
console.log(deployed.address) // => 0x00000000000000000000000000000000000000aa
console.log(deployed.deployedBytecode.hex, counter.deployedBytecode.hex) // => 0x6001 0x60806040

// toJson() returns a plain object that JSON.stringify accepts.
console.log(Object.keys(deployed.toJson()).length) // => 10

// Reads the local svm cache and downloads nothing. The answer depends on the machine.
console.log(typeof Compiler.isSolcVersionInstalled('0.8.30')) // => boolean
```

- `Contract.fromSolcContractOutput(name, output)` takes the object or its JSON string. A malformed string throws `Failed to parse contract JSON`.
- A bytecode field is `{ hex, bytes }`, and `bytes` is an array of numbers. `withCreationBytecode` and `withDeployedBytecode` take a hex string or a `Uint8Array`; bad hex throws `Invalid hex-encoded bytecode`.
- `withAddress` does not validate. It stores `'0x123'` as given.
- `Compiler.isSolcVersionInstalled` throws `Failed to parse solc version` when the argument is not a version.

## What needs solc, Vyper or the network

- `Compiler.installSolcVersion(version)` downloads a solc release into the Foundry `svm` cache. `Compiler.isSolcVersionInstalled(version)` reads that cache and downloads nothing.
- `compileSource`, `compileSources`, `compileFiles`, `compileProject` and `compileContract` run a solc binary of the requested version. Vyper sources need a `vyper` executable on `PATH`.
- `Compiler.fromFoundryRoot`, `Compiler.fromHardhatRoot` and `Compiler.fromRoot` bind a compiler to a project directory and its cache.
- `Ast` works on Solidity only: `fromSource`, `injectShadow`, then `sourceUnit` to feed the tree back to `compileSources`.
- Check `output.hasCompilerErrors()` and read `output.diagnostics` before you read `output.artifacts`.

## Find the rest

- `libs/compiler/build/llms.txt` holds the package README, the type declarations and every spec in one file.
- `libs/compiler/README.md` has the compile, project and AST examples.
- `libs/compiler/test/node-smoke.cjs` is the shortest end-to-end compile.

## No MCP server

The library has no MCP server. The `.mcp.json` in the repository registers `nx mcp`, the Nx workspace server for contributors.

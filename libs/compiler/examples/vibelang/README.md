# Typed Solidity imports in VibeLang

[VibeLang](https://github.com/smithersai/vibelang) is a TypeScript compiler that loads language plugins per project. [`solidity-plugin.mjs`](solidity-plugin.mjs) is a plugin built on this package. It compiles the contract behind an import and puts the ABI, bytecode and selectors in its place:

```ts
import { Counter } from './Counter.sol'

Counter.selectors['setNumber(uint256)'] // "0x3fb5c1cb"
```

The values are literal types, so a renamed function or a changed parameter in `Counter.sol` is a type error in the TypeScript that calls it.

## Run it

You need the built binding (see the [root README](../../../../README.md#development)), solc 0.8.29 and 0.8.30 in the `svm` cache, and a VibeLang checkout. VibeLang's plugin host is not on npm: `vibelang@0.0.16` is an earlier design without it. This example was checked against revision `1eaa05ed87dd098bdde2f074cc900b4783ae9382` (`0.1.0-dev.0`).

```bash
npm ci --ignore-scripts --prefix /path/to/vibelang/packages/compiler
export VIBELANG_ROOT=/path/to/vibelang/packages/compiler

# From libs/compiler
node "$VIBELANG_ROOT/bin/vibelang" -p examples/vibelang/app
bun test test/vibelang.test.ts
```

Nothing after the install uses the network. The tests are skipped when `VIBELANG_ROOT` is not set.

## What stops a build

`app/vibe.config.json` sets the plugin's options. `solcVersion` is required and exact. `digests` is optional and maps `path/File.sol:Contract` to the sha256 of the generated value.

| Change                                                          | Result                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------ |
| Solidity does not compile                                       | solc's message, reported at the import                       |
| The caller uses a function that is gone or has other parameters | TypeScript error at the call                                 |
| The output changed but still type checks                        | digest error that prints the new digest                      |
| Another solc version is configured                              | digest error, or solc's own error if the pragma excludes it  |
| The configured solc is not installed                            | error that names the version; the plugin never downloads one |

After an intended contract change, copy the new digest from the error into `vibe.config.json`.

The plugin sets `metadata.bytecodeHash` to `none`. By default solc appends a hash that covers source paths, and `compileFiles` passes absolute paths, so the same contract gets different bytecode in each checkout directory.

## Limits

- Only relative named imports are lowered. Each importing file gets its own copy of the contract.
- Imports are compiled each time VibeLang transforms the file, without a cache.
- `vibe --watch` and the language server have not been tested with this plugin.

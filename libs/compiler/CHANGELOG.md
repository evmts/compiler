# @tevm/compiler-rs

## 0.0.1

### Patch Changes

- 336125b: Foundry projects now load the configuration that forge would use: the global file, `extends`, `FOUNDRY_PROFILE`, `FOUNDRY_*` variables, nested library remappings and `skip`. Project builds read all imports first and need one solc run. A solc that crashes is reported with its signal, for example `solc exited with signal: 11 (SIGSEGV)`.
- e9abb42: Correct TypeScript declarations for contract snapshots, bytecode getters and compiler artifacts. Use `new Contract(snapshot)` to restore typed byte arrays. Check for `null` on missing contract getters and for `undefined` on an absent snapshot field or sole source artifact.
- cbbc78e: Initial release.
- 65dc5e6: Record the solc version on artifacts from `compileSource`, `compileSources` and standalone Solidity and Yul files. `solcVersion` was `null` there, so `artifact.ast` used the default solc in place of the one that compiled the source.

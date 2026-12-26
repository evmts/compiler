# @tevm/compiler-rs

## 0.0.1

### Patch Changes

- cbbc78e: Initial release.
- 65dc5e6: Record the solc version on artifacts from `compileSource`, `compileSources` and standalone Solidity and Yul files. `solcVersion` was `null` there, so `artifact.ast` used the default solc in place of the one that compiled the source.

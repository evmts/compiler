---
"@compiler/compiler": patch
---

Record the solc version on artifacts from `compileSource`, `compileSources` and standalone Solidity and Yul files. `solcVersion` was `null` there, so `artifact.ast` used the default solc in place of the one that compiled the source.

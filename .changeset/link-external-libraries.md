---
"@compiler/compiler": minor
---

Add `Contract.linkLibraries` and expose `unlinkedCreationBytecode` and `unlinkedDeployedBytecode`, so contracts that call external libraries can be deployed without recompiling for each library address.

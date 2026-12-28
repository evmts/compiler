---
"@tevm/compiler-rs": patch
---

Correct TypeScript declarations for contract snapshots, bytecode getters and compiler artifacts. Use `new Contract(snapshot)` to restore typed byte arrays. Check for `null` on missing contract getters and for `undefined` on an absent snapshot field or sole source artifact.

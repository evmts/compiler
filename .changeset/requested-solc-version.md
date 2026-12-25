---
"@compiler/compiler": patch
---

Compile with the requested solc version, and compile Solidity without Vyper installed. A source whose pragma excludes the requested version now fails to compile.

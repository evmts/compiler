---
"@tevm/compiler-rs": patch
---

Foundry projects now load the configuration that forge would use: the global file, `extends`, `FOUNDRY_PROFILE`, `FOUNDRY_*` variables, nested library remappings and `skip`. Project builds read all imports first and need one solc run. A solc that crashes is reported with its signal, for example `solc exited with signal: 11 (SIGSEGV)`.

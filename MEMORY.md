# Compiler memory and trust boundaries

The inventory pins whole Rust and Zig modules including tests, macros and helper calls.
For each change review the applicable arguments below, then replace only the
reviewed digest with the file's SHA-256. Keep paths sorted. New modules require review.

- [ARG] compiler/output.rs, internal/config.rs and internal/settings.rs implement
  unsafe N-API conversions. Raw environment and value handles must belong to
  the same live callback. Conversion errors propagate through Result. Never
  retain these handles in compiler state or pass them between workers.
- [ARG] The standard JSON and AST paths copy the selected solc version into
  each owned artifact, including the single-source projection. The version
  is cloned before returning the output. No compiler borrow or N-API handle
  survives this operation.
- [ARG] The Rust oracle N-API objects rely on napi-rs for handle scopes. AST JSON,
  strings, bytecode and maps allocate owned Rust storage. Recursive JSON walks
  require bounded input depth and memory. Allocation failure can abort the
  process. Isolate untrusted compiles with process limits.
- [ARG] internal/path.rs and internal/project.rs resolve libraries, sources and
  cache locations. Canonicalization may fall back to a lexical join. Absolute
  paths and symlinks can leave the root. Treat configuration, compiler binaries,
  project files and writable cache directories as trusted.
- [FUZZ] ast/utils.rs and ast/stitcher.rs clone and renumber owned JSON.
  Snapshot IDs must be unique and the maximum plus new nodes must fit i64.
  Snapshot properties compare every assigned ID and the final cursor.
- [FV] The SMT models check allocation arithmetic, snapshot separation,
  statement order and library path selection under explicit assumptions.
  They do not verify Rust, the allocator, filesystem or native ABI.

## Native Zig boundaries

- Compiler borrows paths and the I/O environment. Each successful result has
  a separate heap-stable arena. Failed allocations clean up partially decoded
  diagnostics and contracts. A cache hit reparses the stored JSON so a caller
  cannot mutate another result. A memory-only hit is marked persisted only
  after a successful disk write. The selected source name, when requested,
  is copied into the output arena. Requests and responses have byte budgets.
  Release-specific normalization owns a temporary arena. Only the encoded
  standard JSON survives normalization and can be retained as a cache key.
  The budgets do not include decoded trees or subprocess memory.
- Process transfers stdin ownership to one writer and drains both outputs
  concurrently. On failure the child is killed and the writer joined before
  the input is freed. Compile hostile sources under external resource limits.
  The stderr sink belongs to one Node request and is detached before the
  scratch arena is freed. On old solc, each retry owns its new import names
  and bodies before releasing the previous diagnostics. Only relative
  imports without parent components are searched in trusted include paths.
- The Linux Node binding uses posix_spawn only for absolute executables
  with inherited cwd. The argument array and environment are sentinel
  terminated and borrowed through the call. The parent closes all six
  close-on-exec pipe descriptors on failure. On success, three parent
  ends transfer to the normal Zig transport and the child receives only
  the duplicated stdio ends of those pipes. File actions are always destroyed.
- AST mutation copies into a detached arena. New IDs use checked i64
  arithmetic. Inputs and results must have unique IDs and depth at most 160.
  Treat sourceUnit views as read-only. Successful edits invalidate older views.
- Project trusts its configuration, paths and compiler binaries. The walker
  checks link targets against the physical source root, project root and
  allowed paths. A per-walk arena tracks visited link targets and prevents
  recursive cycles. A Hardhat or Foundry package link in a configured
  library tree admits only files physically under the resolved package
  directory. This exception is per logical import. It does not modify
  solc's search or allowed paths. Use trusted project directories with
  stable links.
  Filesystem import callbacks bypass memoization. The imported source
  index borrows the first response only until the corrected settings are
  encoded in request scratch memory. The first response is released before
  a retry, including failures while calculating the new settings. Missing
  absolute imports use the same boundary checks and input budget. Their
  names and contents stay in the request arena across settings retries.
  Context and prefix aliases also live in this arena. They borrow only
  project and request data. Hardhat settings are parsed and checked in
  the project arena before assigning a version or exposing their fields.
  With input capture enabled, callback dependencies join the request
  arena before recompilation. Only the resulting input and output are
  published. The discovery pass for named contracts owns a separate
  output arena. Imported names are copied into the request arena before
  the next pass. The walk visits each logical unit once, restricts physical
  files to the configured search and allowed directories, and bounds
  dependency body reads by the compiler input budget. A selected library
  and its path stay in that arena through compilation.
  On older solc, the unsupported import flag is replaced by an exclusively
  created empty working directory for the duration of the child process.
  File-specific settings and project inputs use the same source paths. A
  scratch arena owns rewritten names. Aliases that would discard a setting
  generate an error.
  The SVM installer trusts the official HTTPS manifest or the pinned
  svm-rs native archives for Linux ARM64 before 0.8.31 and Apple Silicon
  0.8.5 through 0.8.24. It checks SHA-256 before parsing or publishing
  downloads. The scratch arena owns the manifest, bounded download and
  decoded buffers. Windows ZIP extraction admits only named runtime files,
  limits their combined size to 64 MiB, checks each CRC and publishes the
  compiler last. A random exclusive staging file closes before deletion.
  Publication is exclusive except for repairing a byte-identical verified
  ZIP stored at the executable path. The per-user installation directory
  and existing executables are trusted.
- The import scanner returns slices of the source text, which outlives every
  unit in the request arena. Its lexer checks each index against the length
  of the text. Malformed or ambiguous text ends the scan without a result.
  A project closure reads each logical unit once through the boundary checks
  and byte budget above. It restores the compiler's search options before
  returning, including after an error. solc then runs without callbacks.
- Foundry configuration belongs to the trusted project. Each file is limited
  to 1 MiB and is parsed in the project arena, which also owns the values
  copied from environment variables. A skip pattern keeps one bit per token
  while matching. Only its brace alternatives recurse.

- The benchmark probe and example are standalone executables. Inputs to the
  probe are trusted test jobs. The sample counts control external compilation
  work and must not be exposed as a network service.

- The Node-API entry point holds compiler and environment memory until its
  function finalizer runs. Construction errors unwind each initialized
  resource. Every request gets a fresh arena and copies its single UTF-8
  argument. Only a JS string copied by Node survives the call. No JS handles
  cross callback or worker boundaries. Output trees are depth checked
  before recursive serialization. The synthetic workspace is trusted for
  writes and derives filenames from content, never from contract names.

- Persistent cache entries use a bounded read and require a full header,
  a non-empty response and a checksum over the request key and response.
  Checksums detect corruption in trusted directories. The caller guarantees
  a stable executable during the lifetime of each instance. Each hit owns
  an independent parsed result. Build info optionally copies input bytes to
  the result arena. Generated artifact names contain only fixed text and hex.
  Each publish compares file contents with an 8 KiB stack buffer and replaces
  stale files atomically. Artifact directories must contain ordinary files.

- Immutable contract updates copy a fixed 20-byte address, borrow replacement
  bytecode, and retain the original result lifetime. Snapshot JSON is owned.
  Compiler responses deeper than 192 levels fail before recursive serialization.
  Combined validation uses a separate arena for the resolved tree. Failed
  diagnostics or allocation preserve the previous AST. Native publishing
  releases each scratch buffer even if the next file cannot be written.

## Reviewed source inventory

- `libs/compiler/src/ast/ast_tests.rs` fb680b2e67fbfd2bad3e0585f7f77266a61db64070c200d94908fc683b342314
- `libs/compiler/src/ast/core.rs` 80dfea524aa99d047cbbd9873f7fa952c12cb27e06b5786d1c1279638eb129a8
- `libs/compiler/src/ast/error.rs` 5e6a3c6b1a9319d304ca2a1f2bd0e0509036c6fb6c0b9aede407a6591a44624d
- `libs/compiler/src/ast/instrumenter.rs` 646cf372ee5bbb8defdb999257da8ca0a850e6300cf1261109b68d6276d638e7
- `libs/compiler/src/ast/mod.rs` 1c9626ed03cf52e91ecc56bdae90e8130c17d90b4c6ef010df3647991e44da68
- `libs/compiler/src/ast/orchestrator.rs` c0d5a1832ff7f411e154d64bdba4d00c2581798a6aa3a000840e0d002ac848b6
- `libs/compiler/src/ast/parser.rs` 8ae74622efba81d3ad2896a65a911f3ea0b88fb78f3f3f3d8cc9b6bcf79563a5
- `libs/compiler/src/ast/stitcher.rs` 08aee54d8ee58864059a4c243ced65d9656bc380595fa67b22f166c2cc12eb74
- `libs/compiler/src/ast/utils.rs` 9863113a5706197ebe2119677ad2e248a9dabad66c92e06c1fc7fa266b85eccb
- `libs/compiler/src/compiler/compiler_tests.rs` ba7169ef2f75610bcefbff0abd1778de1733d50436b6459ef0e56e846d5832ab
- `libs/compiler/src/compiler/core.rs` f508a66bc2ab09fee34111e67c79b9db33ace66d14e63f2b7dad1a345996c7b9
- `libs/compiler/src/compiler/input.rs` d5b2d1d190a2e7d70fbe1691eb4db8a9864f8aee6f82f3c5bdf555abe846e782
- `libs/compiler/src/compiler/mod.rs` 8db0e360038fb0309f8437366b2b471df81752e042fae3dc35f0aeba5bb82f81
- `libs/compiler/src/compiler/output.rs` aa0171df8285e22421a3eac8a7c26f3b1a15d1d1920741729fbf5c6da8560557
- `libs/compiler/src/compiler/project_runner.rs` cad48c75e379fe6e82617bb0e3d8b3cab235087136971df1208d4b741c218376
- `libs/compiler/src/contract/core.rs` 9aa34d71c07c4f6c1b816accbac6c771b884c1ac1e3ed154edcfd01d05807c96
- `libs/compiler/src/contract/mod.rs` 4dc1b714182ccec2feb19e7731a87d1f70d5a2a554f25766fb862e9c4735fd6c
- `libs/compiler/src/internal/config.rs` ab37fc6f0ae132d0f404ea9463751fb37bd38d9ff6d9c4583bd346cdca15d1bb
- `libs/compiler/src/internal/errors.rs` 07aae7bbd2a717dd3e1c2dae878d21f7d2b32dba07bd3434835773ad0fc7fa80
- `libs/compiler/src/internal/logging.rs` 97bbd29ff0952adf44ce02439e48fb919e918a604682ccb680fe19826b474594
- `libs/compiler/src/internal/mod.rs` 29fdc882324240df1c4cd6d5b537f5254616c0e719118294bf1fc2306cbcbc39
- `libs/compiler/src/internal/path.rs` 6adcea8b10c8ae22668edcb0804d4b53395c7df3ba50760561aaf688e23c2394
- `libs/compiler/src/internal/project.rs` 7e70b72071880e78dd79fab186812c233c561003db2a7a52b1ff32e35f0979f6
- `libs/compiler/src/internal/settings.rs` 8be24c397b2a96af39701a38d098b06ba3f01c137c798f3ed40c5b0066e29f88
- `libs/compiler/src/internal/solc.rs` 046e1d990a91b00bc1d62a2df6b907638ed6b2b8d6bb62c725b4b9f873cad76c
- `libs/compiler/src/internal/vyper.rs` 720b4e4a3563748ebc0183a61588acc00f8e272061ff9a62a3d91b7de53bc9a4
- `libs/compiler/src/lib.rs` 340f205bef716da27cfda9e0dbde9a08c6b7f50e1549e3ca6f3d0b5f58f26231
- `libs/compiler/zig/Ast.zig` 86c8da73573450ee52c33cba6ecbd12975065d028cf8d8ca59dd68b4d4d036ac
- `libs/compiler/zig/Bytecode.zig` c2d4a8d2ced03e03445cd8968f4d04d4c6571fd79ca273af70a946ade900cead
- `libs/compiler/zig/Compatibility.zig` e07c2e28afe1578e9589d4c4c1e32168dddc68e7c64894e321b369472d70e9d4
- `libs/compiler/zig/Compiler.zig` 268144335f7bcc3762fd0542e0979b08883de8c1a29d8d1dab6465b1f7c84ab2
- `libs/compiler/zig/DiskCache.zig` ae6f73fbe35d5c38f321168571822ebf5038e89f8fa4888506ba5b24ae263c1a
- `libs/compiler/zig/Foundry.zig` 94363d6e0222e1f7eacdc243163301e540a1b0031cfb274e20fda2131a008b72
- `libs/compiler/zig/Imports.zig` bdff0d40aefe24c3096a5222eec234f4b9d25b01fd7e1322df442bf18b9fc392
- `libs/compiler/zig/Input.zig` bad742b5fc4380824cc21c4ae16418b4ecf35535819c7415a8092f6b051bdc06
- `libs/compiler/zig/LinuxSpawn.zig` 197f216bf07245a93045ed9fb26a9d6f96a4ffcb55ad1b307ae272ac515aa379
- `libs/compiler/zig/Output.zig` 3d981cc30144f660cfb50faa0feaf61cfdedc1923e41889da7c51894354dbb0d
- `libs/compiler/zig/Process.zig` 8b31b604952c2084672559ffffd3e2158fda25b77b6a113a911f1b7a5ca6b575
- `libs/compiler/zig/Project.zig` 62dfdb1ca90fa6d67978a4fc03424afdf7e7b02e52a22f46315feb89eeb462cb
- `libs/compiler/zig/Solc.zig` 9dc05d7dfb6ce656070f136e71d5bc159384f53280d801f3b39defb5e4f7ead5
- `libs/compiler/zig/ast/edges.zig` b6a62bb72c793e2da12145e3247f3fffd33fcfdc3910ae159076bc4adfc76180
- `libs/compiler/zig/ast/stitch.zig` 259ba4e12c9ca6d753560a787a6144c6c453e7939a2da698072a4449684b8b8c
- `libs/compiler/zig/ast/tree.zig` c10fc8c1d8ecdb1edb4323fc1b1219d2e4b2464e26443b17962102ff46def28d
- `libs/compiler/zig/example.zig` bc9c5da9eccc0e056023c699a7c16a49920d28718804dc4f97cb6d0c343c9eb6
- `libs/compiler/zig/integration.zig` f184e27c0b79be0dcc495f4ea7e3e0b992864b83a770da864eb123d73218aedc
- `libs/compiler/zig/napi.zig` cbe94b91aed864ffaca63f0e706096a72bf7f4861b68fb80c27f679cfc00e531
- `libs/compiler/zig/probe.zig` c627bd9c0589123ea32753fcfb55b55e37b97b168174671ee6450d26c5ed12e9
- `libs/compiler/zig/root.zig` 9667120470abbfcf8fe5371fd64b09b928c15684576d573c5f2713f8ff247563

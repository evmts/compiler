# Compiler memory and trust boundaries

The inventory pins whole Rust modules including tests, macros and helper calls.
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
- [ARG] All exported N-API objects rely on napi-rs for handle scopes. AST JSON,
  strings, bytecode and maps allocate owned Rust storage. Recursive JSON walks
  require bounded input depth and memory. Allocation failure can abort the
  process. Isolate untrusted compiles with process limits.
- [ARG] internal/path.rs and internal/project.rs resolve libraries, sources and
  cache locations. Canonicalization may fall back to a lexical join. Absolute
  paths and symlinks can leave the root. Treat configuration, compiler binaries,
  project files and writable cache directories as trusted.
- [FUZZ] contract/linking.rs writes library addresses at offsets supplied by the
  compiler or a JSON snapshot. Each write is bounds checked and must land on a
  placeholder. Properties compare every byte and reject shifted offsets.
- [FUZZ] ast/utils.rs and ast/stitcher.rs clone and renumber owned JSON.
  Snapshot IDs must be unique and the maximum plus new nodes must fit i64.
  Snapshot properties compare every assigned ID and the final cursor.
- [FV] The SMT models check allocation arithmetic, snapshot separation,
  statement order and library path selection under explicit assumptions.
  They do not verify Rust, the allocator, filesystem or native ABI.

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
- `libs/compiler/src/contract/core.rs` c8b41beb207e6d2af2857d7f49480cfdc7201376498d771f8c10124f5eb6f118
- `libs/compiler/src/contract/linking.rs` 0bf0c0828377eda67b4901c7b3bf6299c25862ec11e70b1fb2e2e73e8d866972
- `libs/compiler/src/contract/mod.rs` 79342a05d564e8b13c3f91ce6c410bd585c2b8097c0b133835156940a23c3e1e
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

# Check a proxy upgrade for storage collisions

A contract behind a proxy keeps its storage when its code is replaced. If the new code puts a variable in another slot, it reads the wrong data, and solc compiles it without a warning. This example compiles the deployed and the next version with `Compiler`, compares the storage layouts that solc reports, and exits with 1 when a deployed value would be misread. You can run it in CI before you deploy.

`contracts/v1` is a vault that holds deposits. `contracts/v2-unsafe` is a first draft of version 2, which adds a guardian, locked deposits and a lock bonus. `contracts/v2` is the same feature with a safe layout.

## Set up

You need Node.js 22, the built binding and solc 0.8.30. From the repository root, after `pnpm install --frozen-lockfile`:

```bash
pnpm nx run compiler:build
pnpm nx run compiler:post-build
node -e "require('./libs/compiler').Compiler.installSolcVersion('0.8.30')" # downloads solc once
```

Everything after this runs offline. The example has no npm dependencies and writes no files. It pins solc in `SOLC_VERSION` and in the `pragma` of each contract.

## Find the problem

```bash
cd libs/compiler/examples/storage-upgrade
node check-upgrade.mjs contracts/v1 contracts/v2-unsafe RewardsVault
```

```text
RewardsVault: contracts/v1 -> contracts/v2-unsafe
  moved    totalShares: slot 49 byte 0 -> slot 50 byte 0
  moved    treasury: slot 50 byte 0 -> slot 51 byte 0
  moved    rewardRate: slot 50 byte 20 -> slot 51 byte 20
  moved    positions: slot 51 byte 0 -> slot 52 byte 0
  moved    positions[].depositedAt: slot 0 byte 16 -> slot 0 byte 24
  added    positions[].lockedUntil: uint64 at slot 0 byte 16
  added    guardian: address at slot 1 byte 0
  added    lockBonusBps: uint16 at slot 53 byte 0
Do not upgrade. Deployed values that would be misread: 5
  fix: Declare the __gap after guardian as uint256[47], not uint256[48].
  fix: Add new members at the end of struct RewardsVault.Position.
```

The exit code is 1. The draft has two mistakes, and both break variables that the draft did not edit:

- `VaultBase` gained `guardian`, but its `__gap` still has 48 slots, so everything in `RewardsVault` moved up by one slot.
- `lockedUntil` went into the middle of `Position`, so the time of an old deposit is now read as its lock.

## Fix it

Make the two edits that the `fix:` lines name. In `VaultBase.sol`:

```diff
-    uint256[48] private __gap;
+    uint256[47] private __gap;
```

In `RewardsVault.sol`:

```diff
         uint128 shares;
-        uint64 lockedUntil;
         uint64 depositedAt;
+        uint64 lockedUntil;
```

`contracts/v2` has both edits:

```bash
node check-upgrade.mjs contracts/v1 contracts/v2 RewardsVault
```

```text
RewardsVault: contracts/v1 -> contracts/v2
  added    positions[].lockedUntil: uint64 at slot 0 byte 24
  added    guardian: address at slot 1 byte 0
  added    lockBonusBps: uint16 at slot 52 byte 0
Safe to upgrade. Deployed values that stay in place: 8
```

The exit code is 0. Exit code 2 means that the check could not run, for example because a contract does not compile or solc is not installed. Treat it as a failure.

## Use it on your contracts

- Pass the directory of the sources you deployed, the directory of the sources you want to deploy, and the contract name. Set `SOLC_VERSION` in `storage-layout.mjs` to the version you deploy with.
- If your sources import through remappings, pass directories that also contain the libraries, and add `remappings: ['@lib/=lib/contracts/']` next to `outputSelection`. For in-memory sources, only the `remappings` inside `solcSettings` have an effect.
- Keep `compileSources` with `cacheEnabled: false`. `compileProject` and `compileContract` return `null` for `storageLayout`, and so does `compileSources` on a plain `Compiler` with the cache on.
- To copy the example out of this repository, change the `../../build/index.js` import in `storage-layout.mjs`.

## What it does not see

- A renamed variable is reported as `removed`, because a layout cannot tell a rename from new data in an old slot.
- solc's layout names an enum or a user-defined type, but not what is inside it. Reordered enum members pass.
- ERC-7201 namespaced storage is not in the layout. A contract that has nothing else exits with 2. In a contract that has both, only the ordinary variables are checked.

## Smoke check

```bash
node --test smoke.mjs
```

It compares both runs above with `expected/` and with this file, and checks the comparison rules one at a time.

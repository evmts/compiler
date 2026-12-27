# Compiler benchmarks

## Compiler benchmark timing

After building the native binding, run `node bench/run.mjs --json` for the
compiler suite. It times `compileSources` alone for both compilation cases.
AST workloads include validation and `sourceUnit()`. The harness checks
every warmup and sample after the operation returns, outside the timer.
Both compilation cases must match the uncached reference bytecode.
These timings exclude checks that older runs included, so rerun both
revisions with the same harness when comparing performance.

Run `node --test bench/workload.test.mjs` without native dependencies to
verify the timing boundary and result checks.

## Comparing the compiler bindings

Run the same API calls in one Node process against the historical Rust release
and the Zig ReleaseSafe package. Install solc 0.8.30 in the SVM cache and
use Zig 0.17.1, a current stable Rust toolchain and Node 22 or later.

```sh
node scripts/build-oracle.mjs
node scripts/build-native.mjs --production
node bench/bindings.mjs > paired.json
```

The harness checks every result against the Rust reference, alternates
which binding runs first and excludes setup and the final equality assertion.
It includes artifact reads, bytecode conversion and basic shape checks.
The Solidity cases turn off the metadata hash to compare executable bytes
even when virtual paths differ. Each workload has three warmups followed by
24 samples, or 80 for the warm paths and bytecode updates. Use
`--smoke` for correctness only.

## Apple M3 Max

[Raw nanoseconds and statistics](results/apple-m3-max.json) from macOS
arm64 with Node 26.5.0 and solc 0.8.30. Values below are milliseconds.
The two columns per binding show median and 95th percentile.

| Workload | Rust p50 | Rust p95 | Zig p50 | Zig p95 |
| --- | ---: | ---: | ---: | ---: |
| pair uncached | 21.623 | 22.528 | 21.289 | 21.958 |
| pair warm | 1.889 | 2.155 | 0.052 | 0.122 |
| 20 sources uncached | 44.015 | 47.097 | 42.749 | 46.427 |
| 20 sources warm | 6.332 | 6.792 | 0.255 | 0.404 |
| optimized uncached | 69.576 | 71.364 | 69.593 | 72.135 |
| optimized warm | 1.462 | 1.717 | 0.045 | 0.099 |
| diagnostics | 4.671 | 5.621 | 4.684 | 5.342 |
| Yul | 5.378 | 5.724 | 5.505 | 5.648 |
| AST import | 8.389 | 9.001 | 8.202 | 8.748 |
| stitch and validate | 24.058 | 25.355 | 24.163 | 26.923 |
| edges and validate | 28.451 | 31.344 | 19.307 | 21.022 |
| repeat validated compile | 0.169 | 0.186 | 0.010 | 0.015 |
| immutable bytecode 4KiB | 0.325 | 0.333 | 0.080 | 0.165 |

These figures describe one paired run on a shared machine. Cold runs
include startup of the same external solc and have similar timings.
The large warm difference applies to identical, consecutive hermetic builds
on a retained compiler. Rust checks its project disk cache. Zig compares the
entire serialized request in memory and shares a private snapshot on a hit.
Reopening a compiler, changing a source or resolving filesystem imports
does not get this speedup. The edge workload batches both snippets and
selector parsing in one solc process.

A [second paired run with persistent caching enabled](results/apple-m3-max-persistent.json)
measured warm medians of 0.155 ms against Rust's 4.849 ms for the two-file
case and 0.419 ms against 19.001 ms for 20 files. The cached cases exercise
a retained compiler after initial setup. They exclude the one-time executable
digest and disk lookup. Timings varied with load between runs. Compare the
two implementations within each paired run.

For native Zig library measurements, see the [probe instructions](../libs/compiler/zig/README.md#migration-and-verification).

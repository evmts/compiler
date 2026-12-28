# Native Tevm compiler

This module implements the standard JSON bridge in Zig 0.17.1. It has no
Cargo, Foundry, Node, or libc dependency. It runs trusted local solc and
Vyper executables. Native CI targets Linux x86-64 and local development
also covers macOS arm64. The first build fetches a hash-pinned Zig TOML
parser. Use `zig build --fetch` to populate dependencies before going offline.

## First compilation

From the repository root with solc 0.8.30 on PATH, run `zig build example`.
[The example](example.zig) compiles a Solidity contract and prints
`Answer has N bytes of deployed code`, where N is positive. If you see
`FileNotFound`, check `solc --version` in the same shell. On Linux x86-64,
`bash -e scripts/install-solc.sh` installs checksum-verified binaries in
`~/.svm`. Add a symlink named `solc` in a directory on PATH or pass an
absolute path in `Options.solc`. Vyper 0.4.3 is required for integration
tests. Compiler initialization never downloads or executes an installer.

Use the root package as a Zig dependency. Pass
`b.dependency("tevm_compiler", .{ .target = target, .optimize = optimize }).module("tevm_compiler")`
to your module's `addImport` under the name `tevm_compiler`.

```zig
var compiler = tevm.Compiler(.{ .cache_bytes = 0 }).init(allocator, io, .{});
defer compiler.deinit();
var out = try compiler.compileSources(.solidity, &.{
    .{ .path = "A.sol", .content = "contract A {}" },
    .{ .path = "B.sol", .content = "import './A.sol'; contract B is A {}" },
}, .{ .optimizer = .{ .enabled = true, .runs = 200 } });
defer out.deinit();
if (out.hasCompilerErrors()) return error.CompilationFailed;
const b = out.contract("B.sol", "B") orelse return error.MissingContract;
```

## API and ownership

- `Compiler(config)` specializes the backend and limits at compile time.
  Each instance has a single owner. Use separate instances for concurrent
  calls. The allocator, I/O implementation, option strings, environment and
  selected compiler executable must remain stable throughout its lifetime.
- `compileSource` uses a virtual filename. `compileSources` preserves the
  supplied names. `compileFiles` reads relative to the given directory
  and infers the language from .sol, .json (Solidity AST), .yul or .vy.
  Pass `.solidity_ast` with a serialized source unit to compile an AST.
- The default solc invocation disables filesystem imports. For older solc
  releases that reject the flag, the bridge retries with a private, empty
  working directory and removes it after the process exits. For versions before
  0.8.8 with explicit search paths, the bridge supplies missing imports
  from the configured directories as standard JSON sources. Supply the whole
  graph as a source map or explicitly opt in with `base_path` and optional
  `include_paths`. Vyper uses its own import rules. The bridge
  places `.vyi` inputs in the interfaces map and excludes those keys from
  the Vyper output selection. A directory argument
  does not sandbox filesystem access. Treat paths and executables as trusted.
- `Settings.json` replaces all typed settings, including output selection,
  with a complete backend settings object. Missing fields use compiler
  defaults. The typed options support optimizer, EVM version, IR pipeline,
  remappings, metadata hash and parse-only output. Project builds inherit
  remappings when the field is null. Use `.remappings = &.{}` to clear them.
  The default `.remapping_format = .foundry` normalizes directory slashes.
  Use `.remapping_format = .solc` for literal solc prefixes and targets.
  This applies to typed settings and the JSON form.
- Set `Options.solc_version` to the trusted compiler release to apply the
  Foundry 0.19.5 compatibility rules for supported EVM versions and optional
  settings. Node selects this from the installed version. Standalone Node compiler calls default
  to Prague capped by that release. Foundry profiles default to Paris
  with optimization enabled and 200 runs, matching foundry-config 0.2.0. AST helpers
  leave an omitted EVM target to solc. Yul drops Solidity
  remappings before encoding. Cache keys reflect the resulting input.
- Zig errors report invalid requests, I/O failures or malformed responses.
  Inspect `out.diagnostics` and `out.hasCompilerErrors()` for source failures.
  Contracts are identified by source and name. Missing fields and unlinked
  bytecode are optional. Read `contract.raw` and `out.raw` for the complete
  standard JSON data, including link references and backend-specific fields.
- Results own their data even after eviction or compiler destruction. Call
  `deinit` exactly once per result. Views expire with that result. For
  standalone bytecode, `fromBytes` borrows, `fromHex` allocates the returned
  bytes, and `toHex` allocates the returned string.
- A single exact request/response pair up to 16 MiB is memoized per instance.
  The key is the entire encoded request. Source order can affect hits.
  Filesystem imports, Vyper and unsuccessful compiles bypass admission.
  Use `clearCache` or recreate the instance after replacing an executable.
  Set `Options.cache_dir` with an absolute solc path for cross-instance reuse.
  This hashes the compiler binary once per instance, keys on the full standard
  JSON input, bounds entry size, checks for accidental corruption and publishes
  atomically. A cache read failure is a miss. A failed cache write keeps the
  successful result in memory and is retried on the next writable hit.
  Requested artifacts and build records still report publication failures.
  Clear old entries by removing this dedicated directory. Only use
  a trusted directory. For exact input capture, set `capture_input` and read
  `out.input`. The input and output byte limits
  bound serialized data. Use OS process isolation and resource limits when
  compiling untrusted inputs.

### Contract values

Use the returned value directly or derive an immutable copy with another
address, creation bytecode or deployed bytecode. Addresses have 20 bytes.
Replacement bytecode borrows caller memory. Every view borrows the original
result, while the serialized snapshot belongs to the caller.

```zig
const deployed = b.withAddress(@splat(0x11)).withCreationBytecode(null);
const snapshot = try deployed.toJson(allocator);
defer allocator.free(snapshot);
```

### Retaining a decoded snapshot

Call `compileWithMemo(language, sources, settings, token)` with the
`memo_token` from a previous result of this compiler. Pass null if you
have no snapshot. A null result means the caller can reuse the retained
snapshot. A new result owns all its data. The compiler checks exact request
bytes and a per-instance generation. Switching instances requires discarding
the token. Generation saturation disables reuse. JS callers get separate
wrappers with detached values whenever they read a mutable field.

## Migration and verification

Use `zig build node` for the Node-API module and JavaScript classes under
`zig-out/node`. Use `pnpm nx run compiler:post-build` for the package with
declarations. The native library is independent of Node. The optional
Node binding uses libc, N-API and a separate worker for release downloads.
It forwards PATH and HOME to compiler processes on Unix.

The JS package preserves the original npm name and defaults to Zig. The
in-memory cache is per compiler. The package also caches successful hermetic
requests on disk under `.tevm/cache/zig-v1`. Synthetic inline Solidity builds also write
their virtual source, a standard JSON snapshot under `.tevm/out/tevm-zig`
and an index if no cache file exists. They never consume historical Foundry cache files.
Use `noArtifacts: true` to suppress disk writes. Use `cacheEnabled: false` to
disable both cache layers. The Rust bridge is built separately for comparisons.
Remove the checkout's Zig output and local cache with `rm -rf zig-out .zig-cache zig-pkg`
when finished.

```sh
zig build test integration --summary all
zig build test -Dfilter="fuzz bytecode" --fuzz=10000
zig build test -Dfilter="fuzz standard JSON" --fuzz=10000
zig build test -Dfilter="fuzz control flow" --fuzz=10000
zig build test -Dfilter="fuzz memo" --fuzz=10000
zig build test -Dfilter="fuzz compiler responses" --fuzz=10000
zig build test -Dfilter="fuzz skip patterns" --fuzz=10000
zig build test -Dfilter="fuzz import scanner" --fuzz=10000
bash scripts/verify.sh
```

The last command needs Z3, Python 3 and Lean 4.35.0 via elan. Lean models
cache validity for fixed deterministic backends, exact key equality and
admission bounds. It also proves exact file comparison for arbitrary read
boundaries. For importers under the project root, the remapping model
shows that removing shadowed global rules preserves the winning match.
It assumes project-relative prefixes and the original order for tie breaking.
The separate import alias model assumes one alias for each observed importer
and spelling. It proves that the exact alias beats earlier configured rules
and that a shorter matching alias cannot change the selected target.
The named-selection model checks worklist expansion and the final inventory
projection given a complete import graph and a closed, reachable visited set.
An exhaustive Zig test compares every three-unit graph and entry point
with Floyd-Warshall reachability, including callback intermediaries.
Z3 checks selected artifact restoration after a cache hit,
preservation of unrelated files, 64-bit capacity arithmetic and ASCII nibble
conversion. These models cover selected properties. File digests detect
changes that require review. Neither establishes equivalence of the entire
program to its model.

For cross-language checks, build the Rust release binding from this checkout
and install solc 0.8.30 in its SVM cache. Point `TEVM_SOLC` to that same
binary. In CI the existing Rust debug build serves as the correctness oracle.
Use a release build for timing.

```sh
node scripts/build-oracle.mjs
zig build probe -Doptimize=ReleaseFast
TEVM_SOLC="$HOME/.svm/0.8.30/solc-0.8.30" node bench/compare.mjs --differential
TEVM_SOLC="$HOME/.svm/0.8.30/solc-0.8.30" node bench/compare.mjs > timings.json
```

The comparison checks ABIs, full creation and deployed bytecode with metadata
hashing off, and error messages. Each of five workloads runs uncached and
warm in four alternating batches, with three warmups per batch and 24 or 100
timed samples. Output includes raw nanoseconds and millisecond p50, p95, p99
and IQR. The timer excludes startup of the harness, correctness checks and
snapshot conversion. It includes the Rust N-API call or the direct Zig API
call. Rust uses project caching and Zig uses an in-memory memo. These timings
measure the two caller paths, including different cache and binding costs.
Use `--smoke` only to check that the harness works.

## Solidity ASTs

Targets receive semantic analysis. Fragments use parse-only mode to allow references to the target.
Pass the same compiler through the sequence to keep solc selection fixed.

```zig
var ast = try tevm.Ast.fromSource(&compiler, "contract A { uint private x; }");
defer ast.deinit();
try ast.injectShadow(&compiler, "function read() external view returns(uint) { return x; }", .{});
try ast.injectShadowAtEdges(&compiler, "read()", .{
    .before = &.{"uint saved = x;"},
    .after = &.{"require(x == saved);"},
});
var result = try ast.compileAndValidate(&compiler, .{});
defer result.deinit();
if (result.hasCompilerErrors()) return error.CompilationFailed;
```

`compileAndValidate` runs solc once, retains resolved types on success and
returns independently owned diagnostics and contracts. Failed compilation
leaves the original tree unchanged. Use `validate` if you only need types.

Use `fromJson` for a serialized SourceUnit and `injectShadowAst` for a
pre-parsed unit containing a contract named `__AstFragment`. Shadow
operations target the last contract unless `.contract` is provided.
The default `.safe` strategy appends declarations and leaves collisions
for solc to diagnose. With `.strategy = .replace`, matching functions
use canonical syntax signatures, so replacing `get(uint)` preserves
`get(address)`. Replacement and internal selectors distinguish `address`
from `address payable`. An exact Solidity signature takes precedence. An ABI-style
`address` selector can also match external `address payable` parameters. Event overloads match by parameter type, ignoring parameter names and
`indexed`. A single event and other named declarations match on kind and name.

Edge instrumentation inserts hooks on entry, immediately before explicit
returns and at fallthrough. Entry snippets are included when looking for
returns. For compatibility with the original AST shape a final hook is
present even after an unconditional return. Each copy that declares a
local gets a separate scope. Selectors can be bare names, signatures,
or special declarations such as `constructor(uint)`, `receive()` and
`fallback()`. Inline assembly in the target body is rejected.
A hook runs before the return expression is evaluated. Reverts and external
failures have no exit hook. Use a full signature for overloaded functions.
`exposeInternalVariables` and `exposeInternalFunctions` accept an optional
contract name or null for the entire unit.

Edits are transactional. A failed edit preserves the previous tree.
Successful edits invalidate borrowed `sourceUnit()` views. Use `toJson` for
an independent snapshot. The maximum supported JSON depth is 160. Run
`compile` for diagnostics or `validate` to replace the tree with solc's
resolved AST. These are separate from structural edit checks.

## Projects and solc versions

```zig
var project = try tevm.Project.open(allocator, io, root, .foundry);
defer project.deinit();
var output = try project.compileContract(&compiler, "Counter", .{});
defer output.deinit();
if (output.hasCompilerErrors()) return error.CompilationFailed;
```

Choose `.foundry`, `.hardhat` or `.synthetic` explicitly. Inspect
`project.paths` for canonical roots and resolved directories. The Foundry
adapter combines settings in forge's order: the global
`~/.foundry/foundry.toml`, the project file and the file it `extends`,
`[profile.default]`, the profile named by `FOUNDRY_PROFILE`, then
`FOUNDRY_*` and `DAPP_*` variables. `FOUNDRY_CONFIG` replaces the project
file. Use `Project.openWith` to pass the home directory and variables from
Zig. JavaScript passes its own. The adapter reads paths, version, optimizer
and its details, EVM version, via-IR, libraries, metadata, revert strings,
model checker, remappings and `skip`. Files that match `skip` stay out of
`compileProject`, but another file can import them and `compileContract`
can select them. Two defaults follow foundry-config 0.2.0 and not current
forge releases: the optimizer runs, and the EVM version is Paris. Each
build uses one compiler version, so `compilation_restrictions` and
`additional_compiler_profiles` have no effect. Omitted paths use Foundry's directory detection
for `src` or `contracts`, `out` or `artifacts`, and installed library roots.
Explicit TOML paths take precedence. Source links are followed within the
project and configured roots. For Foundry and Hardhat, a package symlink
in a library root (including `node_modules/@scope/pkg`) can point to a
workspace checkout. Imports through that package must resolve inside the
package or an explicitly permitted root. This does not add the workspace
to solc's allowed paths. Remappings match the output of `forge remappings` 1.5.1. The first
rule for a prefix and context wins, in this order: `FOUNDRY_REMAPPINGS`,
remappings.txt, foundry.toml, the configuration of each library, and
packages found in the library roots, including nested ones. A library with
an invalid configuration contributes only the packages found in it. A TOML solc
path is ignored. Select a trusted executable explicitly. The Hardhat adapter reads compiler settings
from the newest external build-info JSON with deterministic filename tie breaking.
If the record is unreadable, larger than 128 MiB, or malformed, the compiler
uses the supplied options and defaults.
For direct Node compilations, a file-specific output selection inferred from a
previous build applies only if it names a current input. Wildcards and explicit
caller selections still apply.
JavaScript configuration is never executed. Reopen after a settings change.
Source files are reread in sorted order on each call. Project source units
normally use root-relative names in standard JSON and build records.
Absolute library and output settings follow the resolved source names. If a disk
import introduces an additional name for a configured file, the compiler uses
the returned source graph to retry the request once with the missing settings.
If solc cannot load an absolute import, the resolver supplies that file under
its exact name only when its canonical path is within the project, search
roots or explicitly allowed paths. In-memory sources retain their original keys. JavaScript maps project artifacts
back to their absolute paths. Use `compileProject`
for all Solidity sources, including the test and script trees in both Foundry and Hardhat. A contract name must be unique.
A project build first reads the import directives of its sources, resolves
them with the project's remappings and search paths, and supplies every file
to one solc run without filesystem access. Both caches can keep such a build.
The scanner declines text that solc rejects or that releases read differently.
solc then discovers the imports, as it does for an import that is missing,
ambiguous or absolute. `compileContract` supplies only the file that declares
the contract and its transitive imports.
Imported contracts can be selected directly. The search follows import
directives from project sources and skips unreferenced library files.
It narrows `output.contracts` and keeps the complete backend response for
that graph in `output.raw`. The result owns `selected_source` even if the
requested output includes only the AST. This makes an empty contract list
distinguishable from a missing declaration.

To publish a successful output, call
`project.writeArtifacts(allocator, io, output)`. Enable `capture_input` in
the compiler options to also use
`project.writeBuildInfo(allocator, io, "0.8.30", output)`. Pass the actual
compiler version. When recording a build, the resolver adds callback-loaded dependencies
to the standard JSON input and recompiles. The record can then be replayed
without the project directory. This costs an additional compiler invocation
only when dependencies were absent from the supplied input. Both operations
publish files atomically in the project's
artifact and build-info directories. You can call them on cache hits.
Identical files retain their timestamps. Use `Project.virtualSourcePath` and
`writeVirtualArtifacts` for inline Solidity in synthetic workspaces.

Per-call settings take precedence over project defaults. An explicit
project version must match the executable. If the import scanner declines a
project, solc resolves the missing imports with
project-specific base, library and allowed paths. This also applies to
inline Solidity on the Foundry and Hardhat Node compilers. solc cannot receive
an allowed path that contains a comma, so the project supplies the imported
files from such a path itself. Search paths are deduplicated after canonicalization. If explicitly supplied disk files
span projects, the Node binding keeps all their canonical names absolute.
The same applies to project inventories with external sources and disk
requests with absolute import prefixes. The resolver also keeps absolute names
when a root context must distinguish local sources from allowed external imports.
On solc 0.7.3 and later a parsing pass discovers import directives for
absolute graphs, Windows drive paths and recovery of absolute imports. After
applying the configured remappings, the resolver gives bare local imports and
relative imports of the same file one identity. Aliases are scoped to the
importing file. Missing, ambiguous and include-only imports retain solc's
search behavior. Older compilers have no parsing mode and retain standard
solc import names. An absolute path literal in their supplied sources still
maps to the project unit for that file. From solc 0.6.9, so does one in a file
that solc first requests during a build.
Project-relative contexts, library addresses and output selections continue
to apply to the corresponding local units. On Windows, the disk resolver
encodes a drive prefix such as `C:/` as `/@drive/C/` in absolute standard
JSON units and remapping rules. This keeps the drive colon distinct from
solc's context delimiter. File operations and the Node artifact paths
use the original drive. From solc 0.6.9, the same rules apply to files that
solc first requests during a build. Without a project layout, `compileFiles` sends plain drive
names. solc then splits a remapping at its first colon, so only the target of
a remapping can name a drive. Set `slashPaths: false` for Windows separators.
Raw output always uses file paths for contract and source keys. As with
Foundry 0.19.5, `compileFiles` also uses them for link references, library
placeholders, storage layouts and AST paths, whereas project builds keep the
root-relative source unit names there. Text that solc generates (metadata,
IR, assembly and formatted diagnostics) keeps the root-relative names in both.
The metadata hash in the bytecode then does not depend on the project's location.
An absolute import of a file in the project resolves to its root-relative unit,
even if the request does not supply the file or a remapping produced the absolute
name. A bare name that solc finds on an include path stays a separate unit. Disk builds with relative
unit names translate project contexts into the same relative coordinates.
Following Foundry 0.19.5, directory remappings gain trailing slashes,
while `.sol` filenames match exactly. A context takes precedence over a
global prefix, including when the context is the project root. Prefix
length decides between rules with the same context. This requires trusted
project configuration. Such results bypass the memory cache.

For Vyper, the Node compiler supplies project library directories as search
roots for `.vy` modules and `.vyi` interfaces. `libraryPaths` replaces those
roots for that request. An empty list clears them. Explicit `searchPaths` in
`vyperSettings` and `includePaths` still apply. In-memory Vyper inputs keep
the virtual root when search, include or library directories are added. Nested Solidity
output selections drop unsupported source maps and link and immutable
references. Native Vyper output lists pass through unchanged.

Use `Solc.isInstalled(allocator, io, svm_root, "0.8.30")` to check a trusted
SVM directory. `Solc.install` takes the same arguments. It downloads a missing
stable release over HTTPS, verifies its SHA-256 against the release manifest,
and publishes it without overwriting existing executables. For Linux ARM64
before 0.8.31 and Apple Silicon 0.8.5 through 0.8.24, it uses the same
pinned native build archives as svm-rs 0.5.22. Older macOS versions of
solc may require Rosetta on Apple Silicon. Newer ARM64 releases use the
official Solidity manifest. For historical Windows ZIP releases, only
solc and the runtime libraries are installed. Reinstalling can repair
a ZIP cached as an executable if it exactly matches the verified download.
Existing executables are trusted. `Solc.executable` returns the default install path. For existing
installations, `Solc.resolveExecutable(allocator, io, svm_root, version)`
also checks the suffixless Windows path used by svm-rs. Both return a
caller-owned path to pass to `Options.solc`. Retain the path until compiler
destruction. Builds never perform implicit installs.

`Solc.installThrough` also takes an HTTP proxy, a bypass list and PEM root
certificates to trust besides the system store. Validate those certificates
first, because Zig's parser panics on a malformed one. The Node installer reads the
proxy from `HTTPS_PROXY` or `ALL_PROXY`, and the bypass list from `NO_PROXY`. It
also accepts the lowercase names, but prefers the uppercase ones. A proxy URL can
contain a user and password. SOCKS proxies and proxies that need TLS themselves
are not supported. The Node installer trusts Node's default certificates and
those in `SSL_CERT_FILE` and `SSL_CERT_DIR`, so it also works in images without
a system store. It skips malformed certificates.

const std = @import("std");
const tevm = @import("tevm_compiler");
const Compiler = tevm.Compiler(.{});
const t = std.testing;
const contract =
    \\// SPDX-License-Identifier: MIT
    \\pragma solidity ^0.8.20;
    \\contract Counter { function value() external pure returns(uint256) { return 42; } }
;

fn expectSuccess(out: tevm.Output) !void {
    if (out.hasCompilerErrors()) {
        for (out.diagnostics) |d| std.debug.print("{s}\n", .{d.formatted_message orelse d.message});
        return error.CompilationFailed;
    }
}

test "Solidity source and AST yield identical runtime code" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    const settings: tevm.Settings = .{ .metadata_hash = .none };
    var out = try compiler.compileSource(.solidity, contract, settings);
    defer out.deinit();
    try expectSuccess(out);
    const path = tevm.Language.solidity.virtualName();
    const original = out.contract(path, "Counter").?;
    try t.expect(original.creation_bytecode.?.bytes.len > 0);
    try t.expect(original.abi.?.array.items.len == 1);
    const ast = try std.json.Stringify.valueAlloc(t.allocator, out.ast(path).?, .{});
    defer t.allocator.free(ast);
    var compiled = try compiler.compileSource(.solidity_ast, ast, settings);
    defer compiled.deinit();
    try expectSuccess(compiled);
    try t.expectEqualSlices(u8, original.deployed_bytecode.?.bytes, compiled.contract(path, "Counter").?.deployed_bytecode.?.bytes);
}

test "diagnostics are data, failed compilation does not overwrite successful memo" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var ok = try compiler.compileSource(.solidity, contract, .{});
    defer ok.deinit();
    try expectSuccess(ok);
    var broken = try compiler.compileSource(.solidity, "contract {", .{});
    defer broken.deinit();
    try t.expect(broken.hasCompilerErrors());
    try t.expect(broken.diagnostics[0].message.len > 0);
    var hit = try compiler.compileSource(.solidity, contract, .{});
    defer hit.deinit();
    try t.expect(hit.cache_hit);
    compiler.clearCache();
    try t.expectEqualSlices(u8, ok.contracts[0].creation_bytecode.?.bytes, hit.contracts[0].creation_bytecode.?.bytes);
}

test "local import resolution uses supplied source map and isolates optimizer overrides" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    const sources = [_]tevm.Source{
        .{ .path = "a.sol", .content = contract },
        .{ .path = "b.sol", .content = "import './a.sol'; contract Derived is Counter {}" },
    };
    var out = try compiler.compileSources(.solidity, &sources, .{});
    defer out.deinit();
    try expectSuccess(out);
    try t.expect(out.contract("b.sol", "Derived") != null);
    var optimized = try compiler.compileSources(.solidity, &sources, .{ .optimizer = .{ .enabled = true } });
    defer optimized.deinit();
    try expectSuccess(optimized);
    try t.expect(!optimized.cache_hit);
    try t.expect(!std.mem.eql(u8, out.contracts[0].creation_bytecode.?.bytes, optimized.contracts[0].creation_bytecode.?.bytes));
}

test "Yul and Vyper use the appropriate backend, source path and bytecode format" {
    var compiler = tevm.Compiler(.{ .cache_bytes = 0 }).init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var yul = try compiler.compileSource(.yul,
        \\object "Echo" { code { mstore(0, 42) return(0, 32) } }
    , .{});
    defer yul.deinit();
    try expectSuccess(yul);
    try t.expect(yul.contract("__VIRTUAL__.yul", "Echo").?.creation_bytecode.?.bytes.len > 0);
    var vyper = try compiler.compileSources(.vyper, &.{.{
        .path = "Counter.vy",
        .content = "@external\ndef value() -> uint256:\n    return 42\n",
    }}, .{});
    defer vyper.deinit();
    try expectSuccess(vyper);
    try t.expect(vyper.contract("Counter.vy", "Counter").?.deployed_bytecode.?.bytes.len > 0);
}

test "file input and parse-only output" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    try tmp.dir.writeFile(t.io, .{ .sub_path = "Counter.sol", .data = contract });
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var out = try compiler.compileFiles(tmp.dir, &.{"Counter.sol"}, .{ .parse_only = true });
    defer out.deinit();
    try expectSuccess(out);
    try t.expect(out.ast("Counter.sol") != null);
    try t.expectEqual(0, out.contracts.len);
    try t.expectError(error.MixedLanguages, compiler.compileFiles(tmp.dir, &.{ "Counter.sol", "other.vy" }, .{}));
}

test "large stdin and output limits exercise pipe cleanup" {
    var compiler = tevm.Compiler(.{ .max_output_bytes = 32 }).init(t.allocator, t.io, .{});
    defer compiler.deinit();
    const big = try t.allocator.alloc(u8, 512 * 1024);
    defer t.allocator.free(big);
    @memset(big, ' ');
    @memcpy(big[0..contract.len], contract);
    try t.expectError(error.StreamTooLong, compiler.compileSource(.solidity, big, .{}));
}

const overloaded =
    \\// SPDX-License-Identifier: MIT
    \\pragma solidity ^0.8.20;
    \\contract A {
    \\    uint private count;
    \\    function get(uint x) external view returns(uint) { if (x > 0) return x; return count; }
    \\    function get(address x) external pure returns(address) { return x; }
    \\    function secret() internal view returns(uint) { return count; }
    \\}
;

test "safe append, alias-aware replacement, visibility and revalidation preserve both overloads" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var ast = try tevm.Ast.fromSource(&compiler, overloaded);
    defer ast.deinit();
    try ast.injectShadow(&compiler, "function added() external pure returns (uint) { return 9; }", .{});
    const replacement = "function get(uint256 n) external pure returns(uint256) { return n + 1; }";
    try ast.injectShadow(&compiler, replacement, .{ .strategy = .replace, .contract = "A" });
    try ast.exposeInternalVariables("A");
    try ast.exposeInternalFunctions(null);
    try ast.validate(&compiler);
    var out = try ast.compile(&compiler, .{});
    defer out.deinit();
    try expectSuccess(out);
    const methods = out.contracts[0].raw.object.get("evm").?.object.get("methodIdentifiers").?.object;
    try t.expectEqual(5, methods.count());
    for ([_][]const u8{ "get(address)", "get(uint256)", "count()", "secret()", "added()" }) |key| {
        try t.expect(methods.contains(key));
    }
    // Safe never silently replaces an existing function, so solc reports
    // the duplicate and failed validation leaves the pending edit in place.
    try ast.injectShadow(&compiler, replacement, .{});
    const before = try ast.toJson(t.allocator);
    defer t.allocator.free(before);
    try t.expectError(error.InvalidSolidity, ast.validate(&compiler));
    const after = try ast.toJson(t.allocator);
    defer t.allocator.free(after);
    try t.expectEqualStrings(before, after);
}

test "overloaded hooks cover both early exits and fallthrough without editing siblings" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var ast = try tevm.Ast.fromSource(&compiler, overloaded);
    defer ast.deinit();
    const hooks: tevm.Ast.Hooks = .{ .before = &.{"uint old = count;"}, .after = &.{"require(count == old);"} };
    try t.expectError(error.AmbiguousFunction, ast.injectShadowAtEdges(&compiler, "get", hooks));
    try t.expectError(error.FunctionNotFound, ast.injectShadowAtEdges(&compiler, "get(bool)", hooks));
    try ast.injectShadowAtEdges(&compiler, "get(uint256)", hooks);
    const text = try ast.toJson(t.allocator);
    defer t.allocator.free(text);
    try t.expectEqual(3, std.mem.count(u8, text, "\"name\":\"require\""));
    try ast.validate(&compiler);
}

test "control flow, explicit returns and inline assembly rejection" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var ast = try tevm.Ast.fromSource(&compiler,
        \\contract A {
        \\    function query() external pure returns (uint) { return 1; }
        \\    function branch(uint x) external view returns(uint) {
        \\        if (x == 1) { unchecked { return x; } }
        \\        while (x == 2) return x;
        \\        for (; x == 3;) return x;
        \\        do if (x == 4) return x; while (false);
        \\        try this.query() returns (uint y) { return y; } catch { return 0; }
        \\    }
        \\    function low() external pure { if (true) { assembly { stop() } } }
        \\}
    );
    defer ast.deinit();
    const hooks: tevm.Ast.Hooks = .{ .after = &.{ "assert(true);", "require(true);" } };
    try t.expectError(error.InlineAssembly, ast.injectShadowAtEdges(&compiler, "low", hooks));
    try ast.injectShadowAtEdges(&compiler, "branch", hooks);
    const json = try ast.toJson(t.allocator);
    defer t.allocator.free(json);
    try t.expectEqual(7, std.mem.count(u8, json, "\"name\":\"require\""));
    try t.expectEqual(7, std.mem.count(u8, json, "\"name\":\"assert\""));
    try ast.validate(&compiler);
}

fn tmpPath(tmp: *std.testing.TmpDir) ![]u8 {
    var buf: [std.Io.Dir.max_path_bytes]u8 = undefined;
    const len = try tmp.dir.realPath(t.io, &buf);
    return t.allocator.dupe(u8, buf[0..len]);
}

const SkipAtom = enum { a, b, @"?", @"*", @"[!a]", @"{a,bb}" };

// Try every partition of the path between atoms. The fixed "src/" and
// ".sol" anchors are outside this model, so basename shortcuts cannot match.
fn matchesAtoms(atoms: []const SkipAtom, path: []const u8) bool {
    if (atoms.len == 0) return path.len == 0;
    const rest = atoms[1..];
    switch (atoms[0]) {
        .@"*" => {
            for (0..path.len + 1) |cut| {
                if (matchesAtoms(rest, path[cut..])) return true;
            }
            return false;
        },
        .@"{a,bb}" => return (std.mem.startsWith(u8, path, "a") and matchesAtoms(rest, path[1..])) or
            (std.mem.startsWith(u8, path, "bb") and matchesAtoms(rest, path[2..])),
        .@"?" => return path.len > 0 and matchesAtoms(rest, path[1..]),
        .@"[!a]" => return path.len > 0 and path[0] != 'a' and matchesAtoms(rest, path[1..]),
        .a, .b => return path.len > 0 and path[0] == @tagName(atoms[0])[0] and matchesAtoms(rest, path[1..]),
    }
}

fn checkSkipPattern(a: std.mem.Allocator, atoms: []const SkipAtom, pattern: []const u8, deep: bool) !usize {
    const dirs = [_][]const u8{ "", "a/", "b/", "a/a/", "a/b/", "b/a/", "b/b/" };
    const stems = [_][]const u8{ "a", "b", "aa", "ab", "ba", "bb", "aaa", "aab", "aba", "abb", "baa", "bab", "bba", "bbb" };
    var checked: usize = 0;
    for (dirs) |dir| {
        for (stems) |stem| {
            const path = try std.mem.concat(a, u8, &.{ dir, stem });
            const file = try std.mem.concat(a, u8, &.{ "src/", path, ".sol" });
            // A leading **/ may consume zero or more complete directories.
            var expected = matchesAtoms(atoms, path);
            if (deep) {
                for (dir, 0..) |c, i| {
                    if (c == '/') expected = expected or matchesAtoms(atoms, path[i + 1 ..]);
                }
            }
            errdefer std.debug.print("pattern {s}, file {s}\n", .{ pattern, file });
            try t.expectEqual(expected, try tevm.Foundry.skips(a, &.{pattern}, file));
            checked += 1;
        }
    }
    return checked;
}

test "Foundry skip globs agree with exhaustive path partitions" {
    const alphabet = std.meta.tags(SkipAtom);
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var checked: usize = 0;
    var atoms: [3]SkipAtom = undefined;
    for (1..atoms.len + 1) |len| {
        for (0..std.math.pow(usize, alphabet.len, len)) |word| {
            var index = word;
            var parts: [atoms.len][]const u8 = undefined;
            for (atoms[0..len], parts[0..len]) |*atom, *part| {
                atom.* = alphabet[index % alphabet.len];
                part.* = @tagName(atom.*);
                index /= alphabet.len;
            }
            for ([_]bool{ false, true }) |deep| {
                _ = arena.reset(.retain_capacity);
                const body = try std.mem.concat(a, u8, parts[0..len]);
                const pattern = try std.mem.concat(a, u8, &.{ "src/", if (deep) "**/" else "", body, ".sol" });
                checked += try checkSkipPattern(a, atoms[0..len], pattern, deep);
            }
        }
    }
    try t.expectEqual(50_568, checked); // (6 + 36 + 216) × 2 × 7 × 14
}

test "Foundry skip lists take the union of basename, absolute and relative matches" {
    const rules = [_][]const u8{ "Mock", "*/vendor/**", "./**/*.t.sol" };
    // Bit i records whether rules[i] should match. Include a directory named
    // Mock and a directory ending in vendor to distinguish partial matches.
    const files = [_]struct { []const u8, usize }{
        .{ "myvendor/Mock/Vault.sol", 0b000 },
        .{ "src/SomeMockVault.sol", 0b001 },
        .{ "vendor/Vault.sol", 0b010 },
        .{ "vendor/MockVault.sol", 0b011 },
        .{ "Vault.t.sol", 0b100 },
        .{ "test/MockVault.t.sol", 0b101 },
        .{ "vendor/test/Vault.t.sol", 0b110 },
        .{ "lib/vendor/MockVault.t.sol", 0b111 },
    };
    for (0..1 << rules.len) |mask| {
        var selected: [rules.len][]const u8 = undefined;
        var count: usize = 0;
        for (rules, 0..) |rule, i| {
            if (mask & (@as(usize, 1) << @intCast(i)) == 0) continue;
            selected[count] = rule;
            count += 1;
        }
        for (files) |case| {
            errdefer std.debug.print("rules {b}, file {s}\n", .{ mask, case[0] });
            try t.expectEqual(mask & case[1] != 0, try tevm.Foundry.skips(t.allocator, selected[0..count], case[0]));
        }
    }
}

test "Foundry skip globstar respects directory boundaries across a bitset word" {
    const bits = @bitSizeOf(usize);
    const padding: [bits]u8 = @splat('x');
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // Put the **/ state immediately before, on and after a word boundary.
    for ([_]usize{ bits - 1, bits, bits + 1 }) |position| {
        const dir = try std.mem.concat(a, u8, &.{ "src/", padding[0 .. position - "src/".len - 1], "/" });
        const rule = try std.mem.concat(a, u8, &.{ "./", dir, "**/{A,B[0-2]}.sol" });
        for ([_]struct { []const u8, bool }{
            .{ "A.sol", true },
            .{ "B0.sol", true },
            .{ "x/y/B2.sol", true },
            .{ "x/y/B3.sol", false },
            .{ "x/y/BA.sol", false },
            .{ "x/y/A.sol.bak", false },
        }) |case| {
            const file = try std.mem.concat(a, u8, &.{ dir, case[0] });
            errdefer std.debug.print("pattern {s}, file {s}\n", .{ rule, file });
            try t.expectEqual(case[1], try tevm.Foundry.skips(a, &.{rule}, file));
        }
    }
}

test "Foundry project layout, typed TOML, version pins and override isolation" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmpPath(&tmp);
    defer t.allocator.free(root);
    try tmp.dir.createDirPath(t.io, "sources/nested");
    try tmp.dir.writeFile(t.io, .{ .sub_path = "foundry.toml", .data =
        \\[profile.default]
        \\src = "sources"
        \\out = "custom-out"
        \\solc_version = "0.8.30"
        \\libs = [
        \\  "lib", "vendor",
        \\]
        \\optimizer = true
        \\optimizer_runs = 500
        \\[profile.default.evm]
        \\version = "shanghai"
    });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "sources/nested/Counter.sol", .data = contract });
    var project = try tevm.Project.open(t.allocator, t.io, root, .foundry);
    defer project.deinit();
    try t.expectEqual(2, project.paths.libraries.len);
    try t.expectEqualStrings("custom-out", std.fs.path.basename(project.paths.artifacts));
    try t.expectEqualStrings("shanghai", project.settings.evm_version.?);
    try t.expectEqual(500, project.settings.optimizer.?.runs);
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var optimized = try project.compileContract(&compiler, "Counter", .{});
    defer optimized.deinit();
    try expectSuccess(optimized);
    var unoptimized = try project.compileContract(&compiler, "Counter", .{ .optimizer = .{ .enabled = false } });
    defer unoptimized.deinit();
    try expectSuccess(unoptimized);
    try t.expect(!std.mem.eql(u8, optimized.contracts[0].creation_bytecode.?.bytes, unoptimized.contracts[0].creation_bytecode.?.bytes));
    try t.expect(project.settings.optimizer.?.enabled);
    try t.expectError(error.ContractNotFound, project.compileContract(&compiler, "Missing", .{}));
    project.solc_version = "0.8.29";
    try t.expectError(error.CompilerVersionMismatch, project.compileProject(&compiler, .{}));
}

test "Hardhat reads build-info without executing config, compiles imports and observes changes" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmpPath(&tmp);
    defer t.allocator.free(root);
    try tmp.dir.createDirPath(t.io, "contracts");
    try tmp.dir.createDirPath(t.io, "artifacts/build-info");
    try tmp.dir.writeFile(t.io, .{ .sub_path = "artifacts/build-info/artifact.json", .data =
        \\{"solcVersion":"0.8.30","input":{"settings":{"optimizer":{"enabled":true,"runs":600,"details":{"cse":false}},"evmVersion":"cancun","metadata":{"bytecodeHash":"none"}}}}
    });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "contracts/Base.sol", .data = contract });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "contracts/B.sol", .data = "import './Base.sol'; contract B is Counter {}" });
    var project = try tevm.Project.open(t.allocator, t.io, root, .hardhat);
    defer project.deinit();
    try t.expectEqual(600, project.settings.optimizer.?.runs);
    var compiler = Compiler.init(t.allocator, t.io, .{ .capture_input = true });
    defer compiler.deinit();
    var first = try project.compileProject(&compiler, .{});
    defer first.deinit();
    try expectSuccess(first);
    try t.expectEqual(2, first.contracts.len);
    try t.expect(std.mem.find(u8, first.input.?, "\"bytecodeHash\":\"none\"") != null);
    try t.expect(std.mem.find(u8, first.input.?, "\"cse\":false") != null);
    var b = try project.compileContract(&compiler, "B", .{});
    defer b.deinit();
    try t.expect(b.cache_hit);
    try t.expectEqual(1, b.contracts.len);
    try tmp.dir.writeFile(t.io, .{ .sub_path = "contracts/Base.sol", .data = "contract Counter { uint public x; }" });
    var changed = try project.compileContract(&compiler, "B", .{});
    defer changed.deinit();
    try expectSuccess(changed);
    try t.expect(!changed.cache_hit);
    try t.expect(!std.mem.eql(u8, b.contracts[0].deployed_bytecode.?.bytes, changed.contracts[0].deployed_bytecode.?.bytes));
}

test "synthetic project skips generated directories, sorts paths and rejects ambiguous contracts" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmpPath(&tmp);
    defer t.allocator.free(root);
    try tmp.dir.createDirPath(t.io, ".tevm/out");
    try tmp.dir.createDirPath(t.io, "node_modules");
    for ([_][]const u8{ "Z.sol", ".tevm/out/A.sol", "node_modules/B.sol", "A.sol" }) |sub| {
        try tmp.dir.writeFile(t.io, .{ .sub_path = sub, .data = contract });
    }
    var p = try tevm.Project.open(t.allocator, t.io, root, .synthetic);
    defer p.deinit();
    const files = try p.sourceFiles(t.allocator, t.io, .solidity);
    defer {
        for (files) |item| t.allocator.free(item);
        t.allocator.free(files);
    }
    try t.expectEqual(2, files.len);
    try t.expectEqualStrings("A.sol", std.fs.path.basename(files[0]));
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    try t.expectError(error.AmbiguousContract, p.compileContract(&compiler, "Counter", .{}));
}

test "remapped external libraries are always read from disk after a dependency changes" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmpPath(&tmp);
    defer t.allocator.free(root);
    try tmp.dir.createDirPath(t.io, "src");
    try tmp.dir.createDirPath(t.io, "lib/base");
    try tmp.dir.writeFile(t.io, .{ .sub_path = "remappings.txt", .data = "# imported dependency\n@dep/=lib/base/\n" });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "src/Derived.sol", .data = "import '@dep/Base.sol'; contract Derived is Counter {}" });
    try tmp.dir.writeFile(t.io, .{ .sub_path = "lib/base/Base.sol", .data = contract });
    var p = try tevm.Project.open(t.allocator, t.io, root, .foundry);
    defer p.deinit();
    var c = Compiler.init(t.allocator, t.io, .{});
    defer c.deinit();
    var before = try p.compileContract(&c, "Derived", .{ .metadata_hash = .none });
    defer before.deinit();
    try expectSuccess(before);
    // Clearing the remapping for one call must neither hit the previous
    // request nor change the project defaults for the next call.
    var cleared = try p.compileContract(&c, "Derived", .{ .remappings = &.{}, .metadata_hash = .none });
    defer cleared.deinit();
    try t.expect(cleared.hasCompilerErrors());
    try t.expect(!cleared.cache_hit);
    try tmp.dir.writeFile(t.io, .{ .sub_path = "lib/base/Base.sol", .data = "contract Counter { uint public changed; }" });
    var after = try p.compileContract(&c, "Derived", .{ .metadata_hash = .none });
    defer after.deinit();
    try expectSuccess(after);
    try t.expect(!after.cache_hit);
    try t.expect(!std.mem.eql(u8, before.contracts[0].deployed_bytecode.?.bytes, after.contracts[0].deployed_bytecode.?.bytes));
}

test "constructor visibility survives target analysis and fragment injection" {
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var ast = try tevm.Ast.fromSource(&compiler, "contract C { uint counter; constructor() { counter = 1; } }");
    defer ast.deinit();
    try ast.injectShadowAtEdges(&compiler, "constructor", .{ .after = &.{"counter += 1;"} });
    var output = try ast.compile(&compiler, .{});
    defer output.deinit();
    try expectSuccess(output);
    try t.expect(output.contracts[0].creation_bytecode.?.bytes.len != 0);
}

test "validated output, typed contract and native build records have independent lifetimes" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    var path: [std.Io.Dir.max_path_bytes]u8 = undefined;
    const root = path[0..try tmp.dir.realPath(t.io, &path)];
    var project = try tevm.Project.open(t.allocator, t.io, root, .synthetic);
    defer project.deinit();
    var compiler = Compiler.init(t.allocator, t.io, .{ .capture_input = true });
    defer compiler.deinit();
    var ast = try tevm.Ast.fromSource(&compiler, contract);
    defer ast.deinit();
    try ast.injectShadow(&compiler, "function second() external pure returns(uint) { return 2; }", .{});
    {
        var out = try ast.compileAndValidate(&compiler, .{});
        defer out.deinit();
        try expectSuccess(out);
        try project.writeBuildInfo(t.allocator, t.io, "0.8.30", out);
        try project.writeArtifacts(t.allocator, t.io, out);
        try t.expectError(error.InvalidCompilerVersion, project.writeBuildInfo(t.allocator, t.io, "../bad", out));
        const deployed = out.contracts[0].withAddress(@splat(0x11));
        try t.expect(deployed.address != null and out.contracts[0].address == null);
        const snapshot = try deployed.toJson(t.allocator);
        defer t.allocator.free(snapshot);
        try t.expect(std.mem.find(u8, snapshot, "second") != null);
    }
    try ast.injectShadow(&compiler, "function second() external pure returns(uint) { return 3; }", .{});
    const before = try ast.toJson(t.allocator);
    defer t.allocator.free(before);
    var failure = try ast.compileAndValidate(&compiler, .{});
    defer failure.deinit();
    try t.expect(failure.hasCompilerErrors());
    try t.expectError(error.CompilationFailed, project.writeArtifacts(t.allocator, t.io, failure));
    const after = try ast.toJson(t.allocator);
    defer t.allocator.free(after);
    try t.expectEqualStrings(before, after);
}

test "republishing a synthetic artifact repairs a same-length change" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    var path: [std.Io.Dir.max_path_bytes]u8 = undefined;
    const root = path[0..try tmp.dir.realPath(t.io, &path)];
    var project = try tevm.Project.open(t.allocator, t.io, root, .synthetic);
    defer project.deinit();
    const name = try tevm.Project.virtualSourcePath(t.allocator, contract);
    defer t.allocator.free(name);
    var compiler = Compiler.init(t.allocator, t.io, .{});
    defer compiler.deinit();
    var out = try compiler.compileSources(.solidity, &.{.{ .path = name, .content = contract }}, .{});
    defer out.deinit();
    try project.writeVirtualArtifacts(t.allocator, t.io, contract, out);
    try tmp.dir.writeFile(t.io, .{ .sub_path = name, .data = &@as([contract.len]u8, @splat('x')) });
    try project.writeVirtualArtifacts(t.allocator, t.io, contract, out);
    const restored = try tmp.dir.readFileAlloc(t.io, name, t.allocator, .limited(contract.len + 1));
    defer t.allocator.free(restored);
    try t.expectEqualStrings(contract, restored);
}

test "project selection survives discovery and request teardown without contract output" {
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const root = try tmpPath(&tmp);
    defer t.allocator.free(root);
    const result = blk: {
        var project = try tevm.Project.open(t.allocator, t.io, root, .foundry);
        defer project.deinit();
        var compiler = Compiler.init(t.allocator, t.io, .{ .capture_input = true });
        defer compiler.deinit();
        var empty = try project.compileProject(&compiler, .{});
        defer empty.deinit();
        try t.expect(!empty.hasCompilerErrors());
        try t.expect(empty.input == null and empty.selected_source == null);
        try t.expectError(error.ContractNotFound, project.compileContract(&compiler, "A", .{}));
        try tmp.dir.createDirPath(t.io, "src");
        try tmp.dir.writeFile(t.io, .{ .sub_path = "src/A.sol", .data = "contract A {}" });
        break :blk try project.compileContract(&compiler, "A", .{ .parse_only = true });
    };
    var owned = result;
    defer owned.deinit();
    try expectSuccess(owned);
    try t.expectEqualStrings("src/A.sol", owned.selected_source.?);
    try t.expect(owned.ast(owned.selected_source.?) != null);
    try t.expectEqual(0, owned.contracts.len);
}

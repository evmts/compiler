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

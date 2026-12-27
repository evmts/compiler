const std = @import("std");
const tevm = @import("tevm_compiler");

pub fn main(init: std.process.Init) !void {
    var compiler = tevm.Compiler(.{}).init(init.gpa, init.io, .{});
    defer compiler.deinit();
    var result = try compiler.compileSource(.solidity,
        \\// SPDX-License-Identifier: MIT
        \\pragma solidity ^0.8.20;
        \\contract Answer { function get() external pure returns (uint) { return 42; } }
    , .{});
    defer result.deinit();
    if (result.hasCompilerErrors()) {
        for (result.diagnostics) |d| std.debug.print("{s}\n", .{d.formatted_message orelse d.message});
        return error.CompilationFailed;
    }
    const contract = result.contract("__VIRTUAL__.sol", "Answer") orelse return error.MissingContract;
    const runtime = contract.deployed_bytecode orelse return error.NoRuntime;
    if (runtime.bytes.len == 0) return error.NoRuntime;
    std.debug.print("{s} has {d} bytes of deployed code\n", .{ contract.name, runtime.bytes.len });
}

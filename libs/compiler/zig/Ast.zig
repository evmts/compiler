//! Transactional Solidity source-unit edits. Every mutator builds a detached
//! candidate and publishes it only after verifying IDs and depth.
const std = @import("std");
const tree = @import("ast/tree.zig");
const stitch = @import("ast/stitch.zig");
const edges = @import("ast/edges.zig");
const Input = @import("Input.zig");
const Output = @import("Output.zig");
const Ast = @This();
const Value = tree.Value;
const String = tree.String;
const Allocator = std.mem.Allocator;

pub const Strategy = stitch.Strategy;
pub const Hooks = edges.Hooks;
pub const Shadow = struct {
    contract: ?String = null,
    strategy: Strategy = .safe,
};

arena: *std.heap.ArenaAllocator,
unit: Value,
ids: tree.Ids,

fn init(a: Allocator) !Ast {
    const arena = try a.create(std.heap.ArenaAllocator);
    arena.* = .init(a);
    return .{ .arena = arena, .unit = .null, .ids = .{ .high = 0 } };
}

pub fn deinit(self: *Ast) void {
    const a = self.arena.child_allocator;
    self.arena.deinit();
    a.destroy(self.arena);
    self.* = undefined;
}

/// The returned view is read-only and expires at the next successful edit.
pub fn sourceUnit(self: Ast) Value {
    return self.unit;
}

/// Reject a missing target before replacing an existing source unit.
pub fn requireContract(self: Ast, name: ?String) !void {
    _ = try tree.contract(self.unit, name);
}

pub fn toJson(self: Ast, a: Allocator) ![]u8 {
    return std.json.Stringify.valueAlloc(a, self.unit, .{});
}

pub fn fromJson(a: Allocator, json: String) !Ast {
    var ast = try init(a);
    errdefer ast.deinit();
    ast.unit = try std.json.parseFromSliceLeaky(Value, ast.arena.allocator(), json, .{ .allocate = .alloc_always });
    ast.ids.high = try tree.check(a, ast.unit);
    return ast;
}

fn takeOutput(out: Output) !Ast {
    var owned = out;
    errdefer owned.deinit();
    if (owned.hasCompilerErrors()) return error.InvalidSolidity;
    const unit = owned.ast(Input.Language.solidity.virtualName()) orelse return error.MissingAst;
    const high = try tree.check(owned.arena.child_allocator, unit);
    return .{ .arena = owned.arena, .unit = unit, .ids = .{ .high = high } };
}

pub fn fromSource(compiler: anytype, source: String) !Ast {
    // Semantic analysis supplies stateVariable, scope, constructor visibility
    // and other fields required when solc reimports a complete target.
    return takeOutput(try compiler.compileSource(.solidity, source, .{ .json =
        \\{"outputSelection":{"*":{"":["ast"]}}}
    }));
}

fn fragment(compiler: anytype, source: String) !Ast {
    const wrapped = try std.fmt.allocPrint(compiler.allocator,
        \\// SPDX-License-Identifier: UNLICENSED
        \\pragma solidity ^0.8.0;
        \\
        \\contract __AstFragment {{
        \\    {s}
        \\}}
        \\
    , .{source});
    defer compiler.allocator.free(wrapped);
    return takeOutput(try compiler.compileSource(.solidity, wrapped, .{ .parse_only = true }));
}

fn detached(self: Ast) !Ast {
    var next = try init(self.arena.child_allocator);
    errdefer next.deinit();
    next.unit = try tree.copy(next.arena.allocator(), self.unit);
    next.ids = self.ids;
    return next;
}

fn publish(self: *Ast, next: Ast) !void {
    _ = try tree.check(next.arena.child_allocator, next.unit);
    self.deinit();
    self.* = next;
}

pub fn injectShadow(self: *Ast, compiler: anytype, source: String, options: Shadow) !void {
    var parsed = try fragment(compiler, source);
    defer parsed.deinit();
    try self.injectShadowAst(parsed, options);
}

pub fn injectShadowAst(self: *Ast, parsed: Ast, options: Shadow) !void {
    const shadow = tree.contract(parsed.unit, "__AstFragment") catch |err| switch (err) {
        error.ContractNotFound => return error.FragmentContractNotFound,
        else => return err,
    };
    var next = try self.detached();
    errdefer next.deinit();
    const target = try tree.contract(next.unit, options.contract);
    try stitch.apply(next.arena.allocator(), &next.ids, target, shadow, options.strategy);
    try self.publish(next);
}

pub fn injectShadowAtEdges(self: *Ast, compiler: anytype, selector: String, hooks: Hooks) !void {
    const name = std.mem.trim(u8, selector, " \n\t\r");
    const a = self.arena.child_allocator;
    const source = try edges.fragment(a, name, hooks);
    defer a.free(source);
    var parsed = try fragment(compiler, source);
    defer parsed.deinit();
    const shadow = try tree.contract(parsed.unit, "__AstFragment");
    var next = try self.detached();
    errdefer next.deinit();
    const target = try tree.contract(next.unit, hooks.contract);
    try edges.apply(next.arena.allocator(), &next.ids, target, name, shadow);
    try self.publish(next);
}

pub fn exposeInternalVariables(self: *Ast, contract_name: ?String) !void {
    return self.expose(contract_name, "VariableDeclaration");
}

pub fn exposeInternalFunctions(self: *Ast, contract_name: ?String) !void {
    return self.expose(contract_name, "FunctionDefinition");
}

fn expose(self: *Ast, contract_name: ?String, kind: String) !void {
    var next = try self.detached();
    errdefer next.deinit();
    var found = false;
    for ((try tree.list(next.unit, "nodes")).items) |node| {
        if (!tree.is(node, "ContractDefinition")) continue;
        if (contract_name) |name| if (!tree.eq(tree.text(node, "name"), name)) continue;
        found = true;
        for ((try tree.list(node, "nodes")).items) |*member| {
            if (!tree.is(member.*, kind)) continue;
            const visibility = tree.text(member.*, "visibility");
            if (tree.eq(visibility, "private") or tree.eq(visibility, "internal")) {
                try member.object.put(next.arena.allocator(), "visibility", .{ .string = "public" });
            }
        }
    }
    if (!found) return error.ContractNotFound;
    try self.publish(next);
}

pub fn compile(self: Ast, compiler: anytype, settings: Input.Settings) !Output {
    const a = self.arena.child_allocator;
    const json = try self.toJson(a);
    defer a.free(json);
    return compiler.compileSource(.solidity_ast, json, settings);
}

/// Recompile exactly once and install the resolved source unit on success.
/// Compiler diagnostics leave the target untouched. The output and the
/// edited AST have independent lifetimes and can be destroyed in any order.
pub fn compileAndValidate(self: *Ast, compiler: anytype, settings: Input.Settings) !Output {
    var out = try self.compile(compiler, settings);
    errdefer out.deinit();
    if (out.hasCompilerErrors()) return out;
    const unit = out.ast(Input.Language.solidity.virtualName()) orelse return error.MissingAst;
    const a = self.arena.child_allocator;
    const high = try tree.check(a, unit);
    var next = try init(a);
    errdefer next.deinit();
    next.unit = try tree.copy(next.arena.allocator(), unit);
    next.ids.high = high;
    self.deinit();
    self.* = next;
    return out;
}

/// Recompile to populate type information. Use compile for full diagnostics.
pub fn validate(self: *Ast, compiler: anytype) !void {
    const next = try takeOutput(try self.compile(compiler, .{}));
    self.deinit();
    self.* = next;
}

test "malformed trees and overflowing replacements fail atomically" {
    const t = std.testing;
    try t.expectError(error.DuplicateId, fromJson(t.allocator,
        \\{"nodeType":"SourceUnit","id":3,"nodes":[{"nodeType":"ContractDefinition","id":3}]}
    ));
    var ast = try fromJson(t.allocator,
        \\{"nodeType":"SourceUnit","id":9223372036854775807,"nodes":[{"nodeType":"ContractDefinition","id":1,"nodes":[]}]}
    );
    defer ast.deinit();
    var f = try fromJson(t.allocator,
        \\{"nodeType":"SourceUnit","nodes":[{"nodeType":"ContractDefinition","name":"__AstFragment","nodes":[{"nodeType":"VariableDeclaration"}]}]}
    );
    defer f.deinit();
    try t.expectError(error.IdOverflow, ast.injectShadowAst(f, .{}));
    try t.expectEqual(0, (try tree.list(try tree.contract(ast.unit, null), "nodes")).items.len);
}

test {
    _ = stitch;
    _ = edges;
    _ = tree;
}

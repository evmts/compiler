const std = @import("std");
const tree = @import("tree.zig");
const stitch = @import("stitch.zig");
const Value = tree.Value;
const String = tree.String;
const Allocator = std.mem.Allocator;

pub const Hooks = struct {
    before: []const String = &.{},
    after: []const String = &.{},
    contract: ?String = null,
};

/// Batch selector and both hook bodies in a single parse-only invocation.
/// No type resolution against the target happens until AST compilation.
pub fn fragment(a: Allocator, selector: String, hooks: Hooks) ![]u8 {
    if (selector.len == 0) return error.InvalidSelector;
    if (hooks.before.len == 0 and hooks.after.len == 0) return error.EmptyHooks;
    var buf: std.Io.Writer.Allocating = .init(a);
    defer buf.deinit();
    const w = &buf.writer;
    if (std.mem.findScalar(u8, selector, '(') != null) {
        if (selector[selector.len - 1] != ')') return error.InvalidSelector;
        const start = std.mem.findScalar(u8, selector, '(').?;
        const name = std.mem.trim(u8, selector[0..start], " \t");
        const args = selector[start..];
        if (std.mem.eql(u8, name, "constructor")) {
            try w.print("constructor{s} {{}}\n", .{args});
        } else if (std.mem.eql(u8, name, "fallback")) {
            try w.print("fallback{s} external {{}}\n", .{args});
        } else if (std.mem.eql(u8, name, "receive")) {
            try w.print("receive{s} external payable {{}}\n", .{args});
        } else try w.print("function {s} external {{}}\n", .{selector});
    }
    for ([_][]const String{ hooks.before, hooks.after }, [_]String{ "__before", "__after" }) |snippets, name| {
        try w.print("function {s}() internal {{\n", .{name});
        for (snippets) |snippet| try w.print("{s}\n", .{snippet});
        try w.writeAll("}\n");
    }
    return buf.toOwnedSlice();
}

fn matches(node: Value, selector: String, signature: ?Value) !bool {
    if (!tree.is(node, "FunctionDefinition")) return false;
    if (signature) |f| return stitch.matchesSelector(node, f);
    for ([_]String{ "constructor", "fallback", "receive" }) |kind| {
        if (std.ascii.eqlIgnoreCase(selector, kind)) return tree.eq(tree.text(node, "kind"), kind);
    }
    return tree.eq(tree.text(node, "name"), selector);
}

fn body(f: Value) !Value {
    const node = tree.get(f, "body") orelse return error.MissingImplementation;
    if (node.* != .object) return error.MissingImplementation;
    return node.*;
}

fn rejectAssembly(node: Value) !void {
    if (tree.is(node, "InlineAssembly")) return error.InlineAssembly;
    switch (node) {
        .object => |obj| for (obj.values()) |item| try rejectAssembly(item),
        .array => |array| for (array.items) |item| try rejectAssembly(item),
        else => {},
    }
}

pub fn apply(a: Allocator, ids: *tree.Ids, target: Value, selector: String, parsed: Value) !void {
    const nodes = (try tree.list(parsed, "nodes")).items;
    const canonical = std.mem.findScalar(u8, selector, '(') != null;
    if (nodes.len != @as(usize, if (canonical) 3 else 2)) return error.InvalidHookFragment;
    const before_fn = nodes[nodes.len - 2];
    const after_fn = nodes[nodes.len - 1];
    if (!tree.eq(tree.text(before_fn, "name"), "__before") or !tree.eq(tree.text(after_fn, "name"), "__after")) return error.InvalidHookFragment;
    var found: ?Value = null;
    var fallback: ?Value = null;
    var ambiguous = false;
    for ((try tree.list(target, "nodes")).items) |node| {
        if (!try matches(node, selector, if (canonical) nodes[0] else null)) continue;
        // An exact Solidity signature takes precedence over a selector
        // that matches only after external ABI normalization.
        if (canonical and !try stitch.sameSignature(node, nodes[0])) {
            if (fallback != null) ambiguous = true;
            fallback = node;
            continue;
        }
        if (found != null) return error.AmbiguousFunction;
        found = node;
    }
    if (found == null and ambiguous) return error.AmbiguousFunction;
    const block = try body(found orelse fallback orelse return error.FunctionNotFound);
    try rejectAssembly(block);
    const before = (try tree.list(try body(before_fn), "statements")).items;
    const after = (try tree.list(try body(after_fn), "statements")).items;
    // A supplied hook can be blank or hold only comments.
    if (before.len == 0 and after.len == 0) return;
    // Repeated exit hooks can declare locals. Give each such copy a
    // lexical scope, while entry declarations stay visible to exit hooks.
    var scoped: [1]Value = undefined;
    const exit = for (after) |node| {
        if (tree.is(node, "VariableDeclarationStatement")) {
            scoped[0] = try body(after_fn);
            break scoped[0..];
        }
    } else after;
    var edit: Edit = .{ .a = a, .ids = ids, .after = exit };
    try edit.instrument(block, before, true);
}

const Edit = struct {
    a: Allocator,
    ids: *tree.Ids,
    after: []const Value,

    fn insert(self: Edit, list: *std.json.Array, statements: []const Value) !void {
        for (statements) |s| try list.append(try self.ids.clone(self.a, s, &.{}));
    }

    fn branch(self: Edit, statement: *Value) anyerror!void {
        if (statement.* == .null) return;
        if (!tree.is(statement.*, "Block") and !tree.is(statement.*, "UncheckedBlock")) {
            if (statement.* != .object) return error.InvalidStatement;
            var block: Value = .{ .object = .empty };
            var wrapped = std.json.Array.init(self.a);
            try wrapped.append(statement.*);
            try block.object.put(self.a, "nodeType", .{ .string = "Block" });
            try block.object.put(self.a, "id", .{ .integer = try self.ids.fresh() });
            try block.object.put(self.a, "src", statement.object.get("src") orelse .{ .string = "0:0:0" });
            try block.object.put(self.a, "statements", .{ .array = wrapped });
            statement.* = block;
        }
        try self.instrument(statement.*, &.{}, false);
    }

    fn descend(self: Edit, node: Value) anyerror!void {
        if (tree.is(node, "Block") or tree.is(node, "UncheckedBlock")) {
            try self.instrument(node, &.{}, false);
        } else if (tree.is(node, "IfStatement")) {
            try self.branch(tree.get(node, "trueBody") orelse return error.InvalidStatement);
            if (tree.get(node, "falseBody")) |child| try self.branch(child);
        } else if (tree.is(node, "ForStatement") or tree.is(node, "WhileStatement") or tree.is(node, "DoWhileStatement")) {
            try self.branch(tree.get(node, "body") orelse return error.InvalidStatement);
        } else if (tree.is(node, "TryStatement")) {
            for ((try tree.list(node, "clauses")).items) |clause| {
                try self.branch(tree.get(clause, "block") orelse return error.InvalidStatement);
            }
        }
    }

    fn appendStatement(self: Edit, out: *std.json.Array, statement: Value) !void {
        if (self.after.len != 0) {
            if (tree.is(statement, "Return")) try self.insert(out, self.after) else try self.descend(statement);
        }
        try out.append(statement);
    }

    /// Entry statements can return early too. Walk them and the original
    /// body exactly once. Never descend into generated exit hooks.
    fn instrument(self: Edit, block: Value, before: []const Value, tail: bool) anyerror!void {
        const statements = try tree.list(block, "statements");
        var out = try std.json.Array.initCapacity(self.a, statements.items.len + before.len + self.after.len);
        for (before) |statement| {
            try self.appendStatement(&out, try self.ids.clone(self.a, statement, &.{}));
        }
        for (statements.items) |statement| try self.appendStatement(&out, statement);
        if (tail) try self.insert(&out, self.after);
        statements.* = out;
    }
};

const Property = struct {
    const t = std.testing;

    /// Generate a path through nested branches, plus a second return at
    /// every fork. The number of leaves grows linearly with the seed.
    fn generate(a: Allocator, seed: []const u8, bad: bool) !Value {
        var stmt: Value = .{ .object = .empty };
        try stmt.object.put(a, "nodeType", .{ .string = if (bad) "InlineAssembly" else "Return" });
        const leaf = stmt;
        for (seed) |choice| {
            var node: Value = .{ .object = .empty };
            const tag = ([_]String{ "Block", "UncheckedBlock", "IfStatement", "WhileStatement", "DoWhileStatement", "ForStatement", "TryStatement" })[choice % 7];
            try node.object.put(a, "nodeType", .{ .string = tag });
            switch (choice % 7) {
                0, 1 => {
                    var body_list = std.json.Array.init(a);
                    try body_list.append(stmt);
                    try body_list.append(leaf);
                    try node.object.put(a, "statements", .{ .array = body_list });
                },
                2 => {
                    try node.object.put(a, "trueBody", stmt);
                    try node.object.put(a, "falseBody", leaf);
                },
                6 => {
                    var clauses = std.json.Array.init(a);
                    for ([_]Value{ stmt, leaf }) |item| {
                        var clause: Value = .{ .object = .empty };
                        try clause.object.put(a, "block", item);
                        try clauses.append(clause);
                    }
                    try node.object.put(a, "clauses", .{ .array = clauses });
                },
                else => try node.object.put(a, "body", stmt),
            }
            stmt = node;
        }
        var statements = std.json.Array.init(a);
        try statements.append(stmt);
        var block: Value = .{ .object = .empty };
        try block.object.put(a, "nodeType", .{ .string = "Block" });
        try block.object.put(a, "statements", .{ .array = statements });
        return block;
    }

    const Counts = struct { returns: usize = 0, hooks: usize = 0, nodes: usize = 0 };

    fn inspect(node: Value, counts: *Counts) anyerror!void {
        if (tree.is(node, "Return")) counts.returns += 1;
        if (tree.is(node, "Hook")) counts.hooks += 1;
        if (tree.is(node, "Block") or tree.is(node, "UncheckedBlock")) {
            const items = (try tree.list(node, "statements")).items;
            for (items, 0..) |item, i| {
                if (tree.is(item, "Return")) try t.expect(i > 0 and tree.is(items[i - 1], "Hook"));
            }
        }
        switch (node) {
            .object => |obj| {
                if (obj.contains("nodeType")) counts.nodes += 1;
                for (obj.values()) |child| try inspect(child, counts);
            },
            .array => |arr| for (arr.items) |item| try inspect(item, counts),
            else => {},
        }
    }

    fn check(a: Allocator, seed: []const u8) !void {
        const clean = try generate(a, seed, false);
        try rejectAssembly(clean);
        try t.expectError(error.InlineAssembly, rejectAssembly(try generate(a, seed, true)));
        var ids: tree.Ids = .{ .high = 0 };
        const target = try ids.clone(a, clean, &.{});
        var before: Counts = .{};
        // Count the expected exits from the input, independently of the
        // traversal used for instrumentation.
        before.returns = 1;
        for (seed) |b| {
            if (b % 7 <= 2 or b % 7 == 6) before.returns += 1;
        }
        var hook: Value = .{ .object = .empty };
        try hook.object.put(a, "nodeType", .{ .string = "Hook" });
        const edit: Edit = .{ .a = a, .ids = &ids, .after = &.{hook} };
        try edit.instrument(target, &.{}, true);
        var after: Counts = .{};
        try inspect(target, &after);
        try t.expectEqual(before.returns, after.returns);
        try t.expectEqual(before.returns + 1, after.hooks);
        try t.expectEqual(@as(i64, @intCast(after.nodes)), ids.high);
        var root: Value = .{ .object = .empty };
        try root.object.put(a, "nodeType", .{ .string = "SourceUnit" });
        var nodes = std.json.Array.init(a);
        try nodes.append(target);
        try root.object.put(a, "nodes", .{ .array = nodes });
        try t.expectEqual(ids.high, try tree.check(a, root));
    }
};

test "2048 generated control-flow trees preserve every exit and reject assembly" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    var rng = std.Random.DefaultPrng.init(3389);
    var buf: [12]u8 = undefined;
    for (0..2048) |_| {
        _ = arena.reset(.retain_capacity);
        rng.random().bytes(&buf);
        try Property.check(arena.allocator(), buf[0..rng.random().uintLessThan(usize, buf.len + 1)]);
    }
}

test "fuzz control flow and fresh IDs" {
    try std.testing.fuzz({}, struct {
        fn run(_: void, smith: *std.testing.Smith) !void {
            var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
            defer arena.deinit();
            var buf: [18]u8 = undefined;
            const len = smith.sliceWithHash(&buf, 0x990c);
            try Property.check(arena.allocator(), buf[0..len]);
        }
    }.run, .{ .corpus = &.{ "\x01\x02\x03\x04\x05\x06", "\x06\x06", "" } });
}

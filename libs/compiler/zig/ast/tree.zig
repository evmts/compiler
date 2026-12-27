const std = @import("std");
pub const Value = std.json.Value;
pub const String = []const u8;
const Allocator = std.mem.Allocator;
const max_depth = 160;

pub fn eq(a: String, b: String) bool {
    return std.mem.eql(u8, a, b);
}

pub fn get(v: Value, key: String) ?*Value {
    return if (v == .object) v.object.getPtr(key) else null;
}

pub fn text(v: Value, key: String) String {
    const x = get(v, key) orelse return "";
    return if (x.* == .string) x.string else "";
}

pub fn is(v: Value, kind: String) bool {
    return eq(text(v, "nodeType"), kind);
}

pub fn list(v: Value, key: String) !*std.json.Array {
    const x = get(v, key) orelse return error.InvalidAst;
    if (x.* != .array) return error.InvalidAst;
    return &x.array;
}

pub fn contract(unit: Value, name: ?String) !Value {
    var selected: ?Value = null;
    for ((try list(unit, "nodes")).items) |node| {
        if (!is(node, "ContractDefinition")) continue;
        if (name) |n| {
            if (eq(n, text(node, "name"))) return node;
        } else selected = node;
    }
    return selected orelse error.ContractNotFound;
}

/// Validate a tree before recursive transforms or std.json.Stringify.
/// Only syntax nodes have IDs. Yul subtrees may omit them.
pub fn check(allocator: Allocator, unit: Value) !i64 {
    if (!is(unit, "SourceUnit")) return error.InvalidAst;
    _ = try list(unit, "nodes");
    var seen: std.AutoHashMapUnmanaged(i64, void) = .empty;
    defer seen.deinit(allocator);
    var high: i64 = 0;
    try inspect(unit, 0, allocator, &seen, &high);
    return high;
}

fn inspect(v: Value, depth: usize, a: Allocator, seen: *std.AutoHashMapUnmanaged(i64, void), high: *i64) !void {
    if (depth > max_depth) return error.AstTooDeep;
    switch (v) {
        .object => |map| {
            if (map.contains("nodeType")) {
                if (text(v, "nodeType").len == 0) return error.InvalidAst;
                if (map.get("id")) |id| {
                    if (id != .integer or id.integer < 0) return error.InvalidId;
                    if ((try seen.getOrPut(a, id.integer)).found_existing) return error.DuplicateId;
                    high.* = @max(high.*, id.integer);
                }
            }
            for (map.values()) |child| try inspect(child, depth + 1, a, seen, high);
        },
        .array => |arr| for (arr.items) |child| try inspect(child, depth + 1, a, seen, high),
        else => {},
    }
}

pub fn copy(a: Allocator, v: Value) Allocator.Error!Value {
    switch (v) {
        .array => |array| {
            var result = try std.json.Array.initCapacity(a, array.items.len);
            for (array.items) |item| result.appendAssumeCapacity(try copy(a, item));
            return .{ .array = result };
        },
        .object => |object| {
            var result: std.json.ObjectMap = .empty;
            try result.ensureTotalCapacity(a, object.count());
            for (object.keys(), object.values()) |key, child| {
                result.putAssumeCapacity(try a.dupe(u8, key), try copy(a, child));
            }
            return .{ .object = result };
        },
        .string => |s| return .{ .string = try a.dupe(u8, s) },
        .number_string => |s| return .{ .number_string = try a.dupe(u8, s) },
        else => return v,
    }
}

pub const Ids = struct {
    high: i64,

    pub fn fresh(self: *Ids) !i64 {
        if (self.high == std.math.maxInt(i64)) return error.IdOverflow;
        self.high += 1;
        return self.high;
    }

    pub fn collect(a: Allocator, v: Value, saved: *std.ArrayList(i64)) !void {
        switch (v) {
            .object => |map| {
                if (map.contains("nodeType")) {
                    if (map.get("id")) |id| try saved.append(a, id.integer);
                }
                for (map.values()) |child| try collect(a, child, saved);
            },
            .array => |arr| for (arr.items) |child| try collect(a, child, saved),
            else => {},
        }
    }

    /// Work only on a detached candidate. Overflow or OOM leaves the
    /// caller's AST and high water mark untouched.
    pub fn clone(self: *Ids, a: Allocator, v: Value, snapshot: []const i64) !Value {
        var result = try copy(a, v);
        var remaining = snapshot;
        try self.assign(a, &result, &remaining);
        return result;
    }

    fn assign(self: *Ids, a: Allocator, v: *Value, saved: *[]const i64) !void {
        switch (v.*) {
            .object => |*map| {
                if (map.contains("nodeType")) {
                    const id = if (saved.len > 0) blk: {
                        const old = saved.*[0];
                        saved.* = saved.*[1..];
                        break :blk old;
                    } else try self.fresh();
                    try map.put(a, "id", .{ .integer = id });
                }
                for (map.values()) |*child| try self.assign(a, child, saved);
            },
            .array => |arr| for (arr.items) |*child| try self.assign(a, child, saved),
            else => {},
        }
    }
};

test "snapshot prefix, contiguous suffix and cursor match the allocation model for 4096 shapes" {
    const t = std.testing;
    var prng = std.Random.DefaultPrng.init(0x5afed);
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    for (0..4096) |_| {
        _ = arena.reset(.retain_capacity);
        const a = arena.allocator();
        const count = prng.random().uintLessThan(usize, 48);
        const saved = try a.alloc(i64, prng.random().uintLessThan(usize, 32));
        for (saved, 0..) |*id, i| id.* = @intCast(50 - i);
        var nodes = try std.json.Array.initCapacity(a, count);
        for (0..count) |_| {
            var node: Value = .{ .object = .empty };
            try node.object.put(a, "nodeType", .{ .string = "Literal" });
            nodes.appendAssumeCapacity(node);
        }
        var ids: Ids = .{ .high = 50 };
        const result = try ids.clone(a, .{ .array = nodes }, saved);
        for (result.array.items, 0..) |node, i| {
            const expected: i64 = if (i < saved.len) saved[i] else @intCast(51 + i - saved.len);
            try t.expectEqual(expected, get(node, "id").?.integer);
            try t.expect(get(nodes.items[i], "id") == null);
        }
        try t.expectEqual(@as(i64, @intCast(50 + (count -| saved.len))), ids.high);
    }
}

const std = @import("std");
const tree = @import("tree.zig");
const Value = tree.Value;
const String = tree.String;
const eq = tree.eq;
const Allocator = std.mem.Allocator;

pub const Strategy = enum { safe, replace };

fn metadata(node: Value, key: String) bool {
    if (tree.is(node, "ElementaryTypeName") and eq(key, "stateMutability")) return true;
    if (tree.is(node, "VariableDeclaration") and (eq(key, "name") or eq(key, "scope"))) return true;
    if (tree.is(node, "Mapping") and (eq(key, "keyName") or eq(key, "valueName") or eq(key, "keyNameLocation") or eq(key, "valueNameLocation"))) return true;
    for ([_]String{ "id", "src", "nameLocation", "nameLocations", "referencedDeclaration", "typeDescriptions", "isConstant", "isLValue", "isPure", "lValueRequested", "argumentTypes", "overloadedDeclarations" }) |ignored| {
        if (eq(key, ignored)) return true;
    }
    return false;
}

fn canonical(name: String) String {
    if (eq(name, "uint")) return "uint256";
    if (eq(name, "int")) return "int256";
    return name;
}

/// Structural equality avoids serializing whole normalized subtrees and
/// ignores JSON object order. Array dimensions and user type paths matter.
fn sameType(a: Value, b: Value, abi: bool) bool {
    if (std.meta.activeTag(a) != std.meta.activeTag(b)) return false;
    switch (a) {
        .object => |map| {
            // A parsed address may omit the default "nonpayable" flag.
            // The ABI can omit payable on a declaration. An explicitly
            // payable selector never applies to a nonpayable declaration.
            if (tree.is(a, "ElementaryTypeName")) {
                const payable = eq(tree.text(a, "stateMutability"), "payable");
                const requested = eq(tree.text(b, "stateMutability"), "payable");
                if (payable != requested and !(abi and payable)) return false;
            }
            for (map.keys(), map.values()) |key, value| {
                if (metadata(a, key)) continue;
                const other = b.object.get(key) orelse return false;
                if (eq(key, "name") and tree.is(a, "ElementaryTypeName") and value == .string and other == .string) {
                    if (!eq(canonical(value.string), canonical(other.string))) return false;
                } else if (!sameType(value, other, abi)) return false;
            }
            for (b.object.keys()) |key| if (!metadata(b, key) and !map.contains(key)) return false;
            return true;
        },
        .array => |arr| {
            if (arr.items.len != b.array.items.len) return false;
            for (arr.items, b.array.items) |x, y| if (!sameType(x, y, abi)) return false;
            return true;
        },
        .string => |s| return eq(s, b.string),
        .number_string => |s| return eq(s, b.number_string),
        .float => |f| return f == b.float,
        .integer => |i| return i == b.integer,
        .bool => |bit| return bit == b.bool,
        .null => return true,
    }
}

fn parameters(f: Value) ![]const Value {
    const params = tree.get(f, "parameters") orelse return error.MissingParameters;
    return (try tree.list(params.*, "parameters")).items;
}

fn sameParameter(a: Value, b: Value, abi: bool) !bool {
    const left = tree.get(a, "typeName");
    const right = tree.get(b, "typeName");
    if (left != null and right != null) return sameType(left.?.*, right.?.*, abi);
    if (left != null or right != null) return false;
    const x = tree.get(a, "typeDescriptions") orelse return error.MissingType;
    const y = tree.get(b, "typeDescriptions") orelse return error.MissingType;
    for ([_]String{ "typeIdentifier", "typeString" }) |key| {
        const value = tree.text(x.*, key);
        if (value.len > 0) return eq(value, tree.text(y.*, key));
    }
    return error.MissingType;
}

pub fn sameSignature(a: Value, b: Value) !bool {
    return compareSignature(a, b, false);
}

pub fn matchesSelector(node: Value, signature: Value) !bool {
    const visibility = tree.text(node, "visibility");
    return compareSignature(node, signature, eq(visibility, "public") or eq(visibility, "external"));
}

fn compareSignature(a: Value, b: Value, abi: bool) !bool {
    if (!eq(tree.text(a, "name"), tree.text(b, "name"))) return false;
    if (!eq(tree.text(a, "kind"), tree.text(b, "kind"))) return false;
    const left = try parameters(a);
    const right = try parameters(b);
    if (left.len != right.len) return false;
    for (left, right) |x, y| if (!try sameParameter(x, y, abi)) return false;
    return true;
}

fn overloadedEvent(nodes: []const Value, name: String) bool {
    var seen = false;
    for (nodes) |node| {
        if (!tree.is(node, "EventDefinition") or !eq(tree.text(node, "name"), name)) continue;
        if (seen) return true;
        seen = true;
    }
    return false;
}

fn matches(a: Value, b: Value, target: []const Value, incoming: []const Value) !bool {
    if (!tree.is(a, tree.text(b, "nodeType"))) return false;
    if (tree.is(a, "FunctionDefinition")) return sameSignature(a, b);
    if (tree.is(a, "EventDefinition")) {
        const name = tree.text(a, "name");
        if (name.len == 0 or !eq(name, tree.text(b, "name"))) return false;
        // Keep name-only replacement for a single event. With overloads,
        // only the parameter types disambiguate. Names and indexed do not.
        if (overloadedEvent(target, name) or overloadedEvent(incoming, name)) return sameSignature(a, b);
        return true;
    }
    for ([_]String{
        "VariableDeclaration", "ErrorDefinition", "ModifierDefinition",
        "StructDefinition",    "EnumDefinition",  "UserDefinedValueTypeDefinition",
    }) |kind| {
        if (tree.is(a, kind)) {
            const name = tree.text(a, "name");
            return name.len != 0 and eq(name, tree.text(b, "name"));
        }
    }
    return false;
}

pub fn apply(a: Allocator, ids: *tree.Ids, target: Value, fragment: Value, strategy: Strategy) !void {
    const members = try tree.list(target, "nodes");
    const incoming = (try tree.list(fragment, "nodes")).items;
    if (strategy == .safe) {
        for (incoming) |part| try members.append(try ids.clone(a, part, &.{}));
        return;
    }

    // Consume each original slot at most once. Replacements run in target
    // order, followed by unmatched declarations in fragment order.
    const used = try a.alloc(bool, incoming.len);
    @memset(used, false);
    var saved: std.ArrayList(i64) = .empty;
    for (members.items) |*slot| {
        for (incoming, used) |part, *taken| {
            if (taken.* or !try matches(slot.*, part, members.items, incoming)) continue;
            saved.clearRetainingCapacity();
            try tree.Ids.collect(a, slot.*, &saved);
            slot.* = try ids.clone(a, part, saved.items);
            taken.* = true;
            break;
        }
    }
    for (incoming, used) |part, taken| if (!taken) try members.append(try ids.clone(a, part, &.{}));
}

test "matching ignores reordered metadata while preserving type structure" {
    const t = std.testing;
    const left = try std.json.parseFromSlice(Value, t.allocator,
        \\{"nodeType":"ArrayTypeName","baseType":{"nodeType":"ElementaryTypeName","id":8,"name":"uint"},"length":2}
    , .{});
    defer left.deinit();
    const right = try std.json.parseFromSlice(Value, t.allocator,
        \\{"length":2,"baseType":{"name":"uint256","src":"x","nodeType":"ElementaryTypeName"},"nodeType":"ArrayTypeName"}
    , .{});
    defer right.deinit();
    try t.expect(sameType(left.value, right.value, false));
    tree.get(right.value, "length").?.* = .{ .integer = 3 };
    try t.expect(!sameType(left.value, right.value, false));
}

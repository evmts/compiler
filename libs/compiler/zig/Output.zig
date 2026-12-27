const std = @import("std");
const Bytecode = @import("Bytecode.zig");
const Output = @This();
const Allocator = std.mem.Allocator;
const Value = std.json.Value;
const String = []const u8;

/// Every view, including raw, contracts and diagnostics, lives until deinit.
/// The parsed tree preserves backend-specific fields and arbitrary output selections.
arena: *std.heap.ArenaAllocator,
raw: Value,
/// Set when capture_input requests a reproducible build record.
input: ?String = null,
diagnostics: []const Diagnostic,
contracts: []const Contract,
cache_hit: bool = false,
/// Opaque identity of an admitted response within this compiler lifetime.
/// Consumers can use it for compileWithMemo to avoid decoding a second copy.
memo_token: ?u32 = null,

pub const Diagnostic = struct {
    pub const Severity = enum { info, warning, @"error" };
    severity: Severity,
    message: String,
    formatted_message: ?String,
    error_type: ?String,
    error_code: ?u64,
    source_location: ?Value,
    raw: Value,

    fn parse(value: Value) !Diagnostic {
        const level = text(value, "severity") orelse return error.InvalidDiagnostic;
        const severity = std.meta.stringToEnum(Severity, level) orelse return error.InvalidDiagnostic;
        const code = if (field(value, "errorCode")) |v| switch (v) {
            .integer => |i| std.math.cast(u64, i),
            .string => |s| std.fmt.parseUnsigned(u64, s, 10) catch null,
            else => null,
        } else null;
        return .{
            .severity = severity,
            .message = text(value, "message") orelse return error.InvalidDiagnostic,
            .formatted_message = text(value, "formattedMessage"),
            .error_type = text(value, "type"),
            .error_code = code,
            .source_location = field(value, "sourceLocation"),
            .raw = value,
        };
    }
};

pub const Contract = struct {
    name: String,
    source_path: String,
    abi: ?Value,
    creation_bytecode: ?Bytecode,
    deployed_bytecode: ?Bytecode,
    raw: Value,

    fn parse(allocator: Allocator, path: String, name: String, value: Value) !Contract {
        if (value != .object) return error.InvalidContract;
        const evm = field(value, "evm") orelse Value.null;
        return .{
            .source_path = path,
            .name = name,
            .abi = field(value, "abi"),
            .creation_bytecode = try decode(allocator, evm, "bytecode"),
            .deployed_bytecode = try decode(allocator, evm, "deployedBytecode"),
            .raw = value,
        };
    }

    fn decode(allocator: Allocator, evm: Value, key: String) !?Bytecode {
        const code = field(evm, key) orelse return null;
        const object = field(code, "object") orelse return null;
        if (object != .string) return error.InvalidBytecode;
        // A link placeholder isn't bytecode. Preserve its text and references
        // on raw without manufacturing bytes for the unresolved library.
        if (field(code, "linkReferences")) |links| {
            if (links == .object and links.object.count() != 0) return null;
        }
        if (std.mem.find(u8, object.string, "__$") != null) return null;
        return try Bytecode.fromHex(allocator, object.string);
    }
};

fn field(object: Value, key: String) ?Value {
    return if (object == .object) object.object.get(key) else null;
}

fn text(object: Value, key: String) ?String {
    const value = field(object, key) orelse return null;
    return if (value == .string) value.string else null;
}

pub fn parse(allocator: Allocator, json: String) !Output {
    const arena = try allocator.create(std.heap.ArenaAllocator);
    errdefer allocator.destroy(arena);
    arena.* = .init(allocator);
    errdefer arena.deinit();
    const a = arena.allocator();
    const root = try std.json.parseFromSliceLeaky(Value, a, json, .{ .allocate = .alloc_always });
    if (root != .object) return error.InvalidOutput;
    var diagnostics: []Diagnostic = &.{};
    if (field(root, "errors")) |errors| {
        if (errors != .array) return error.InvalidOutput;
        diagnostics = try a.alloc(Diagnostic, errors.array.items.len);
        for (errors.array.items, diagnostics) |value, *dest| dest.* = try Diagnostic.parse(value);
    }
    var contracts: std.ArrayList(Contract) = .empty;
    if (field(root, "contracts")) |artifacts| {
        if (artifacts != .object) return error.InvalidOutput;
        var files = artifacts.object.iterator();
        while (files.next()) |file| {
            if (file.value_ptr.* != .object) return error.InvalidOutput;
            var entries = file.value_ptr.object.iterator();
            while (entries.next()) |entry| {
                try contracts.append(a, try Contract.parse(a, file.key_ptr.*, entry.key_ptr.*, entry.value_ptr.*));
            }
        }
    }
    if (field(root, "sources")) |sources| {
        if (sources != .object) return error.InvalidOutput;
    } else if (diagnostics.len == 0 and contracts.items.len == 0) return error.InvalidOutput;
    return .{ .arena = arena, .raw = root, .diagnostics = diagnostics, .contracts = contracts.items };
}

pub fn deinit(self: *Output) void {
    const allocator = self.arena.child_allocator;
    self.arena.deinit();
    allocator.destroy(self.arena);
    self.* = undefined;
}

pub fn hasCompilerErrors(self: Output) bool {
    for (self.diagnostics) |diagnostic| if (diagnostic.severity == .@"error") return true;
    return false;
}

pub fn ast(self: Output, path: String) ?Value {
    const sources = field(self.raw, "sources") orelse return null;
    return field(field(sources, path) orelse return null, "ast");
}

/// Use both keys. Solidity allows multiple source files to define the same name.
pub fn contract(self: Output, path: String, name: String) ?Contract {
    for (self.contracts) |c| {
        if (std.mem.eql(u8, c.source_path, path) and std.mem.eql(u8, c.name, name)) return c;
    }
    return null;
}

const example =
    \\{"contracts":{"a.sol":{"C":{"evm":{"bytecode":{"object":"00FF"}}}},"b.sol":{"C":{"evm":{"bytecode":{"object":"__$dead$__","linkReferences":{"a":{}}}}}}},"errors":[{"severity":"warning","message":"notice","errorCode":"42"}]}
;

fn parseExample(allocator: Allocator) !void {
    var out = try parse(allocator, example);
    defer out.deinit();
    try std.testing.expect(!out.hasCompilerErrors());
    try std.testing.expectEqual(42, out.diagnostics[0].error_code.?);
    try std.testing.expectEqualSlices(u8, &.{ 0, 255 }, out.contract("a.sol", "C").?.creation_bytecode.?.bytes);
    try std.testing.expect(out.contract("b.sol", "C").?.creation_bytecode == null);
    try std.testing.expect(out.contract("missing", "C") == null);
}

test "result owns diagnostic and artifact views, including on partial allocation failure" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, parseExample, .{});
}

test "malformed compiler output cannot masquerade as successful compilation" {
    const t = std.testing;
    for ([_]String{ "[]", "{}", "{\"errors\":[]}", "{\"contracts\":[]}", "{\"sources\":null}" }) |json| {
        try t.expectError(error.InvalidOutput, parse(t.allocator, json));
    }
    try t.expectError(error.InvalidDiagnostic, parse(t.allocator,
        \\{"errors":[{"severity":"unknown","message":"message"}]}
    ));
}

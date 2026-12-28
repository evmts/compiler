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
/// Resolved unit for a named project build, even for AST-only output.
selected_source: ?String = null,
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

    /// Old solc versions report the same message without a numeric code.
    pub fn missingImport(self: Diagnostic) ?String {
        if (self.severity != .@"error" or (self.error_code != null and self.error_code != 6275)) return null;
        const prefix = "Source \"";
        if (!std.mem.startsWith(u8, self.message, prefix)) return null;
        const name = self.message[prefix.len..];
        const end = std.mem.find(u8, name, "\" not found") orelse return null;
        return name[0..end];
    }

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
    pub const Address = [20]u8;
    name: String,
    source_path: String,
    address: ?Address = null,
    abi: ?Value,
    creation_bytecode: ?Bytecode,
    deployed_bytecode: ?Bytecode,
    raw: Value,

    /// Value updates borrow the original output and any replacement bytes.
    /// The raw backend response is always preserved as emitted.
    pub fn withAddress(self: Contract, address: ?Address) Contract {
        var next = self;
        next.address = address;
        return next;
    }

    pub fn withCreationBytecode(self: Contract, bytecode: ?Bytecode) Contract {
        var next = self;
        next.creation_bytecode = bytecode;
        return next;
    }

    pub fn withDeployedBytecode(self: Contract, bytecode: ?Bytecode) Contract {
        var next = self;
        next.deployed_bytecode = bytecode;
        return next;
    }

    /// Serialize a detached snapshot, retaining compiler-specific fields on raw.
    pub fn toJson(self: Contract, a: Allocator) ![]u8 {
        const evm = field(self.raw, "evm") orelse Value.null;
        const creation = field(evm, "bytecode") orelse Value.null;
        const deployed = field(evm, "deployedBytecode") orelse Value.null;
        var address_buf: [42]u8 = undefined;
        const address = if (self.address) |addr| try std.fmt.bufPrint(&address_buf, "0x{x}", .{&addr}) else null;
        return std.json.Stringify.valueAlloc(a, .{
            .name = self.name,
            .sourcePath = self.source_path,
            .address = address,
            .abi = self.abi,
            .creationBytecode = self.creation_bytecode,
            .deployedBytecode = self.deployed_bytecode,
            .creationSourceMap = field(creation, "sourceMap"),
            .immutableReferences = field(deployed, "immutableReferences"),
            .methodIdentifiers = field(evm, "methodIdentifiers"),
            .gasEstimates = field(evm, "gasEstimates"),
            .functionDebugData = field(creation, "functionDebugData"),
            .opcodes = field(creation, "opcodes"),
            .assembly = field(evm, "assembly"),
            .legacyAssembly = field(evm, "legacyAssembly"),
            .metadata = field(self.raw, "metadata"),
            .storageLayout = field(self.raw, "storageLayout"),
            .userdoc = field(self.raw, "userdoc"),
            .devdoc = field(self.raw, "devdoc"),
            .ir = field(self.raw, "ir"),
            .irOptimized = field(self.raw, "irOptimized"),
            .ewasm = field(self.raw, "ewasm"),
        }, .{ .emit_null_optional_fields = false });
    }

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
        // A linker can retain the offset table after replacing every
        // placeholder. The object itself determines whether bytes exist.
        // Both the legacy named placeholder and modern hash form occupy
        // one address (40 characters), with two underscores on each end.
        if (std.mem.find(u8, object.string, "__")) |i| {
            if (field(code, "linkReferences")) |links| {
                if (links == .object and links.object.count() != 0) return null;
            }
            const tail = object.string[i..];
            if (tail.len >= 40 and std.mem.eql(u8, tail[38..40], "__")) return null;
        }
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

fn checkDepth(value: std.json.Value, depth: usize) !void {
    if (depth > 192) return error.OutputTooDeep;
    switch (value) {
        .array => |list| for (list.items) |item| try checkDepth(item, depth + 1),
        .object => |obj| for (obj.values()) |item| try checkDepth(item, depth + 1),
        else => {},
    }
}

pub fn parse(allocator: Allocator, json: String) !Output {
    const arena = try allocator.create(std.heap.ArenaAllocator);
    errdefer allocator.destroy(arena);
    arena.* = .init(allocator);
    errdefer arena.deinit();
    const a = arena.allocator();
    const root = try std.json.parseFromSliceLeaky(Value, a, json, .{ .allocate = .alloc_always });
    if (root != .object) return error.InvalidOutput;
    try checkDepth(root, 0);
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

test "immutable contract updates and the serialized address and bytecode are independent" {
    const t = std.testing;
    var out = try parse(t.allocator, example);
    defer out.deinit();
    const original = out.contract("a.sol", "C").?;
    var address: Contract.Address = @splat(0xaa);
    const updated = original.withAddress(address).withCreationBytecode(null).withDeployedBytecode(.fromBytes(&.{ 0, 255 }));
    address[0] = 0;
    const bytes = try updated.toJson(t.allocator);
    defer t.allocator.free(bytes);
    const parsed = try std.json.parseFromSlice(Value, t.allocator, bytes, .{});
    defer parsed.deinit();
    try t.expectEqualStrings("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", text(parsed.value, "address").?);
    try t.expect(field(parsed.value, "creationBytecode") == null);
    const deployed = field(parsed.value, "deployedBytecode").?;
    try t.expectEqualStrings("0x00ff", text(deployed, "hex").?);
    try t.expectEqual(255, field(deployed, "bytes").?.array.items[1].integer);
    try t.expect(original.creation_bytecode != null and original.address == null and original.deployed_bytecode == null);
}

test "reject deeply nested backend data before serialization" {
    try std.testing.expectError(error.OutputTooDeep, parse(std.testing.allocator, "{\"sources\":{},\"extra\":" ++ @as([220]u8, @splat('[')) ++ "0" ++ @as([220]u8, @splat(']')) ++ "}"));
}

// Generate a well-formed linked object even when mutation of the raw
// response below would fail at the first byte of the JSON parser.
fn checkLinkedObject(bytes: String) !void {
    if (bytes.len < 20) return;
    const t = std.testing;
    const hex = try Bytecode.fromBytes(bytes).toHex(t.allocator);
    defer t.allocator.free(hex);
    const refs = .{ .@"L.sol" = .{ .L = .{.{ .start = bytes.len - 20, .length = 20 }} } };
    const code = .{ .object = hex[2..], .linkReferences = refs };
    const response = .{ .contracts = .{ .@"A.sol" = .{ .A = .{ .evm = .{ .bytecode = code } } } } };
    const raw = try std.json.Stringify.valueAlloc(t.allocator, response, .{});
    defer t.allocator.free(raw);
    var out = try parse(t.allocator, raw);
    defer out.deinit();
    try t.expectEqualSlices(u8, bytes, out.contract("A.sol", "A").?.creation_bytecode.?.bytes);
}

test "fuzz compiler responses and decoded contract projections" {
    try std.testing.fuzz({}, struct {
        fn run(_: void, smith: *std.testing.Smith) !void {
            const t = std.testing;
            var buf: [4096]u8 = undefined;
            const len = smith.sliceWithHash(&buf, 0x8212);
            try checkLinkedObject(buf[0..len]);
            var out = parse(t.allocator, buf[0..len]) catch |err| switch (err) {
                error.OutOfMemory => return err,
                else => return,
            };
            defer out.deinit();
            for (out.contracts) |item| {
                try t.expect(out.contract(item.source_path, item.name) != null);
                const encoded = try item.toJson(t.allocator);
                defer t.allocator.free(encoded);
                const json = try std.json.parseFromSlice(Value, t.allocator, encoded, .{});
                defer json.deinit();
                try t.expectEqualStrings(item.name, text(json.value, "name").?);
            }
        }
    }.run, .{ .corpus = &.{ example, "{\"sources\":{}}", "{\"errors\":[{\"severity\":\"error\",\"message\":\"bad\"}]}" } });
}

test "named library placeholders preserve sparse artifacts without link references" {
    const t = std.testing;
    var out = try parse(t.allocator,
        \\{"contracts":{"A.sol":{"A":{"abi":[],"evm":{"bytecode":{"object":"60__L.sol:L_______________________________00"},"deployedBytecode":{"object":"00__L.sol:L_______________________________","linkReferences":{}}}}}}}
    );
    defer out.deinit();
    const c = out.contract("A.sol", "A").?;
    try t.expect(c.abi != null);
    try t.expect(c.creation_bytecode == null and c.deployed_bytecode == null);
    try t.expectError(error.InvalidCharacter, Bytecode.fromHex(t.allocator, "__L.sol:L_______________________________"));
}

test "already linked bytecode retains its bytes when relocation offsets are present" {
    const t = std.testing;
    var out = try parse(t.allocator,
        \\{"contracts":{"A.sol":{"A":{"evm":{"bytecode":{"object":"73111111111111111111111111111111111111111100","linkReferences":{"L.sol":{"L":[{"start":1,"length":20}]}}}}}}}}
    );
    defer out.deinit();
    const code = out.contract("A.sol", "A").?.creation_bytecode.?.bytes;
    try t.expectEqual(22, code.len);
    for (code[1..21]) |byte| try t.expectEqual(0x11, byte);
}

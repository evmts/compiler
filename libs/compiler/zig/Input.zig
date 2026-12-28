const std = @import("std");
const Allocator = std.mem.Allocator;
const Json = std.json.Stringify;
const String = []const u8;

pub const Language = enum {
    solidity,
    yul,
    vyper,
    solidity_ast,

    pub fn fromPath(path: String) !Language {
        const ext = std.fs.path.extension(path);
        if (std.ascii.eqlIgnoreCase(ext, ".sol")) return .solidity;
        if (std.ascii.eqlIgnoreCase(ext, ".yul")) return .yul;
        if (std.ascii.eqlIgnoreCase(ext, ".vy") or std.ascii.eqlIgnoreCase(ext, ".vyi")) return .vyper;
        if (std.ascii.eqlIgnoreCase(ext, ".json")) return .solidity_ast;
        return error.UnknownLanguage;
    }

    pub fn virtualName(self: Language) String {
        return switch (self) {
            .solidity, .solidity_ast => "__VIRTUAL__.sol",
            .yul => "__VIRTUAL__.yul",
            .vyper => "__VIRTUAL__.vy",
        };
    }

    fn name(self: Language) String {
        return switch (self) {
            .solidity => "Solidity",
            .yul => "Yul",
            .vyper => "Vyper",
            .solidity_ast => "SolidityAST",
        };
    }
};

/// Paths are standard JSON source unit names, not filesystem writes.
/// For solidity_ast, content is one serialized source-unit object.
pub const Source = struct { path: String, content: String };

pub const Settings = struct {
    pub const Optimizer = struct { enabled: bool = false, runs: u32 = 200 };
    optimizer: ?Optimizer = null,
    evm_version: ?String = null,
    via_ir: ?bool = null,
    metadata_hash: ?enum { none, ipfs, bzzr1 } = null,
    /// null inherits the project mappings. An empty slice explicitly clears them.
    remappings: ?[]const String = null,
    /// Foundry treats non-.sol paths as directories. Use .solc to keep
    /// literal prefixes and destinations, including generated file aliases.
    remapping_format: enum { foundry, solc } = .foundry,
    parse_only: bool = false,
    /// Complete standard JSON settings, including outputSelection. Use for
    /// backend-specific options. Mutually exclusive with typed overrides.
    json: ?String = null,

    fn validate(self: Settings, allocator: Allocator, language: Language) !void {
        const solc_settings = self.optimizer != null or self.via_ir != null or
            self.metadata_hash != null or self.remappings != null or self.parse_only;
        if (language == .vyper and solc_settings) return error.InvalidSettings;
        if (self.json) |json| {
            if (solc_settings or self.evm_version != null) return error.ConflictingSettings;
            if (!try isObject(allocator, json)) return error.InvalidSettings;
        }
        if (self.evm_version) |v| try checkString(v);
        for (self.remappings orelse &.{}) |v| try checkString(v);
    }

    /// Use a scratch arena for this temporary standard JSON object.
    pub fn standardObject(self: Settings, a: Allocator) !std.json.Value {
        var buf: std.Io.Writer.Allocating = .init(a);
        var j: Json = .{ .writer = &buf.writer };
        try self.validate(a, .solidity);
        try self.write(&j, .solidity);
        return try std.json.parseFromSliceLeaky(std.json.Value, a, buf.written(), .{});
    }

    fn write(self: Settings, j: *Json, language: Language) !void {
        if (self.json) |raw| return writeRaw(j, raw);
        try j.beginObject();
        if (language != .vyper) {
            try j.objectField("optimizer");
            try j.write(self.optimizer orelse Optimizer{});
            if (self.via_ir) |via| {
                try j.objectField("viaIR");
                try j.write(via);
            }
            if (self.metadata_hash) |hash| {
                try j.objectField("metadata");
                try j.write(.{ .bytecodeHash = @tagName(hash) });
            }
            if (self.remappings) |mappings| {
                try j.objectField("remappings");
                try j.write(mappings);
            }
            if (self.parse_only) {
                try j.objectField("stopAfter");
                try j.write("parsing");
            }
        }
        if (self.evm_version) |version| {
            try j.objectField("evmVersion");
            try j.write(version);
        }
        try j.objectField("outputSelection");
        if (self.parse_only) {
            try writeRaw(j,
                \\{"*":{"":["ast"]}}
            );
        } else if (language == .vyper) {
            try writeRaw(j,
                \\{"*":["abi","evm.bytecode.object","evm.deployedBytecode.object","evm.methodIdentifiers","ast"]}
            );
        } else {
            try writeRaw(j,
                \\{"*":{"":["ast"],"*":["abi","evm.bytecode.object","evm.bytecode.sourceMap","evm.bytecode.linkReferences","evm.deployedBytecode.object","evm.deployedBytecode.sourceMap","evm.deployedBytecode.linkReferences","evm.deployedBytecode.immutableReferences","evm.methodIdentifiers"]}}
            );
        }
        try j.endObject();
    }
};

fn isObject(allocator: Allocator, bytes: String) !bool {
    const parsed = std.json.parseFromSlice(std.json.Value, allocator, bytes, .{}) catch |err| switch (err) {
        error.OutOfMemory => return err,
        else => return false,
    };
    defer parsed.deinit();
    return parsed.value == .object;
}

fn checkString(s: String) !void {
    if (!std.unicode.utf8ValidateSlice(s)) return error.InvalidUtf8;
}

fn writeRaw(j: *Json, raw: String) !void {
    try j.beginWriteRaw();
    try j.writer.writeAll(raw);
    j.endWriteRaw();
}

pub fn encode(allocator: Allocator, language: Language, sources: []const Source, settings: Settings) ![]u8 {
    if (sources.len == 0) return error.EmptySources;
    try settings.validate(allocator, language);
    var names: std.StringHashMapUnmanaged(void) = .empty;
    defer names.deinit(allocator);
    for (sources, 0..) |source, i| {
        if (source.path.len == 0 or std.mem.findScalar(u8, source.path, 0) != null) return error.InvalidPath;
        try checkString(source.path);
        try checkString(source.content);
        // Avoid a hash table allocation on the common one- and two-file paths.
        if (sources.len <= 4) {
            for (sources[0..i]) |prior| {
                if (std.mem.eql(u8, prior.path, source.path)) return error.DuplicateSource;
            }
        } else if ((try names.getOrPut(allocator, source.path)).found_existing) return error.DuplicateSource;
        if (language == .solidity_ast and !try isObject(allocator, source.content)) return error.InvalidAst;
    }
    var capacity: usize = 384;
    for (sources) |source| capacity +|= source.path.len +| source.content.len +| 20;
    var buffer = try std.Io.Writer.Allocating.initCapacity(allocator, capacity);
    defer buffer.deinit();
    var j: Json = .{ .writer = &buffer.writer };
    writeInput(&j, language, sources, settings) catch return error.OutOfMemory;
    return buffer.toOwnedSlice();
}

pub fn isVyperInterface(path: String) bool {
    return std.ascii.eqlIgnoreCase(std.fs.path.extension(path), ".vyi");
}

fn writeInput(j: *Json, language: Language, sources: []const Source, settings: Settings) !void {
    try j.beginObject();
    try j.objectField("language");
    try j.write(language.name());
    try j.objectField("sources");
    try j.beginObject();
    var interfaces = false;
    for (sources) |source| {
        if (language == .vyper and isVyperInterface(source.path)) {
            interfaces = true;
            continue;
        }
        try j.objectField(source.path);
        try j.beginObject();
        if (language == .solidity_ast) {
            try j.objectField("ast");
            try writeRaw(j, source.content);
        } else {
            try j.objectField("content");
            try j.write(source.content);
        }
        try j.endObject();
    }
    try j.endObject();
    if (interfaces) {
        try j.objectField("interfaces");
        try j.beginObject();
        for (sources) |source| {
            if (!isVyperInterface(source.path)) continue;
            try j.objectField(source.path);
            try j.write(.{ .content = source.content });
        }
        try j.endObject();
    }
    try j.objectField("settings");
    try settings.write(j, language);
    try j.endObject();
}

test "reject duplicate paths, ambiguous settings and invalid raw JSON before execution" {
    const t = std.testing;
    const a = t.allocator;
    const s: Source = .{ .path = "a.sol", .content = "[]" };
    try t.expectError(error.EmptySources, encode(a, .solidity, &.{}, .{}));
    try t.expectError(error.DuplicateSource, encode(a, .solidity, &.{ s, s }, .{}));
    const many = [_]Source{
        .{ .path = "a", .content = "" },
        .{ .path = "b", .content = "" },
        .{ .path = "c", .content = "" },
        .{ .path = "d", .content = "" },
        .{ .path = "a", .content = "" },
    };
    try t.expectError(error.DuplicateSource, encode(a, .solidity, &many, .{}));
    try t.expectError(error.InvalidAst, encode(a, .solidity_ast, &.{s}, .{}));
    try t.expectError(error.InvalidSettings, encode(a, .vyper, &.{s}, .{ .optimizer = .{} }));
    try t.expectError(error.ConflictingSettings, encode(a, .solidity, &.{s}, .{ .json = "{}", .via_ir = true }));
    for ([_]String{ "[]", "{} ,\"sources\":{}", "{\"x\":1,\"x\":2}" }) |bad| {
        try t.expectError(error.InvalidSettings, encode(a, .solidity, &.{s}, .{ .json = bad }));
    }
}

fn checkEncoding(input: String) !void {
    const t = std.testing;
    const source: Source = .{ .path = "a/\"quoted\".sol", .content = input };
    const request = encode(t.allocator, .solidity, &.{source}, .{}) catch |err| switch (err) {
        error.InvalidUtf8 => {
            try t.expect(!std.unicode.utf8ValidateSlice(input));
            return;
        },
        else => return err,
    };
    defer t.allocator.free(request);
    const parsed = try std.json.parseFromSlice(std.json.Value, t.allocator, request, .{});
    defer parsed.deinit();
    const map = parsed.value.object.get("sources").?.object;
    try t.expectEqual(1, map.count());
    try t.expectEqualStrings(input, map.get(source.path).?.object.get("content").?.string);
}

test "fuzz standard JSON encoding, including invalid UTF-8 and injection attempts" {
    try std.testing.fuzz({}, struct {
        fn run(_: void, smith: *std.testing.Smith) !void {
            var buf: [4096]u8 = undefined;
            const len = smith.sliceWithHash(&buf, 0x812d);
            try checkEncoding(buf[0..len]);
        }
    }.run, .{ .corpus = &.{ "\x00\n\"\\🦎", "\"}},\"settings\":{", "\x80", "\xff" } });
}

//! Mirror the language and release gates in foundry-compilers 0.19.5.
//! Adjust before encoding so memoization, disk keys and build records all
//! describe exactly the input seen by solc.
const std = @import("std");
const Input = @import("Input.zig");
const Version = std.SemanticVersion;
const Value = std.json.Value;
const String = []const u8;
const Allocator = std.mem.Allocator;

const Fork = struct { name: String, minor: usize, patch: usize };
const forks = [_]Fork{
    .{ .name = "byzantium", .minor = 4, .patch = 21 },
    .{ .name = "constantinople", .minor = 4, .patch = 22 },
    .{ .name = "petersburg", .minor = 5, .patch = 5 },
    .{ .name = "istanbul", .minor = 5, .patch = 14 },
    .{ .name = "berlin", .minor = 8, .patch = 5 },
    .{ .name = "london", .minor = 8, .patch = 7 },
    .{ .name = "paris", .minor = 8, .patch = 18 },
    .{ .name = "shanghai", .minor = 8, .patch = 20 },
    .{ .name = "cancun", .minor = 8, .patch = 24 },
    .{ .name = "prague", .minor = 8, .patch = 27 },
    .{ .name = "osaka", .minor = 8, .patch = 29 },
};

// Only an inferred profile must use a fork known to our adapter.
// Explicit requests still reach the installed compiler unchanged.
pub fn knownFork(name: String) bool {
    for ([_]String{ "homestead", "tangerineWhistle", "spuriousDragon" }) |legacy| {
        if (std.mem.eql(u8, name, legacy)) return true;
    }
    for (forks) |fork| if (std.mem.eql(u8, name, fork.name)) return true;
    return false;
}

fn older(v: Version, minor: usize, patch: usize) bool {
    return v.order(.{ .major = 0, .minor = minor, .patch = patch }) == .lt;
}

fn supportedFork(v: Version, requested: String) ?String {
    if (older(v, 4, 21)) return null;
    var latest: ?String = null;
    for (forks) |fork| {
        if (!older(v, fork.minor, fork.patch)) latest = fork.name;
        if (std.mem.eql(u8, requested, fork.name)) return latest;
    }
    // Do not silently replace misspellings or future extensions.
    return requested;
}

fn field(obj: ?*Value, name: String) ?*Value {
    const value = obj orelse return null;
    return if (value.* == .object) value.object.getPtr(name) else null;
}

fn drop(obj: ?*Value, name: String) void {
    const value = obj orelse return;
    if (value.* == .object) _ = value.object.orderedRemove(name);
}

fn adjustJson(obj: *Value, v: Version) void {
    if (field(obj, "evmVersion")) |evm| {
        if (evm.* == .string) {
            if (supportedFork(v, evm.string)) |name| evm.string = name else drop(obj, "evmVersion");
        }
    }
    if (older(v, 6, 0)) {
        drop(field(obj, "metadata"), "bytecodeHash");
        drop(obj, "debug");
    }
    if (older(v, 7, 3)) drop(obj, "stopAfter");
    if (older(v, 7, 5)) drop(obj, "viaIR");
    if (older(v, 8, 5)) drop(field(field(obj, "optimizer"), "details"), "inliner");
    if (older(v, 8, 7)) drop(obj, "modelChecker");
    const checker = field(obj, "modelChecker");
    if (older(v, 8, 10)) {
        drop(field(obj, "debug"), "debugInfo");
        drop(checker, "invariants");
    }
    if (older(v, 8, 18)) {
        drop(field(obj, "metadata"), "appendCBOR");
        if (field(checker, "solvers")) |solvers| {
            if (solvers.* == .array) {
                var count: usize = 0;
                for (solvers.array.items) |item| {
                    if (item == .string and std.mem.eql(u8, item.string, "eld")) continue;
                    solvers.array.items[count] = item;
                    count += 1;
                }
                solvers.array.items.len = count;
            }
        }
    }
    if (older(v, 8, 20)) {
        drop(checker, "showProvedSafe");
        drop(checker, "showUnsupported");
    }
}

// The binding accepts both native Vyper output lists and Foundry's
// nested Solidity selectors. Only the latter need the Rust adapter's
// exclusions. Do not remove a native Vyper source map on request.
fn vyperSelection(selection: *Value) !void {
    if (selection.* != .object) return;
    for (selection.object.values()) |*group| {
        if (group.* != .object) continue;
        for (group.object.values()) |*outputs| {
            if (outputs.* != .array) continue;
            if (outputs.array.items.len == 0) try outputs.array.append(.{ .string = "abi" });
            var count: usize = 0;
            items: for (outputs.array.items) |item| {
                if (item == .string) {
                    for ([_]String{ "evm.bytecode.sourceMap", "evm.deployedBytecode.sourceMap", "evm.bytecode.linkReferences", "evm.deployedBytecode.linkReferences", "evm.deployedBytecode.immutableReferences" }) |unsupported| {
                        if (std.mem.eql(u8, item.string, unsupported)) continue :items;
                    }
                }
                outputs.array.items[count] = item;
                count += 1;
            }
            outputs.array.items.len = count;
        }
    }
}

fn needsSlash(value: String) bool {
    return !std.mem.endsWith(u8, value, "/") and !std.mem.endsWith(u8, value, ".sol");
}

// foundry-compilers-artifacts-solc 0.19.5 Remapping::fmt treats both
// sides as directory prefixes unless they are explicit Solidity files.
// Context strings are prefixes of the importing unit and keep their spelling.
pub fn remapping(a: Allocator, rule: String) !String {
    const equal = std.mem.findScalar(u8, rule, '=') orelse return rule;
    const lhs = rule[0..equal];
    const target = rule[equal + 1 ..];
    // Translating an absolute project-root destination produces an
    // empty destination, which strips the prefix in standard JSON.
    if (target.len == 0 or lhs.len == 0) return rule;
    const name = if (std.mem.findScalar(u8, lhs, ':')) |colon| lhs[colon + 1 ..] else lhs;
    if (name.len == 0) return rule;
    const prefix = if (lhs[0] == ':') lhs[1..] else lhs;
    const add_left = needsSlash(name);
    const add_right = needsSlash(target);
    if (!add_left and !add_right and prefix.len == lhs.len) return rule;
    return std.mem.concat(a, u8, &.{ prefix, if (add_left) "/=" else "=", target, if (add_right) "/" else "" });
}

// Project resolution may add exact aliases for supplied files. They
// are already solc mappings, even for .SOL or extensionless inputs.
// Require both an absolute/relative spelling pair and a matching unit.
fn sourceAlias(rule: String, sources: []const Input.Source) bool {
    const equal = std.mem.findScalar(u8, rule, '=') orelse return false;
    const absolute = rule[0..equal];
    const unit = rule[equal + 1 ..];
    if (unit.len == 0 or !needsSlash(unit) or absolute.len <= unit.len or !std.fs.path.isAbsolute(absolute)) return false;
    if (!std.mem.endsWith(u8, absolute, unit) or !std.fs.path.isSep(absolute[absolute.len - unit.len - 1])) return false;
    for (sources) |source| if (std.mem.eql(u8, source.path, unit)) return true;
    return false;
}

pub fn encode(a: Allocator, language: Input.Language, sources: []const Input.Source, settings: Input.Settings, version: ?Version) ![]u8 {
    const normalize = if (version) |v| older(v, 8, 29) else false;
    if (language == .vyper) {
        if (settings.json != null) {
            var arena = std.heap.ArenaAllocator.init(a);
            defer arena.deinit();
            const scratch = arena.allocator();
            var obj = try settings.standardObject(scratch);
            const selection = field(&obj, "outputSelection");
            if (selection) |value| try vyperSelection(value);
            for (sources) |unit| {
                if (Input.isVyperInterface(unit.path)) drop(selection, unit.path);
            }
            const json = try std.json.Stringify.valueAlloc(scratch, obj, .{});
            return Input.encode(a, language, sources, .{ .json = json });
        }
        return Input.encode(a, language, sources, settings);
    }
    const has_mappings = if (settings.json) |raw| std.mem.find(u8, raw, "\"remappings\"") != null else settings.remappings != null and settings.remappings.?.len != 0;
    if (language != .yul and !normalize and !has_mappings) return Input.encode(a, language, sources, settings);
    var arena = std.heap.ArenaAllocator.init(a);
    defer arena.deinit();
    const scratch = arena.allocator();
    var adjusted = settings;
    if (settings.json == null) {
        if (language == .yul) {
            adjusted.remappings = null;
        } else if (settings.remappings) |rules| {
            const formatted = try scratch.alloc(String, rules.len);
            for (rules, formatted) |rule, *out| out.* = try remapping(scratch, rule);
            adjusted.remappings = formatted;
        }
        if (version) |v| {
            if (settings.evm_version) |evm| adjusted.evm_version = supportedFork(v, evm);
            if (older(v, 6, 0)) adjusted.metadata_hash = null;
            if (older(v, 7, 3)) adjusted.parse_only = false;
            if (older(v, 7, 5)) adjusted.via_ir = null;
        }
        return Input.encode(a, language, sources, adjusted);
    }
    var obj = try settings.standardObject(scratch);
    if (language == .yul) {
        drop(&obj, "remappings");
    } else if (field(&obj, "remappings")) |rules| {
        if (rules.* == .array) for (rules.array.items) |*rule| {
            if (rule.* == .string and !sourceAlias(rule.string, sources)) rule.string = try remapping(scratch, rule.string);
        };
    }
    if (version) |v| adjustJson(&obj, v);
    const raw = try std.json.Stringify.valueAlloc(scratch, obj, .{});
    return Input.encode(a, language, sources, .{ .json = raw });
}

test "every solc release boundary keeps supported forks and caps later targets" {
    const t = std.testing;
    for (forks, 0..) |release, index| {
        const version: Version = .{ .major = 0, .minor = release.minor, .patch = release.patch };
        for (forks, 0..) |requested, i| {
            try t.expectEqualStrings(forks[@min(i, index)].name, supportedFork(version, requested.name).?);
        }
        try t.expectEqualStrings("unknown", supportedFork(version, "unknown").?);
    }
}

test "language and version gates apply to raw and typed input before keying" {
    const t = std.testing;
    const version = try Version.parse("0.8.17");
    const source = [_]Input.Source{.{ .path = "A.yul", .content = "{}" }};
    const json =
        \\{"evmVersion":"prague","remappings":["a=b"],"metadata":{"appendCBOR":false,"bytecodeHash":"none"},"modelChecker":{"solvers":["eld","z3"],"showUnsupported":true}}
    ;
    for ([_]Input.Settings{ .{ .json = json }, .{ .evm_version = "prague", .remappings = &.{"a=b"}, .metadata_hash = .none } }) |settings| {
        const encoded = try encode(t.allocator, .yul, &source, settings, version);
        defer t.allocator.free(encoded);
        try t.expect(std.mem.find(u8, encoded, "\"london\"") != null);
        try t.expect(std.mem.find(u8, encoded, "\"bytecodeHash\"") != null);
        for ([_]String{ "remappings", "appendCBOR", "showUnsupported", "\"eld\"" }) |removed| {
            try t.expect(std.mem.find(u8, encoded, removed) == null);
        }
    }
}

test "Vyper interfaces never become contracts or explicit output targets" {
    const t = std.testing;
    const sources = [_]Input.Source{
        .{ .path = "pkg/A.vyi", .content = "iface" },
        .{ .path = "B.vy", .content = "code" },
        .{ .path = "C.vyi", .content = "other" },
    };
    const settings = Input.Settings{ .json =
        \\{"outputSelection":{"pkg/A.vyi":["abi"],"B.vy":["abi"],"C.vyi":["abi"]}}
    };
    const encoded = try encode(t.allocator, .vyper, &sources, settings, null);
    defer t.allocator.free(encoded);
    const result = try std.json.parseFromSlice(Value, t.allocator, encoded, .{});
    defer result.deinit();
    const object = result.value.object;
    const contracts = object.get("sources").?.object;
    const interfaces = object.get("interfaces").?.object;
    const outputs = object.get("settings").?.object.get("outputSelection").?.object;
    try t.expectEqual(1, contracts.count());
    try t.expectEqual(1, outputs.count());
    try t.expectEqual(2, interfaces.count());
    try t.expect(contracts.contains("B.vy") and outputs.contains("B.vy"));
    try t.expectEqualStrings("iface", interfaces.get("pkg/A.vyi").?.object.get("content").?.string);
    try t.expectEqualStrings("other", interfaces.get("C.vyi").?.object.get("content").?.string);
}

test "Vyper strips unsupported Foundry selectors and preserves native output lists" {
    const t = std.testing;
    const input = Input.Settings{ .json =
        \\{"outputSelection":{"A.vy":{"*":["abi","evm.bytecode.sourceMap","evm.bytecode.linkReferences","evm.deployedBytecode.sourceMap","evm.deployedBytecode.linkReferences","evm.deployedBytecode.immutableReferences"],"Other":[]},"B.vy":["evm.bytecode.sourceMap"]}}
    };
    const encoded = try encode(t.allocator, .vyper, &.{ .{ .path = "A.vy", .content = "x: uint256" }, .{ .path = "B.vy", .content = "y: uint256" } }, input, null);
    defer t.allocator.free(encoded);
    const result = try std.json.parseFromSlice(Value, t.allocator, encoded, .{});
    defer result.deinit();
    const files = result.value.object.get("settings").?.object.get("outputSelection").?.object;
    for (files.get("A.vy").?.object.values()) |group| {
        try t.expectEqual(1, group.array.items.len);
        try t.expectEqualStrings("abi", group.array.items[0].string);
    }
    try t.expectEqualStrings("evm.bytecode.sourceMap", files.get("B.vy").?.array.items[0].string);
}

test "directory remappings keep context, file targets and project-root stripping" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    for ([_]String{ "pkg=vendor", "src:pkg/=vendor", "X.sol=src/Y.sol", "pkg/=", ":pkg=vendor/" }, [_]String{ "pkg/=vendor/", "src:pkg/=vendor/", "X.sol=src/Y.sol", "pkg/=", "pkg/=vendor/" }) |raw, expected| {
        const normalized = try remapping(arena.allocator(), raw);
        try t.expectEqualStrings(expected, normalized);
        try t.expectEqualStrings(expected, try remapping(arena.allocator(), normalized));
    }
}

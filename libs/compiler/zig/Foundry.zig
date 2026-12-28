//! Foundry project configuration: profiles, environment overrides, compiler
//! settings and library remappings. The rules follow foundry-config 1.5.1.
//! Reads files only. Never runs a tool or a compiler named by a project.
const std = @import("std");
const toml = @import("toml");
const copy = @import("ast/tree.zig").copy;
const Allocator = std.mem.Allocator;
const Io = std.Io;
const Dir = Io.Dir;
const Value = std.json.Value;
const Object = std.json.ObjectMap;
const String = []const u8;
const path = std.fs.path;

/// Values the caller took from its process. The compiler never reads the
/// environment itself, so a Zig caller opts in to each of them.
pub const Environment = struct {
    /// Holds .foundry/foundry.toml, the user's global configuration.
    home: ?String = null,
    /// FOUNDRY_* and DAPP_* variables. Other names are ignored.
    variables: std.json.ArrayHashMap(String) = .{},

    fn get(self: Environment, name: String) ?String {
        return self.variables.map.get(name);
    }
};

/// Unknown keys in these tables are dropped, as Foundry does.
pub const OptimizerDetails = struct {
    peephole: ?bool = null,
    inliner: ?bool = null,
    jumpdestRemover: ?bool = null,
    orderLiterals: ?bool = null,
    deduplicate: ?bool = null,
    cse: ?bool = null,
    constantOptimizer: ?bool = null,
    simpleCounterForLoopUncheckedIncrement: ?bool = null,
    yul: ?bool = null,
    yulDetails: ?struct { stackAllocation: ?bool = null, optimizerSteps: ?String = null } = null,
};

pub const ModelChecker = struct {
    contracts: ?std.json.ArrayHashMap([]const String) = null,
    engine: ?enum { all, bmc, chc, none } = null,
    timeout: ?u64 = null,
    targets: ?[]const String = null,
    invariants: ?[]const String = null,
    solvers: ?[]const String = null,
    showUnproved: ?bool = null,
    showUnsupported: ?bool = null,
    showProvedSafe: ?bool = null,
    divModWithSlacks: ?bool = null,
    extCalls: ?String = null,
    bmcLoopIterations: ?u64 = null,
};

pub const Profile = struct {
    src: ?String = null,
    out: ?String = null,
    @"test": String = "test",
    script: String = "script",
    cache_path: String = "cache",
    libs: ?[]const String = null,
    remappings: []const String = &.{},
    auto_detect_remappings: bool = true,
    include_paths: []const String = &.{},
    allow_paths: []const String = &.{},
    skip: []const String = &.{},
    solc_version: ?String = null,
    solc: ?String = null,
    evm_version: ?String = null,
    evm: struct { version: ?String = null } = .{},
    optimizer: ?bool = null,
    optimizer_runs: ?u32 = null,
    optimizer_details: ?OptimizerDetails = null,
    via_ir: ?bool = null,
    libraries: []const String = &.{},
    bytecode_hash: ?enum { ipfs, bzzr1, none } = null,
    cbor_metadata: ?bool = null,
    use_literal_content: ?bool = null,
    revert_strings: ?enum { default, strip, debug, verboseDebug } = null,
    model_checker: ?ModelChecker = null,

    /// Settings beyond the typed ones, as standard JSON. Null when the
    /// project sets none, which keeps the compact typed request.
    pub fn standard(self: Profile, a: Allocator, rules: []const String) !?Value {
        var result: Object = .empty;
        const optimize = self.optimizer orelse true;
        if (optimize) if (self.optimizer_details) |details| {
            var optimizer: Object = .empty;
            try optimizer.put(a, "enabled", .{ .bool = true });
            try optimizer.put(a, "runs", .{ .integer = self.optimizer_runs orelse 200 });
            try optimizer.put(a, "details", try value(a, details));
            try result.put(a, "optimizer", .{ .object = optimizer });
        };
        var metadata: Object = .empty;
        if (self.bytecode_hash) |hash| try metadata.put(a, "bytecodeHash", .{ .string = @tagName(hash) });
        if (self.cbor_metadata) |append| try metadata.put(a, "appendCBOR", .{ .bool = append });
        if (self.use_literal_content) |literal| try metadata.put(a, "useLiteralContent", .{ .bool = literal });
        if (metadata.count() != 0) try result.put(a, "metadata", .{ .object = metadata });
        if (self.revert_strings) |mode| {
            var debug: Object = .empty;
            try debug.put(a, "revertStrings", .{ .string = @tagName(mode) });
            try result.put(a, "debug", .{ .object = debug });
        }
        if (self.model_checker) |checker| {
            var settings = checker;
            // Without a selection solc checks every target. Foundry asks for assertions.
            if (settings.targets == null) settings.targets = &.{"assert"};
            try result.put(a, "modelChecker", try value(a, settings));
        }
        if (self.libraries.len != 0) try result.put(a, "libraries", .{ .object = try linked(a, self.libraries, rules) });
        return if (result.count() == 0) null else .{ .object = result };
    }
};

fn value(a: Allocator, typed: anytype) !Value {
    const text = try std.json.Stringify.valueAlloc(a, typed, .{ .emit_null_optional_fields = false });
    return std.json.parseFromSliceLeaky(Value, a, text, .{});
}

// "file:Library:address". The file may start with a remapping prefix.
fn linked(a: Allocator, libraries: []const String, rules: []const String) !Object {
    var files: Object = .empty;
    for (libraries) |entry| {
        var parts = std.mem.splitScalar(u8, entry, ':');
        const file = parts.first();
        const name = parts.next() orelse return error.InvalidFoundryLibrary;
        const address = parts.next() orelse return error.InvalidFoundryLibrary;
        if (parts.next() != null or file.len == 0 or name.len == 0) return error.InvalidFoundryLibrary;
        var unit = if (std.mem.startsWith(u8, file, "./")) file[2..] else file;
        var longest: usize = 0;
        for (rules) |raw| {
            const rule = Rule.parse(raw) orelse continue;
            if (rule.context.len != 0 or rule.name.len <= longest or !std.mem.startsWith(u8, file, rule.name)) continue;
            longest = rule.name.len;
            unit = try std.mem.concat(a, u8, &.{ rule.target, file[rule.name.len..] });
        }
        const slot = try files.getOrPut(a, unit);
        if (!slot.found_existing) slot.value_ptr.* = .{ .object = .empty };
        try slot.value_ptr.object.put(a, name, .{ .string = address });
    }
    return files;
}

/// Read the selected profile of a project. Later sources win: the global
/// file, the project file and then variables. Each file contributes its
/// default profile before the selected one. All results live in the arena `a`.
pub fn load(a: Allocator, io: Io, dir: Dir, env: Environment) !Profile {
    var merged: Object = .empty;
    if (env.home) |home| if (home.len != 0) {
        const global = try path.join(a, &.{ home, ".foundry", "foundry.toml" });
        if (path.isAbsolute(global)) try mergeFile(a, io, &merged, Dir.cwd(), global, env, false);
    };
    if (env.get("FOUNDRY_CONFIG")) |file| {
        try mergeFile(a, io, &merged, Dir.cwd(), file, env, true);
    } else try mergeFile(a, io, &merged, dir, "foundry.toml", env, false);
    try mergeVariables(a, &merged, env);
    var profile = std.json.parseFromValueLeaky(Profile, a, .{ .object = merged }, .{ .ignore_unknown_fields = true }) catch |err| switch (err) {
        error.OutOfMemory => return err,
        else => return error.InvalidFoundryConfig,
    };
    // Resolve defaults only for absent fields, including an explicit empty
    // libs. Foundry also recognizes Hardhat-style directories.
    if (profile.src == null) profile.src = if (!try hasDir(dir, io, "src") and try hasDir(dir, io, "contracts")) "contracts" else "src";
    if (profile.out == null) profile.out = if (!try hasDir(dir, io, "out") and try hasDir(dir, io, "artifacts")) "artifacts" else "out";
    if (profile.libs == null) profile.libs = if (try hasDir(dir, io, "node_modules"))
        if (try hasDir(dir, io, "lib")) &.{ "lib", "node_modules" } else &.{"node_modules"}
    else
        &.{"lib"};
    return profile;
}

fn hasDir(dir: Dir, io: Io, name: String) !bool {
    const opened = dir.openDir(io, name, .{}) catch |err| switch (err) {
        error.FileNotFound, error.NotDir => return false,
        else => return err,
    };
    opened.close(io);
    return true;
}

fn readFile(a: Allocator, io: Io, dir: Dir, name: String) !?String {
    return dir.readFileAlloc(io, name, a, .limited(1024 * 1024)) catch |err| switch (err) {
        error.FileNotFound, error.NotDir => null,
        else => err,
    };
}

fn mergeFile(a: Allocator, io: Io, merged: *Object, dir: Dir, name: String, env: Environment, required: bool) !void {
    const selected = env.get("FOUNDRY_PROFILE") orelse "default";
    const root = try readConfig(a, io, dir, name, selected) orelse return if (required) error.FoundryConfigNotFound else {};
    const profiles = table(root, "profile");
    for ([_]String{ "default", selected }, 0..) |profile, i| {
        if (i == 1 and std.mem.eql(u8, profile, "default")) break;
        // A bare [default] table predates [profile.default].
        if (table(root, profile)) |section| try mergeProfile(a, merged, section);
        if (table(profiles orelse continue, profile)) |section| try mergeProfile(a, merged, section);
    }
}

fn table(parent: Object, name: String) ?Object {
    const found = parent.get(name) orelse return null;
    return if (found == .object) found.object else null;
}

// Read one file and the file that its selected profile extends.
fn readConfig(a: Allocator, io: Io, dir: Dir, name: String, selected: String) !?Object {
    const root = try parse(a, try readFile(a, io, dir, name) orelse return null);
    const local = table(table(root, "profile") orelse return root, selected) orelse return root;
    const Strategy = enum { @"extend-arrays", @"replace-arrays", @"no-collision" };
    const extends: struct { path: String, strategy: Strategy = .@"extend-arrays" } = switch (local.get("extends") orelse return root) {
        .string => |file| .{ .path = file },
        .object => |fields| .{
            .path = if (fields.get("path")) |file| (if (file == .string) file.string else return error.InvalidFoundryConfig) else return error.InvalidFoundryConfig,
            .strategy = if (fields.get("strategy")) |text| (if (text == .string) std.meta.stringToEnum(Strategy, text.string) else null) orelse return error.InvalidFoundryConfig else .@"extend-arrays",
        },
        else => return error.InvalidFoundryConfig,
    };
    const file = if (path.dirname(name)) |folder| try path.join(a, &.{ folder, extends.path }) else extends.path;
    var base = try parse(a, try readFile(a, io, dir, file) orelse return error.FoundryConfigNotFound);
    if (table(base, "profile")) |profiles| if (table(profiles, selected)) |inherited| {
        // A base cannot extend another file. This also stops a cycle.
        if (inherited.contains("extends")) return error.InvalidFoundryConfig;
        if (extends.strategy == .@"no-collision") for (local.keys()) |key| if (inherited.contains(key)) return error.InvalidFoundryConfig;
    };
    for (root.keys(), root.values()) |key, item| try put(a, &base, key, item, extends.strategy == .@"extend-arrays");
    return base;
}

fn parse(a: Allocator, bytes: String) !Object {
    var parser = toml.Parser(toml.Table).init(a);
    defer parser.deinit();
    // The nested parser arena is entirely backed by the caller's arena.
    const result = parser.parseString(bytes) catch |err| switch (err) {
        error.OutOfMemory => |e| return e,
        else => return error.InvalidFoundryConfig,
    };
    return object(a, result.value);
}

fn mergeProfile(a: Allocator, merged: *Object, section: Object) !void {
    for (section.keys(), section.values()) |key, item| {
        const name = try snakeCase(a, key);
        // Either spelling replaces a compiler pin from an earlier source.
        if (std.mem.eql(u8, name, "solc") and !section.contains("solc_version")) _ = merged.orderedRemove("solc_version");
        try put(a, merged, name, item, false);
    }
}

// Tables combine field by field. Every other value is replaced, except that
// an array can continue the array of a base file.
fn put(a: Allocator, target: *Object, key: String, item: Value, append: bool) error{OutOfMemory}!void {
    if (target.getPtr(key)) |prior| {
        if (item == .object and prior.* == .object) {
            for (item.object.keys(), item.object.values()) |name, field| try put(a, &prior.object, name, field, append);
            return;
        }
        if (append and item == .array and prior.* == .array) {
            for (item.array.items) |element| try prior.array.append(try copy(a, element));
            return;
        }
    }
    try target.put(a, key, try copy(a, item));
}

fn object(a: Allocator, source: toml.Table) error{OutOfMemory}!Object {
    var result: Object = .empty;
    var entries = source.iterator();
    while (entries.next()) |entry| try result.put(a, entry.key_ptr.*, try json(a, entry.value_ptr.*));
    return result;
}

fn json(a: Allocator, source: toml.Value) error{OutOfMemory}!Value {
    return switch (source) {
        .string => |v| .{ .string = v },
        .integer => |v| .{ .integer = v },
        .float => |v| .{ .float = v },
        .boolean => |v| .{ .bool = v },
        // No compiler setting is a date.
        .date, .time, .datetime => .null,
        .array => |array| blk: {
            var items: std.json.Array = .init(a);
            for (array.items) |item| try items.append(try json(a, item));
            break :blk .{ .array = items };
        },
        .table => |inner| .{ .object = try object(a, inner.*) },
    };
}

fn snakeCase(a: Allocator, key: String) !String {
    var result: std.ArrayList(u8) = .empty;
    for (key, 0..) |c, i| {
        if (std.ascii.isUpper(c) and i != 0) {
            const next = i + 1 < key.len and std.ascii.isLower(key[i + 1]);
            if (std.ascii.isLower(key[i - 1]) or std.ascii.isDigit(key[i - 1]) or (next and std.ascii.isUpper(key[i - 1]))) try result.append(a, '_');
        }
        try result.append(a, if (c == '-' or c == ' ') '_' else std.ascii.toLower(c));
    }
    return result.items;
}

fn mergeVariables(a: Allocator, merged: *Object, env: Environment) !void {
    const separate = [_]String{ "PROFILE", "CONFIG", "REMAPPINGS", "LIBRARIES", "FFI", "FS_PERMISSIONS" };
    for ([_]String{ "DAPP_", "FOUNDRY_" }) |prefix| {
        next: for (env.variables.map.keys(), env.variables.map.values()) |name, raw| {
            if (!std.mem.startsWith(u8, name, prefix)) continue;
            const key = name[prefix.len..];
            for (separate) |other| if (std.mem.eql(u8, key, other)) continue :next;
            const field = try std.ascii.allocLowerString(a, key);
            if (std.mem.eql(u8, field, "solc")) _ = merged.orderedRemove("solc_version");
            try merged.put(a, field, try variable(a, raw));
        }
        if (prefix[0] == 'F') break;
        if (env.get("DAPP_BUILD_OPTIMIZE_RUNS")) |runs| try merged.put(a, "optimizer_runs", try variable(a, runs));
        if (env.get("DAPP_BUILD_OPTIMIZE")) |on| {
            if (!std.mem.eql(u8, on, "0") and !std.mem.eql(u8, on, "1")) return error.InvalidFoundryConfig;
            try merged.put(a, "optimizer", .{ .bool = on[0] == '1' });
        }
        if (env.get("DAPP_LIBRARIES") orelse env.get("FOUNDRY_LIBRARIES")) |raw| {
            const items = std.mem.trim(u8, raw, " []");
            try merged.put(a, "libraries", try variable(a, try std.mem.concat(a, u8, &.{ "[", items, "]" })));
        }
    }
}

fn variable(a: Allocator, raw: String) error{OutOfMemory}!Value {
    const text = std.mem.trim(u8, raw, " \t\r\n");
    if (std.mem.eql(u8, text, "true")) return .{ .bool = true };
    if (std.mem.eql(u8, text, "false")) return .{ .bool = false };
    if (std.fmt.parseInt(i64, text, 10) catch null) |number| return .{ .integer = number };
    if (text.len >= 2 and text[0] == '[' and text[text.len - 1] == ']') {
        var items: std.json.Array = .init(a);
        var parts = std.mem.splitScalar(u8, text[1 .. text.len - 1], ',');
        while (parts.next()) |part| {
            if (std.mem.trim(u8, part, " \t\r\n").len != 0) try items.append(try variable(a, part));
        }
        return .{ .array = items };
    }
    if (text.len >= 2 and (text[0] == '"' or text[0] == '\'') and text[text.len - 1] == text[0]) return .{ .string = text[1 .. text.len - 1] };
    return .{ .string = text };
}

const Rule = struct {
    context: String,
    name: String,
    target: String,

    fn parse(raw: String) ?Rule {
        const equal = std.mem.findScalar(u8, raw, '=') orelse return null;
        const lhs = raw[0..equal];
        const colon = std.mem.findScalar(u8, lhs, ':');
        const context = if (colon) |i| lhs[0..i] else "";
        const name = if (colon) |i| lhs[i + 1 ..] else lhs;
        const target = raw[equal + 1 ..];
        if (blank(name) or blank(target)) return null;
        return .{ .context = if (blank(context)) "" else context, .name = name, .target = target };
    }

    fn blank(text: String) bool {
        return std.mem.trim(u8, text, " \t\r\n").len == 0;
    }

    fn less(_: void, x: Rule, y: Rule) bool {
        return switch (std.mem.order(u8, x.context, y.context)) {
            .lt => true,
            .gt => false,
            .eq => std.mem.lessThan(u8, x.name, y.name),
        };
    }
};

/// The rules a project and its libraries define, relative to `root`.
/// Explicit rules come first: variables, remappings.txt and foundry.toml.
pub fn remappings(a: Allocator, io: Io, root: String, dir: Dir, profile: Profile, env: Environment) ![]const String {
    const rules = try projectRules(a, io, root, dir, profile, env, null);
    const result = try a.alloc(String, rules.len);
    for (rules, result) |rule, *out| {
        const target = try relative(a, root, rule.target);
        const text = try std.mem.concat(a, u8, &.{ rule.context, if (rule.context.len == 0) "" else ":", rule.name, "=", target });
        out.* = try @import("Compatibility.zig").remapping(a, text);
    }
    return result;
}

// The chain of libraries being read. It stops a library whose own libs
// lead back to a parent.
const Parent = struct { root: String, next: ?*const Parent };

fn projectRules(a: Allocator, io: Io, root: String, dir: Dir, profile: Profile, env: Environment, parent: ?*const Parent) error{ OutOfMemory, InvalidRemapping, Canceled }![]const Rule {
    var rules: std.ArrayList(Rule) = .empty;
    const explicit = [_]?String{
        env.get("DAPP_REMAPPINGS") orelse env.get("FOUNDRY_REMAPPINGS"),
        readFile(a, io, dir, "remappings.txt") catch |err| switch (err) {
            error.OutOfMemory, error.Canceled => |e| return e,
            else => null,
        },
    };
    for (explicit) |source| {
        var lines = std.mem.tokenizeScalar(u8, source orelse continue, '\n');
        while (lines.next()) |line| {
            const text = std.mem.trim(u8, line, " \t\r");
            if (text.len == 0 or text[0] == '#') continue;
            try addExplicit(a, &rules, text);
        }
    }
    for (profile.remappings) |text| try addExplicit(a, &rules, text);
    if (!profile.auto_detect_remappings) return rules.items;

    var found: Closest = .{ .a = a };
    const libs = try a.alloc(String, profile.libs.?.len);
    // Keep the spelling of each path. A rule for "../deps" must not name the
    // parent folder of this checkout, because metadata records every rule.
    for (profile.libs.?, libs) |lib, *full| {
        const spelled = try a.dupe(u8, std.mem.trimEnd(u8, lib, "/"));
        if (path.sep != '/') std.mem.replaceScalar(u8, spelled, '/', path.sep);
        full.* = if (path.isAbsolute(spelled)) spelled else try std.mem.concat(a, u8, &.{ root, path.sep_str, spelled });
    }
    const chain: Parent = .{ .root = root, .next = parent };
    for (libs) |lib| try libraryRules(a, io, lib, env, &chain, &found);
    for (libs) |lib| {
        for (try discover(a, io, lib)) |rule| {
            // A directory convention is not a library name.
            for ([_]String{ "lib/", "src/", "contracts/" }) |reserved| {
                if (std.mem.eql(u8, rule.name, reserved)) break;
            } else try found.add(rule);
        }
    }
    std.mem.sort(Rule, found.rules.items, {}, Rule.less);
    for (found.rules.items) |rule| if (!try conflicts(a, rules.items, rule, profile)) try rules.append(a, rule);
    return rules.items;
}

// The first explicit rule for a name wins within its context.
fn addExplicit(a: Allocator, rules: *std.ArrayList(Rule), text: String) !void {
    const rule = Rule.parse(try @import("Compatibility.zig").remapping(a, text)) orelse return error.InvalidRemapping;
    for (rules.items) |prior| {
        if (std.mem.eql(u8, prior.name, rule.name) and std.mem.eql(u8, prior.context, rule.context)) return;
    }
    try rules.append(a, rule);
}

// A derived rule never competes with an earlier rule for one import, and
// never claims a source directory of the project.
fn conflicts(a: Allocator, rules: []const Rule, rule: Rule, profile: Profile) !bool {
    const file = std.mem.endsWith(u8, rule.name, ".sol");
    if (file and !std.mem.endsWith(u8, rule.target, ".sol")) return true;
    for (rules) |prior| {
        if (!std.mem.eql(u8, prior.context, rule.context)) continue;
        if (file) {
            if (std.mem.eql(u8, prior.name, rule.name) and std.mem.eql(u8, prior.target, rule.target)) return true;
            continue;
        }
        const folder = if (std.mem.endsWith(u8, prior.name, "/")) prior.name else try std.mem.concat(a, u8, &.{ prior.name, "/" });
        if (std.mem.startsWith(u8, rule.name, folder) or std.mem.startsWith(u8, prior.name, rule.name)) return true;
    }
    for ([_]String{ profile.src.?, profile.@"test", profile.script }) |own| {
        if (rule.name.len == own.len + 1 and rule.name[own.len] == '/' and std.ascii.eqlIgnoreCase(rule.name[0..own.len], own)) return true;
    }
    return false;
}

// One rule for each context and name. The target nearest to the root wins.
const Closest = struct {
    a: Allocator,
    rules: std.ArrayList(Rule) = .empty,
    index: std.StringHashMapUnmanaged(usize) = .empty,

    fn add(self: *Closest, rule: Rule) !void {
        const key = try std.mem.concat(self.a, u8, &.{ rule.context, "\x00", rule.name });
        const slot = try self.index.getOrPut(self.a, key);
        if (slot.found_existing) {
            const prior = &self.rules.items[slot.value_ptr.*];
            if (depth(prior.target) > depth(rule.target)) prior.* = rule;
            return;
        }
        slot.value_ptr.* = self.rules.items.len;
        try self.rules.append(self.a, rule);
    }
};

// Libraries with their own foundry.toml pass on every rule they resolve.
fn libraryRules(a: Allocator, io: Io, lib: String, env: Environment, chain: *const Parent, found: *Closest) !void {
    var roots: std.ArrayList(String) = .empty;
    try roots.append(a, lib);
    for (try list(a, io, lib)) |entry| if (entry.directory and entry.link == null) try roots.append(a, entry.path);
    for (roots.items) |candidate| {
        const dir = Dir.openDirAbsolute(io, candidate, .{}) catch |err| switch (err) {
            error.Canceled => |e| return e,
            else => continue,
        };
        defer dir.close(io);
        dir.access(io, "foundry.toml", .{}) catch |err| switch (err) {
            error.Canceled => |e| return e,
            else => continue,
        };
        const root = Dir.cwd().realPathFileAlloc(io, candidate, a) catch |err| switch (err) {
            error.OutOfMemory, error.Canceled => |e| return e,
            else => continue,
        };
        var link: ?*const Parent = chain;
        while (link) |item| : (link = item.next) if (std.mem.eql(u8, item.root, root)) break;
        if (link != null) continue;
        // The caller's variables also select the profile of each library. An
        // unreadable library contributes nothing and does not stop the project.
        var inherited = env;
        inherited.variables = .{};
        for (env.variables.map.keys(), env.variables.map.values()) |name, raw| {
            if (!std.mem.eql(u8, name, "FOUNDRY_CONFIG")) try inherited.variables.map.put(a, name, raw);
        }
        const profile = load(a, io, dir, inherited) catch |err| switch (err) {
            error.OutOfMemory, error.Canceled => |e| return e,
            else => continue,
        };
        const rules = projectRules(a, io, root, dir, profile, inherited, chain) catch |err| switch (err) {
            error.OutOfMemory, error.Canceled => |e| return e,
            else => continue,
        };
        for (rules) |rule| {
            var moved = rule;
            if (!path.isAbsolute(rule.target)) moved.target = try std.mem.concat(a, u8, &.{ root, path.sep_str, rule.target });
            try found.add(moved);
        }
        try found.add(.{
            .context = "",
            .name = try std.mem.concat(a, u8, &.{ path.basename(root), "/" }),
            .target = try std.mem.concat(a, u8, &.{ root, path.sep_str, profile.src.?, "/" }),
        });
    }
}

fn relative(a: Allocator, root: String, target: String) !String {
    const inside = std.mem.startsWith(u8, target, root) and target.len > root.len and path.isSep(target[root.len]);
    var rest = if (inside) target[root.len + 1 ..] else target;
    if (inside) while (rest.len > 2 and rest[0] == '.' and path.isSep(rest[1])) {
        rest = rest[2..];
    };
    const result = try a.dupe(u8, rest);
    if (path.sep != '/') std.mem.replaceScalar(u8, result, path.sep, '/');
    return result;
}

const Entry = struct { path: String, directory: bool, link: ?String };

// Visible entries of a directory in a stable order. Links count as what
// they point to. An unreadable directory has no entries.
fn list(a: Allocator, io: Io, folder: String) error{ OutOfMemory, Canceled }![]const Entry {
    const dir = Dir.openDirAbsolute(io, folder, .{ .iterate = true }) catch |err| switch (err) {
        error.Canceled => |e| return e,
        else => return &.{},
    };
    defer dir.close(io);
    var entries: std.ArrayList(Entry) = .empty;
    var iterator = dir.iterate();
    while (iterator.next(io) catch |err| switch (err) {
        error.Canceled => |e| return e,
        else => null,
    }) |entry| {
        if (entry.name[0] == '.') continue;
        var kind = entry.kind;
        var link: ?String = null;
        if (kind == .sym_link or kind == .unknown) {
            kind = (dir.statFile(io, entry.name, .{}) catch |err| switch (err) {
                error.Canceled => |e| return e,
                else => continue,
            }).kind;
            if (entry.kind == .sym_link) link = dir.realPathFileAlloc(io, entry.name, a) catch |err| switch (err) {
                error.OutOfMemory, error.Canceled => |e| return e,
                else => continue,
            };
        }
        // Only directories and Solidity files matter to the search.
        if (kind != .directory and (kind != .file or !std.mem.eql(u8, path.extension(entry.name), ".sol"))) continue;
        try entries.append(a, .{ .path = try path.join(a, &.{ folder, entry.name }), .directory = kind == .directory, .link = link });
    }
    std.mem.sortUnstable(Entry, entries.items, {}, struct {
        fn less(_: void, x: Entry, y: Entry) bool {
            return std.mem.lessThan(u8, x.path, y.path);
        }
    }.less);
    return entries.items;
}

fn depth(name: String) usize {
    var parts = std.mem.tokenizeAny(u8, name, path.sep_str ++ "/");
    var count: usize = 0;
    while (parts.next() != null) count += 1;
    return count;
}

fn named(folder: String, names: []const String) bool {
    for (names) |name| if (std.mem.eql(u8, path.basename(folder), name)) return true;
    return false;
}

fn isSource(folder: String) bool {
    return named(folder, &.{ "src", "contracts" });
}

fn isLibrary(folder: String) bool {
    return named(folder, &.{ "lib", "node_modules" });
}

/// A directory that holds sources. `window` is the library it belongs to
/// and `level` counts the nested lib directories above it.
const Candidate = struct { window: String, source: String, level: usize };

/// Port of Remapping::find_many in foundry-compilers. Each child of `lib` is
/// a library, and a nested lib or node_modules directory opens another one.
/// The result maps library names to the directories that hold their sources.
fn discover(a: Allocator, io: Io, lib: String) ![]const Rule {
    var search: Search = .{ .a = a, .io = io, .packages = named(lib, &.{"node_modules"}) };
    var candidates: std.ArrayList(Candidate) = .empty;
    for (try list(a, io, lib)) |entry| {
        if (entry.directory) try candidates.appendSlice(a, (try search.walk(entry.path, entry.path, 0)).items);
    }
    std.mem.sort(Candidate, candidates.items, {}, struct {
        // Compare paths by component, so "a/b" sorts before "a-b".
        fn less(_: void, x: Candidate, y: Candidate) bool {
            for (x.source, 0..) |c, i| {
                if (i == y.source.len) return false;
                const other = y.source[i];
                if (c != other) return !path.isSep(other) and (path.isSep(c) or c < other);
            }
            return x.source.len < y.source.len;
        }
    }.less);
    var rules: std.ArrayList(Rule) = .empty;
    next: for (candidates.items) |candidate| {
        const name = path.basename(candidate.window);
        for (rules.items) |*prior| {
            if (!std.mem.eql(u8, prior.name[0 .. prior.name.len - 1], name)) continue;
            const old = prior.target[0 .. prior.target.len - 1];
            if (depth(old) > depth(candidate.source) or (named(candidate.source, &.{"src"}) and !named(old, &.{"src"}))) {
                prior.target = try std.mem.concat(a, u8, &.{ candidate.source, "/" });
            }
            continue :next;
        }
        try rules.append(a, .{ .context = "", .name = try std.mem.concat(a, u8, &.{ name, "/" }), .target = try std.mem.concat(a, u8, &.{ candidate.source, "/" }) });
    }
    return rules.items;
}

const Search = struct {
    a: Allocator,
    io: Io,
    packages: bool,
    links: std.StringHashMapUnmanaged(void) = .empty,

    fn walk(self: *Search, current: String, window: String, level: usize) error{ OutOfMemory, Canceled }!std.ArrayList(Candidate) {
        var found: std.ArrayList(Candidate) = .empty;
        var holds_source = false;
        const entries = try list(self.a, self.io, current);
        for (entries) |entry| {
            if (!entry.directory) holds_source = true;
            const target = entry.link orelse continue;
            if (!entry.directory) continue;
            // Package managers link packages to each other. Visit each once,
            // and never follow a link above the current library.
            if ((try self.links.getOrPut(self.a, target)).found_existing or depth(window) > depth(target)) return .empty;
        }
        for (entries) |entry| {
            if (!entry.directory or named(entry.path, &.{ "tests", "test", "demo" })) continue;
            const nested = isLibrary(entry.path);
            const inner = try self.walk(entry.path, if (nested) entry.path else window, if (nested) level + 1 else level);
            try found.appendSlice(self.a, inner.items);
        }
        const start = nextWindow(window, current);
        var siblings: usize = 0;
        for (found.items) |item| siblings += @intFromBool(item.level == level and std.mem.eql(u8, item.window, start));
        if (holds_source or siblings > 1) {
            try self.merge(&found, current, level, start);
        } else for (found.items) |*item| {
            if (item.level != level) continue;
            // A single nested source directory. Package imports name
            // contracts themselves, so those start at the package.
            if (distance(item.window, item.source) > 1 and (named(item.source, &.{"contracts"}) or
                (named(item.source, &.{"src"}) and named(path.dirname(item.source) orelse "", &.{"contracts"}))))
            {
                item.source = start;
            } else if (!isSource(item.source) and !std.mem.eql(u8, item.source, item.window)) {
                item.source = lastSource(window, item.source);
            }
            break;
        }
        return found;
    }

    fn merge(self: *Search, found: *std.ArrayList(Candidate), current: String, level: usize, start: String) !void {
        // Prefer a single src directory over its siblings.
        var only: ?Candidate = null;
        var count: usize = 0;
        for (found.items) |item| if (named(item.source, &.{"src"})) {
            count += 1;
            only = item;
        };
        if (count == 1) {
            found.clearRetainingCapacity();
            return found.append(self.a, only.?);
        }
        var kept: usize = 0;
        for (found.items) |item| {
            if (item.level == level) continue;
            found.items[kept] = item;
            kept += 1;
        }
        found.items.len = kept;
        const source = if (self.packages) start else current;
        // Do not mistake a lib directory inside src for a library.
        if (level > 0 and std.mem.eql(u8, source, start) and (isSource(source) or isLibrary(source))) return;
        try found.append(self.a, .{ .window = start, .source = source, .level = level });
    }
};

fn within(folder: String, name: String) bool {
    return name.len > folder.len and std.mem.startsWith(u8, name, folder) and path.isSep(name[folder.len]);
}

fn distance(folder: String, name: String) usize {
    return if (within(folder, name)) depth(name[folder.len..]) else 0;
}

// The library below a lib directory that contains `current`.
fn nextWindow(window: String, current: String) String {
    if (!isLibrary(window) or !within(window, current)) return window;
    const rest = current[window.len + 1 ..];
    return current[0 .. window.len + 1 + (std.mem.findScalar(u8, rest, path.sep) orelse rest.len)];
}

fn lastSource(window: String, folder: String) String {
    var item = folder;
    while (path.dirname(item)) |up| : (item = up) {
        if (std.mem.eql(u8, up, window)) return window;
        if (isSource(up)) return up;
    }
    return window;
}

/// Whether a `skip` pattern matches a project file. `name` is relative to
/// the root and uses forward slashes.
pub fn skips(a: Allocator, patterns: []const String, name: String) !bool {
    for (patterns) |pattern| {
        // Foundry also accepts a plain part of the file name.
        if (std.mem.find(u8, path.basenamePosix(name), pattern) != null) return true;
        if (try glob(a, pattern, name)) return true;
        if (std.mem.startsWith(u8, pattern, "./") and try glob(a, pattern[2..], name)) return true;
        // Patterns such as "*/test/**" also match the absolute path.
        const absolute = try std.mem.concat(a, u8, &.{ "/", name });
        defer a.free(absolute);
        if (try glob(a, pattern, absolute)) return true;
    }
    return false;
}

const Token = union(enum) { byte: u8, any, one, deep, set: String };

/// The syntax of the globset crate, where `*` and `?` also match slashes.
fn glob(a: Allocator, pattern: String, name: String) error{OutOfMemory}!bool {
    // Expand the first alternation. Later and nested ones recurse.
    if (std.mem.findScalar(u8, pattern, '{')) |open| {
        var level: usize = 0;
        var start = open + 1;
        var parts: std.ArrayList(String) = .empty;
        defer parts.deinit(a);
        for (pattern[open..], open..) |c, i| {
            if (c == '{') level += 1;
            if ((c == ',' and level == 1) or (c == '}' and level == 1)) {
                try parts.append(a, pattern[start..i]);
                start = i + 1;
            }
            if (c != '}') continue;
            level -= 1;
            if (level != 0) continue;
            for (parts.items) |part| {
                const expanded = try std.mem.concat(a, u8, &.{ pattern[0..open], part, pattern[i + 1 ..] });
                defer a.free(expanded);
                if (try glob(a, expanded, name)) return true;
            }
            return false;
        }
        return false;
    }
    var tokens: std.ArrayList(Token) = .empty;
    defer tokens.deinit(a);
    var i: usize = 0;
    while (i < pattern.len) : (i += 1) switch (pattern[i]) {
        '*' => {
            const start = i;
            while (i + 1 < pattern.len and pattern[i + 1] == '*') i += 1;
            const alone = i > start and (start == 0 or pattern[start - 1] == '/') and i + 1 < pattern.len and pattern[i + 1] == '/';
            if (alone) i += 1;
            try tokens.append(a, if (alone) .deep else .any);
        },
        '?' => try tokens.append(a, .one),
        '[' => {
            const first = i + 1 + @as(usize, @intFromBool(i + 1 < pattern.len and (pattern[i + 1] == '!' or pattern[i + 1] == '^')));
            const close = std.mem.findScalarPos(u8, pattern, @min(first + 1, pattern.len), ']') orelse return false;
            try tokens.append(a, .{ .set = pattern[i + 1 .. close] });
            i = close;
        },
        '\\' => if (i + 1 < pattern.len) {
            i += 1;
            try tokens.append(a, .{ .byte = pattern[i] });
        } else try tokens.append(a, .{ .byte = '\\' }),
        else => |c| try tokens.append(a, .{ .byte = c }),
    };
    // Track every position in the pattern at once. The cost stays
    // proportional to pattern times name for any input.
    var states = try std.DynamicBitSetUnmanaged.initEmpty(a, tokens.items.len + 1);
    defer states.deinit(a);
    var after = try std.DynamicBitSetUnmanaged.initEmpty(a, tokens.items.len + 1);
    defer after.deinit(a);
    states.set(0);
    skipEmpty(tokens.items, &states, true);
    for (name, 0..) |c, at| {
        after.unsetAll();
        for (tokens.items, 0..) |token, t| {
            if (!states.isSet(t)) continue;
            switch (token) {
                .byte => |b| if (b == c) after.set(t + 1),
                .one => after.set(t + 1),
                .any, .deep => after.set(t),
                .set => |set| if (inSet(set, c)) after.set(t + 1),
            }
        }
        skipEmpty(tokens.items, &after, c == '/');
        std.mem.swap(std.DynamicBitSetUnmanaged, &states, &after);
        if (states.findFirstSet() == null) return at + 1 == name.len and tokens.items.len == 0;
    }
    return states.isSet(tokens.items.len);
}

// `*` may match nothing. `**/` ends only where a path component starts.
fn skipEmpty(tokens: []const Token, states: *std.DynamicBitSetUnmanaged, boundary: bool) void {
    for (tokens, 0..) |token, t| {
        if (states.isSet(t) and (token == .any or (token == .deep and boundary))) states.set(t + 1);
    }
}

fn inSet(raw: String, c: u8) bool {
    const negated = raw.len != 0 and (raw[0] == '!' or raw[0] == '^');
    const set = if (negated) raw[1..] else raw;
    var i: usize = 0;
    while (i < set.len) : (i += 1) {
        if (i + 2 < set.len and set[i + 1] == '-') {
            if (set[i] <= c and c <= set[i + 2]) return !negated;
            i += 2;
        } else if (set[i] == c) return !negated;
    }
    return negated;
}

test "skip patterns follow globset, including slashes, sets and alternatives" {
    const t = std.testing;
    for ([_]struct { String, String, bool }{
        .{ "*/*7702*", "src/accounts/EIP7702Proxy.sol", true },
        .{ "*/*7702*", "src/accounts/ERC1271.sol", false },
        .{ "*/ext/ithaca/*", "test/ext/ithaca/a/B.sol", true },
        .{ "src/**/*.sol", "src/A.sol", true },
        .{ "src/**/*.sol", "src/a/b/A.sol", true },
        .{ "src/**/*.sol", "other/src/A.sol", false },
        .{ "**/A.sol", "A.sol", true },
        .{ "**/A.sol", "x/A.sol", true },
        .{ "**/A.sol", "x/BA.sol", false },
        .{ "test/**", "test/a/B.t.sol", true },
        .{ "./test/*", "test/B.t.sol", true },
        .{ "*/test/**", "test/Foo.sol", true },
        .{ ".t.sol", "test/A.t.sol", true },
        .{ ".t.sol", "test/A.sol", false },
        .{ "script", "script/Deploy.sol", false },
        .{ "src/[A-C]?.sol", "src/B1.sol", true },
        .{ "src/[!A-C]?.sol", "src/B1.sol", false },
        .{ "src/[!A-C]?.sol", "src/D1.sol", true },
        .{ "src/{a,b{1,2}}/*.sol", "src/b2/X.sol", true },
        .{ "src/{a,b{1,2}}/*.sol", "src/b3/X.sol", false },
        .{ "src/{a", "src/a", false },
        .{ "src/[a", "src/a", false },
        .{ "src/\\*.sol", "src/*.sol", true },
        .{ "src/\\*.sol", "src/A.sol", false },
    }) |case| {
        try t.expectEqual(case[2], try skips(t.allocator, &.{case[0]}, case[1]));
    }
    // A pattern with many stars must not backtrack.
    var stars: [81]u8 = undefined;
    for (0..40) |i| stars[2 * i ..][0..2].* = "*a".*;
    stars[80] = 'b';
    const name: [400]u8 = @splat('a');
    try t.expect(!try skips(t.allocator, &.{&stars}, &name));
}

test "fuzz skip patterns against arbitrary bytes" {
    try std.testing.fuzz({}, struct {
        fn run(_: void, smith: *std.testing.Smith) !void {
            var pattern: [64]u8 = undefined;
            var name: [64]u8 = undefined;
            const p = pattern[0..smith.sliceWithHash(&pattern, 0x51f1)];
            // Each open brace can double the work, as in any glob library.
            if (std.mem.countScalar(u8, p, '{') > 4) return;
            const n = name[0..smith.sliceWithHash(&name, 0x51f2)];
            _ = try skips(std.testing.allocator, &.{p}, n);
            if (std.mem.findAny(u8, p, "*?[]{}\\") == null) try std.testing.expectEqual(std.mem.eql(u8, p, n), try glob(std.testing.allocator, p, n));
        }
    }.run, .{ .corpus = &.{ "**/a", "{a,b}", "[!a-z]", "\\", "{{,}" } });
}

test "configuration keys accept every spelling that Foundry converts" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    for ([_]String{ "bytecodeHash", "bytecode-hash", "bytecode_hash", "viaIR", "optimizerRuns", "src" }, [_]String{ "bytecode_hash", "bytecode_hash", "bytecode_hash", "via_ir", "optimizer_runs", "src" }) |raw, expected| {
        try t.expectEqualStrings(expected, try snakeCase(arena.allocator(), raw));
    }
}

const Case = struct {
    files: []const [2]String,
    toml: String = "",
    env: []const [2]String = &.{},
    /// Sorted output of `forge remappings`, version 1.5.1.
    expected: []const String,
};

fn expectRemappings(case: Case) !void {
    const t = std.testing;
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    try tmp.dir.createDirPath(t.io, "app/src");
    var app = try tmp.dir.openDir(t.io, "app", .{});
    defer app.close(t.io);
    try app.writeFile(t.io, .{ .sub_path = "foundry.toml", .data = case.toml });
    for (case.files) |file| {
        if (path.dirnamePosix(file[0])) |folder| try app.createDirPath(t.io, folder);
        try app.writeFile(t.io, .{ .sub_path = file[0], .data = file[1] });
    }
    var env: Environment = .{};
    for (case.env) |entry_| try env.variables.map.put(a, entry_[0], entry_[1]);
    const root = try app.realPathFileAlloc(t.io, ".", a);
    const rules = try a.dupe(String, try remappings(a, t.io, root, app, try load(a, t.io, app, env), env));
    std.mem.sort(String, rules, {}, struct {
        fn less(_: void, lhs: String, rhs: String) bool {
            return std.mem.lessThan(u8, lhs, rhs);
        }
    }.less);
    for (rules) |*rule| rule.* = std.mem.trimStart(u8, rule.*, ":");
    std.mem.sort(String, rules, {}, struct {
        fn less(_: void, lhs: String, rhs: String) bool {
            return std.mem.lessThan(u8, lhs, rhs);
        }
    }.less);
    try t.expectEqualDeep(case.expected, rules);
}

test "library layouts give the same remappings as forge" {
    const cases = [_]Case{
        // Nested libraries, and the depth that wins when a package appears twice.
        .{ .files = &.{ .{ "lib/a/src/A.sol", "" }, .{ "lib/a/lib/b/src/B.sol", "" }, .{ "lib/a/lib/b/lib/ds-test/src/test.sol", "" } }, .expected = &.{ "a/=lib/a/src/", "b/=lib/a/lib/b/src/", "ds-test/=lib/a/lib/b/lib/ds-test/src/" } },
        .{ .files = &.{ .{ "lib/oz/contracts/token/T.sol", "" }, .{ "lib/oz/contracts/U.sol", "" }, .{ "lib/oz/lib/forge-std/src/Test.sol", "" }, .{ "lib/oz/lib/forge-std/lib/ds-test/src/test.sol", "" } }, .expected = &.{ "ds-test/=lib/oz/lib/forge-std/lib/ds-test/src/", "forge-std/=lib/oz/lib/forge-std/src/", "oz/=lib/oz/contracts/" } },
        .{ .files = &.{ .{ "lib/a/lib/z/src/Z.sol", "" }, .{ "lib/b/lib/z/src/Z.sol", "" }, .{ "lib/a/src/A.sol", "" }, .{ "lib/b/src/B.sol", "" } }, .expected = &.{ "a/=lib/a/src/", "b/=lib/b/src/", "z/=lib/a/lib/z/src/" } },
        .{ .files = &.{ .{ "lib/a/lib/z/contracts/Z.sol", "" }, .{ "lib/b/lib/c/lib/z/src/Z.sol", "" }, .{ "lib/z2/Z.sol", "" } }, .expected = &.{ "z/=lib/b/lib/c/lib/z/src/", "z2/=lib/z2/" } },
        // Libraries without a source folder, and folders that never name one.
        .{ .files = &.{ .{ "lib/flat/F.sol", "" }, .{ "lib/deep/x/y/D.sol", "" }, .{ "lib/two/p/contracts/P.sol", "" }, .{ "lib/two/q/contracts/Q.sol", "" } }, .expected = &.{ "deep/=lib/deep/", "flat/=lib/flat/", "two/=lib/two/" } },
        .{ .files = &.{ .{ "lib/aux/aux/demo.sol", "" }, .{ "lib/aux/src/s.sol", "" }, .{ "lib/onlytest/test/T.sol", "" }, .{ "lib/.hidden/src/H.sol", "" }, .{ "lib/demo/D.sol", "" }, .{ "lib/tests/E.sol", "" } }, .expected = &.{ "aux/=lib/aux/src/", "demo/=lib/demo/", "tests/=lib/tests/" } },
        .{ .files = &.{ .{ "lib/i/interfaces/I.sol", "" }, .{ "lib/i/contracts/C.sol", "" }, .{ "lib/k/src/interfaces/K.sol", "" }, .{ "lib/k/src/K.sol", "" }, .{ "lib/m/src/a/M.sol", "" }, .{ "lib/m/src/b/N.sol", "" } }, .expected = &.{ "i/=lib/i/", "k/=lib/k/src/", "m/=lib/m/src/" } },
        .{ .files = &.{ .{ "lib/ok/src/lib/D.sol", "" }, .{ "lib/ok/src/E.sol", "" }, .{ "lib/timeless/src/lib/A.sol", "" }, .{ "lib/timeless/src/test/C.sol", "" }, .{ "lib/timeless/src/B.sol", "" }, .{ "lib/onlylib/src/lib/A.sol", "" } }, .expected = &.{ "ok/=lib/ok/src/", "timeless/=lib/timeless/src/" } },
        // npm packages.
        .{ .files = &.{ .{ "node_modules/@openzeppelin/contracts/token/T.sol", "" }, .{ "node_modules/@openzeppelin/contracts-upgradeable/U.sol", "" }, .{ "node_modules/hardhat/console.sol", "" }, .{ "node_modules/one/contracts/O.sol", "" }, .{ "node_modules/one/node_modules/dep/contracts/D.sol", "" }, .{ "lib/ds-test/src/test.sol", "" } }, .toml = "[profile.default]\nlibs=['lib','node_modules']", .expected = &.{ "@openzeppelin/=node_modules/@openzeppelin/", "dep/=node_modules/one/node_modules/dep/", "ds-test/=lib/ds-test/src/", "hardhat/=node_modules/hardhat/", "one/=node_modules/one/" } },
        // The environment outranks remappings.txt, which outranks foundry.toml.
        .{ .files = &.{.{ "remappings.txt", "a/=lib/txt/\nb/=lib/txtb/\n" }}, .toml = "[profile.default]\nremappings=['a/=lib/toml/','c/=lib/tomlc/']", .env = &.{.{ "FOUNDRY_REMAPPINGS", "a/=lib/env/\nd/=lib/envd/" }}, .expected = &.{ "a/=lib/env/", "b/=lib/txtb/", "c/=lib/tomlc/", "d/=lib/envd/" } },
        .{ .files = &.{ .{ "remappings.txt", "src/x:a/=lib/one/\na/=lib/two/\nsrc/y:a/=lib/three/\nsrc/x:a/=lib/four/\n" }, .{ "lib/a/src/A.sol", "" } }, .expected = &.{ "a/=lib/two/", "src/x:a/=lib/one/", "src/y:a/=lib/three/" } },
        .{ .files = &.{ .{ "remappings.txt", "y=lib/y\nds=lib/ds-test/src\n" }, .{ "lib/y/src/Y.sol", "" }, .{ "lib/ds-test/src/test.sol", "" } }, .expected = &.{ "ds-test/=lib/ds-test/src/", "ds/=lib/ds-test/src/", "y/=lib/y/" } },
        .{ .files = &.{.{ "lib/a/src/A.sol", "" }}, .toml = "[profile.default]\nauto_detect_remappings=false\nremappings=['q/=lib/q/']", .expected = &.{"q/=lib/q/"} },
        // Settings of a library.
        .{ .files = &.{ .{ "lib/a/foundry.toml", "[profile.default]\nsrc='sources'\nremappings=['custom/=lib/b/src/']" }, .{ "lib/a/remappings.txt", "txt/=lib/b/\n" }, .{ "lib/a/sources/S.sol", "" }, .{ "lib/a/lib/b/src/B.sol", "" } }, .expected = &.{ "a/=lib/a/", "b/=lib/a/lib/b/src/", "custom/=lib/a/lib/b/src/", "txt/=lib/a/lib/b/" } },
        .{ .files = &.{ .{ "lib/a/foundry.toml", "[profile.default]\nlibs=['deps']" }, .{ "lib/a/src/S.sol", "" }, .{ "lib/a/deps/b/src/B.sol", "" } }, .expected = &.{ "a/=lib/a/", "b/=lib/a/deps/b/src/" } },
        .{ .files = &.{ .{ "lib/a/foundry.toml", "" }, .{ "lib/a/lib/b/foundry.toml", "[profile.default]\nsrc='code'\nremappings=['zz/=lib/zz/']" }, .{ "lib/a/src/S.sol", "" }, .{ "lib/a/lib/b/code/B.sol", "" } }, .expected = &.{ "a/=lib/a/src/", "b/=lib/a/lib/", "zz/=lib/a/lib/b/lib/zz/" } },
        .{ .files = &.{ .{ "lib/a/foundry.toml", "[profile.default]\nremappings=['src/=src/','test/=test/','script/=x/','good/=z/']" }, .{ "lib/a/src/S.sol", "" } }, .expected = &.{ "a/=lib/a/src/", "good/=lib/a/z/" } },
        .{ .files = &.{ .{ "lib/foundry.toml", "[profile.default]\nremappings=['self/=me/']" }, .{ "lib/a/src/S.sol", "" } }, .expected = &.{ "a/=lib/a/src/", "lib/=lib/src/", "self/=lib/me/" } },
        .{ .files = &.{ .{ "lib/a/foundry.toml", "[profile.default\nsrc=" }, .{ "lib/a/src/S.sol", "" }, .{ "lib/a/lib/b/src/B.sol", "" } }, .expected = &.{ "a/=lib/a/src/", "b/=lib/a/lib/b/src/" } },
        // A library root outside the project keeps its relative spelling.
        .{ .files = &.{.{ "../deps/o/src/O.sol", "" }}, .toml = "[profile.default]\nlibs=['../deps']", .expected = &.{"o/=../deps/o/src/"} },
        .{ .files = &.{.{ "v/q/src/Q.sol", "" }}, .env = &.{.{ "FOUNDRY_LIBS", "[v]" }}, .expected = &.{"q/=v/q/src/"} },
        // An extended file supplies the first part of each array.
        .{ .files = &.{.{ "base.toml", "[profile.default]\nremappings=['b/=x/']" }}, .toml = "[profile.default]\nextends='base.toml'\nremappings=['t/=y/']", .expected = &.{ "b/=x/", "t/=y/" } },
        .{ .files = &.{.{ "base.toml", "[profile.default]\nremappings=['b/=x/']" }}, .toml = "[profile.default]\nremappings=['t/=y/']\n[profile.default.extends]\npath='base.toml'\nstrategy='replace-arrays'", .expected = &.{"t/=y/"} },
    };
    for (cases, 0..) |case, i| expectRemappings(case) catch |err| {
        std.debug.print("layout {d}: {s}\n", .{ i, case.files[0][0] });
        return err;
    };
}

test "a profile combines files, variables and the file that it extends" {
    const t = std.testing;
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    const Load = struct {
        fn of(gpa: Allocator, dir: Dir, text: String, variables: []const [2]String) !Profile {
            try dir.writeFile(t.io, .{ .sub_path = "foundry.toml", .data = text });
            var env: Environment = .{};
            for (variables) |entry| try env.variables.map.put(gpa, entry[0], entry[1]);
            return load(gpa, t.io, dir, env);
        }
    };
    const profiles = "[profile.default]\noptimizerRuns=3\n[profile.default.optimizer_details]\nyul=true\ncse=true\nunknown=1\n[profile.ci]\noptimizer_runs=4\n[profile.ci.optimizer_details]\ncse=false\n";
    const base = try Load.of(a, tmp.dir, profiles, &.{});
    try t.expectEqual(3, base.optimizer_runs.?);
    const ci = try Load.of(a, tmp.dir, profiles, &.{.{ "FOUNDRY_PROFILE", "ci" }});
    try t.expectEqual(4, ci.optimizer_runs.?);
    try t.expectEqual(true, ci.optimizer_details.?.yul.?);
    try t.expectEqual(false, ci.optimizer_details.?.cse.?);
    const entry_ = try Load.of(a, tmp.dir, profiles, &.{ .{ "FOUNDRY_PROFILE", "ci" }, .{ "FOUNDRY_OPTIMIZER_RUNS", "5" } });
    try t.expectEqual(5, entry_.optimizer_runs.?);

    try tmp.dir.writeFile(t.io, .{ .sub_path = "base.toml", .data = "[profile.default]\noptimizer_runs=66\nvia_ir=true\n" });
    const extended = try Load.of(a, tmp.dir, "[profile.default]\nextends='base.toml'\nvia_ir=false\n", &.{});
    try t.expectEqual(66, extended.optimizer_runs.?);
    try t.expectEqual(false, extended.via_ir.?);
    for ([_]String{
        // The two files set the same key.
        "[profile.default]\nvia_ir=false\nextends={path='base.toml',strategy='no-collision'}\n",
        "[profile.default]\nextends={path='base.toml',strategy='other'}\n",
        // A file cannot extend itself.
        "[profile.default]\nextends='foundry.toml'\n",
        "[profile.default]\nextends=1\n",
        "[profile.default]\noptimizer_runs='many'\n",
        "[profile.default\n",
    }) |text| try t.expectError(error.InvalidFoundryConfig, Load.of(a, tmp.dir, text, &.{}));
    try t.expectError(error.FoundryConfigNotFound, Load.of(a, tmp.dir, "[profile.default]\nextends='missing.toml'\n", &.{}));
    try t.expectError(error.FoundryConfigNotFound, Load.of(a, tmp.dir, "", &.{.{ "FOUNDRY_CONFIG", "missing.toml" }}));
}

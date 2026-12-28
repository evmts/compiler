//! Filesystem project inventory and compiler settings. No JavaScript config
//! evaluation, shell interpolation, implicit installation or process-wide cwd changes.
const std = @import("std");
const Foundry = @import("Foundry.zig");
const Imports = @import("Imports.zig");
const Input = @import("Input.zig");
const Output = @import("Output.zig");
const Options = @import("Process.zig").Options;
const Allocator = std.mem.Allocator;
const Io = std.Io;
const Dir = Io.Dir;
const String = []const u8;
const path = std.fs.path;
const Project = @This();

pub const Layout = enum { synthetic, foundry, hardhat };
pub const SourceKind = enum { files, inline_source, virtual };

pub const Paths = struct {
    root: String,
    cache: String,
    artifacts: String,
    build_infos: String,
    sources: String,
    tests: String,
    scripts: String,
    libraries: []const String,
    include_paths: []const String,
    allowed_paths: []const String,
    virtual_sources: ?String,
};

// Hardhat settings are forwarded verbatim. Check nested shapes first so
// a partial write cannot supply a version pin without usable settings.
const StandardSettings = struct {
    optimizer: ?struct {
        enabled: bool = false,
        runs: u32 = 200,
        details: ?Foundry.OptimizerDetails = null,
    } = null,
    debug: ?struct {
        revertStrings: ?enum { default, strip, debug, verboseDebug } = null,
        debugInfo: ?[]const String = null,
    } = null,
    metadata: ?struct {
        useLiteralContent: ?bool = null,
        bytecodeHash: ?enum { ipfs, bzzr1, none } = null,
        appendCBOR: ?bool = null,
    } = null,
    modelChecker: ?Foundry.ModelChecker = null,
    stopAfter: ?enum { parsing } = null,
    eofVersion: ?u32 = null,
    evmVersion: ?String = null,
    viaIR: ?bool = null,
    remappings: []const String = &.{},
    outputSelection: ?std.json.ArrayHashMap(std.json.ArrayHashMap([]const String)) = null,
    libraries: ?std.json.ArrayHashMap(std.json.ArrayHashMap(String)) = null,
};

const BuildInfo = struct {
    solcVersion: ?String = null,
    input: struct { settings: std.json.Value },
};

io: Io,
/// Settings beyond the typed ones, from Hardhat build info or foundry.toml.
standard_settings: ?std.json.Value = null,
arena: *std.heap.ArenaAllocator,
layout: Layout,
paths: Paths,
settings: Input.Settings,
solc_version: ?String,
ignored_paths: []const String = &.{},
/// Patterns from the `skip` list of foundry.toml.
skipped: []const String = &.{},

/// Open a project without values from the environment. See openWith.
pub fn open(allocator: Allocator, io: Io, root: String, layout: Layout) !Project {
    return openWith(allocator, io, root, layout, .{});
}

/// `environment` supplies the variables and the home directory that Foundry
/// configuration can depend on. Other layouts ignore it.
pub fn openWith(allocator: Allocator, io: Io, root: String, layout: Layout, environment: Foundry.Environment) !Project {
    const arena = try allocator.create(std.heap.ArenaAllocator);
    errdefer allocator.destroy(arena);
    arena.* = .init(allocator);
    errdefer arena.deinit();
    const a = arena.allocator();
    if (root.len == 0 or std.mem.findScalar(u8, root, 0) != null) return error.InvalidPath;
    const absolute = Dir.cwd().realPathFileAlloc(io, root, a) catch |err| switch (err) {
        error.FileNotFound => if (layout == .synthetic and path.isAbsolute(root)) try a.dupe(u8, root) else return err,
        else => return err,
    };
    // A synthetic workspace can remain virtual until publication.
    const dir = if (layout == .foundry) try Dir.openDirAbsolute(io, absolute, .{}) else Dir.cwd();
    defer if (layout == .foundry) dir.close(io);
    const profile: Foundry.Profile = switch (layout) {
        .foundry => try Foundry.load(a, io, dir, environment),
        .hardhat => .{ .src = "contracts", .out = "artifacts", .libs = &.{"node_modules"} },
        .synthetic => .{ .src = ".", .out = ".tevm/out", .cache_path = ".tevm/cache", .libs = &.{}, .script = "scripts" },
    };
    const artifacts = try resolve(a, absolute, profile.out.?);
    const build_infos = try resolve(a, artifacts, "build-info");
    var settings: Input.Settings = .{};
    var version: ?String = null;
    var standard: ?std.json.Value = null;
    switch (layout) {
        .synthetic => {},
        .foundry => {
            version = profile.solc_version;
            if (version == null) {
                // Match the Rust adapter's version-only behavior. Never execute
                // a compiler path supplied by a project's TOML configuration.
                if (profile.solc) |pin| {
                    version = @import("Solc.zig").releaseVersion(pin) catch null;
                }
            }
            settings = .{
                // The historical adapter is pinned to foundry-config 0.2.0.
                .optimizer = .{ .enabled = profile.optimizer orelse true, .runs = profile.optimizer_runs orelse 200 },
                .evm_version = profile.evm_version orelse profile.evm.version orelse "paris",
                .via_ir = profile.via_ir orelse false,
                .remappings = try Foundry.remappings(a, io, absolute, dir, profile, environment),
            };
            standard = try profile.standard(a, settings.remappings.?);
        },
        .hardhat => if (latestBuildInfo(a, io, build_infos) catch |err| switch (err) {
            error.OutOfMemory, error.Canceled => return err,
            else => null,
        }) |info| hardhat: {
            const opts = std.json.parseFromValueLeaky(StandardSettings, a, info.input.settings, .{ .ignore_unknown_fields = true }) catch |err| switch (err) {
                error.OutOfMemory => return err,
                else => break :hardhat,
            };
            if (opts.evmVersion) |fork| {
                if (!@import("Compatibility.zig").knownFork(fork)) break :hardhat;
            }
            if (opts.libraries) |files| {
                for (files.map.values()) |libs| for (libs.map.values()) |address| {
                    if (address.len != 42 or !std.mem.startsWith(u8, address, "0x")) break :hardhat;
                    var decoded: [20]u8 = undefined;
                    _ = std.fmt.hexToBytes(&decoded, address[2..]) catch break :hardhat;
                };
            }
            for (opts.remappings) |mapping| {
                const equal = std.mem.findScalar(u8, mapping, '=') orelse break :hardhat;
                const lhs = mapping[0..equal];
                const name = if (std.mem.findScalar(u8, lhs, ':')) |colon| lhs[colon + 1 ..] else lhs;
                if (std.mem.trim(u8, name, " \r\n\t").len == 0 or std.mem.trim(u8, mapping[equal + 1 ..], " \r\n\t").len == 0) break :hardhat;
            }
            if (info.solcVersion) |v| version = @import("Solc.zig").releaseVersion(v) catch break :hardhat;
            standard = info.input.settings;
            settings = .{
                .optimizer = if (opts.optimizer) |opt| .{ .enabled = opt.enabled, .runs = opt.runs } else null,
                .evm_version = opts.evmVersion,
                .via_ir = opts.viaIR,
                .remappings = opts.remappings,
            };
        },
    }
    if (version) |v| version = try @import("Solc.zig").releaseVersion(v);
    const paths: Paths = .{
        .root = absolute,
        .cache = try path.join(a, &.{ try resolve(a, absolute, profile.cache_path), "solidity-files-cache.json" }),
        .artifacts = artifacts,
        .build_infos = build_infos,
        .sources = try resolve(a, absolute, profile.src.?),
        .tests = try resolve(a, absolute, profile.@"test"),
        .scripts = try resolve(a, absolute, profile.script),
        .libraries = try resolveAll(a, absolute, profile.libs.?, false),
        .include_paths = try resolveAll(a, absolute, profile.include_paths, false),
        .allowed_paths = try resolveAll(a, absolute, profile.allow_paths, true),
        .virtual_sources = if (layout == .synthetic) try resolve(a, absolute, ".tevm/virtual-sources") else null,
    };
    var project: Project = .{ .arena = arena, .io = io, .paths = paths, .layout = layout, .settings = settings, .standard_settings = standard, .solc_version = version, .skipped = profile.skip };
    project.paths.allowed_paths = try project.canonicalPaths(a, paths.allowed_paths);
    return project;
}

pub fn deinit(self: *Project) void {
    const a = self.arena.child_allocator;
    self.arena.deinit();
    a.destroy(self.arena);
    self.* = undefined;
}

fn latestBuildInfo(a: Allocator, io: Io, folder: String) !?BuildInfo {
    const dir = Dir.openDirAbsolute(io, folder, .{ .iterate = true }) catch |err| switch (err) {
        error.FileNotFound => return null,
        else => return err,
    };
    defer dir.close(io);
    var iterator = dir.iterate();
    var newest: i96 = std.math.minInt(i96);
    var filename: ?String = null;
    while (try iterator.next(io)) |entry| {
        if (entry.kind != .file or !std.mem.endsWith(u8, entry.name, ".json")) continue;
        // A one-off override written by this bridge is not Hardhat's configuration.
        if (std.mem.startsWith(u8, entry.name, "tevm-") and entry.name.len == "tevm-".len + 64 + ".json".len) continue;
        const time = (try dir.statFile(io, entry.name, .{})).mtime.toNanoseconds();
        if (time < newest or (time == newest and filename != null and std.mem.lessThan(u8, entry.name, filename.?))) continue;
        filename = try a.dupe(u8, entry.name);
        newest = time;
    }
    const bytes = try dir.readFileAlloc(io, filename orelse return null, a, .limited(128 * 1024 * 1024));
    // Inference is optional. A partial write from an interrupted Hardhat
    // build must not prevent rebuilding with explicit settings.
    return std.json.parseFromSliceLeaky(BuildInfo, a, bytes, .{ .ignore_unknown_fields = true }) catch |err| switch (err) {
        error.OutOfMemory => return err,
        else => return null,
    };
}

fn resolve(a: Allocator, base: String, value: String) !String {
    if (value.len == 0 or std.mem.findScalar(u8, value, 0) != null) return error.InvalidPath;
    return path.resolveAlloc(a, &.{ base, try nativeFile(a, value) });
}

fn resolveAll(a: Allocator, root: String, paths: []const String, with_root: bool) ![]const String {
    const items = try a.alloc(String, paths.len + @as(usize, @intFromBool(with_root)));
    for (paths, 0..) |value, i| items[i] = try resolve(a, root, value);
    if (with_root) items[paths.len] = root;
    return items;
}

pub const SearchPaths = struct {
    include: []const String = &.{},
    allow: []const String = &.{},
    libraries: []const String = &.{},
    ignore: []const String = &.{},
};

fn canonicalPaths(self: Project, a: Allocator, values: []const String) ![]const String {
    const result = try a.alloc(String, values.len);
    for (result, values) |*out, value| {
        const candidate = try resolve(a, self.paths.root, value);
        out.* = Dir.cwd().realPathFileAlloc(self.io, candidate, a) catch |err| switch (err) {
            error.FileNotFound => candidate,
            else => return err,
        };
    }
    return result;
}

/// Resolve paths relative to the canonical project root and own them for
/// this project lifetime. Prepare all slices before changing project state.
pub fn addSearchPaths(self: *Project, extra: SearchPaths) !void {
    const a = self.arena.allocator();
    var paths = self.paths;
    inline for (.{ "include_paths", "allowed_paths", "libraries" }, .{ extra.include, extra.allow, extra.libraries }) |name, values| {
        if (values.len != 0) {
            @field(paths, name) = try std.mem.concat(a, String, &.{
                @field(paths, name), try self.canonicalPaths(a, values),
            });
        }
    }
    const ignored = try std.mem.concat(a, String, &.{
        self.ignored_paths, try self.canonicalPaths(a, extra.ignore),
    });
    self.ignored_paths = ignored;
    self.paths = paths;
}

fn ignoredPath(self: Project, name: String) bool {
    for (self.ignored_paths) |prefix| {
        if (!std.mem.startsWith(u8, name, prefix)) continue;
        if (name.len == prefix.len or std.fs.path.isSep(name[prefix.len])) return true;
    }
    return false;
}

fn less(_: void, a: String, b: String) bool {
    return std.mem.lessThan(u8, a, b);
}

/// Returns sorted absolute paths. The caller owns the array and its strings.
pub fn sourceFiles(self: Project, a: Allocator, io: Io, language: Input.Language) ![]const String {
    var files: std.ArrayList(String) = .empty;
    errdefer {
        for (files.items) |item| a.free(item);
        files.deinit(a);
    }
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    defer seen.deinit(a);
    const roots = [_]String{ self.paths.sources, self.paths.tests, self.paths.scripts };
    for (roots[0..if (self.layout == .synthetic) @as(usize, 1) else @as(usize, 3)]) |root| {
        if (self.ignoredPath(root)) continue;
        const dir = Dir.openDirAbsolute(io, root, .{ .iterate = true }) catch |err| switch (err) {
            error.FileNotFound => continue,
            else => return err,
        };
        defer dir.close(io);
        const physical = try Dir.cwd().realPathFileAlloc(io, root, a);
        defer a.free(physical);
        if (self.ignoredPath(physical)) continue;
        var links = std.heap.ArenaAllocator.init(a);
        defer links.deinit();
        const scratch = links.allocator();
        var extra_roots: ?[]const String = null;
        var followed: std.StringHashMapUnmanaged(void) = .empty;
        try followed.put(scratch, physical, {});
        var walker = try dir.walkSelectively(a);
        defer walker.deinit();
        while (try walker.next(io)) |entry| {
            var item = entry;
            // Keep logical names for imports. Resolve linked locations before
            // following them, enforcing the same physical ignore boundaries.
            if (item.kind == .sym_link or self.ignored_paths.len != 0) {
                const real = item.dir.realPathFileAlloc(io, item.basename, a) catch |err| switch (err) {
                    error.FileNotFound, error.NotDir, error.SymLinkLoop => continue,
                    else => return err,
                };
                defer a.free(real);
                if (self.ignoredPath(real)) continue;
                if (item.kind == .sym_link) {
                    if (!within(physical, real) and !within(self.paths.root, real)) {
                        if (extra_roots == null) {
                            const search = try self.resolverOptions(scratch, .{});
                            extra_roots = try std.mem.concat(scratch, String, &.{ search.include_paths, search.allow_paths });
                        }
                        for (extra_roots.?) |allowed| {
                            if (std.mem.eql(u8, allowed, real) or within(allowed, real)) break;
                        } else continue;
                    }
                    item.kind = (try item.dir.statFile(io, item.basename, .{})).kind;
                    if (item.kind == .directory) {
                        const parent = try item.dir.realPathFileAlloc(io, ".", a);
                        defer a.free(parent);
                        if (within(real, parent) or std.mem.eql(u8, real, parent) or followed.contains(real)) continue;
                        try followed.put(scratch, try scratch.dupe(u8, real), {});
                    }
                }
            }
            if (item.kind == .directory) {
                if (item.basename[0] == '.' or std.mem.eql(u8, item.basename, "node_modules")) continue;
                try walker.enter(io, item);
            } else if (item.kind == .file) {
                const lang = Input.Language.fromPath(item.path) catch continue;
                if (lang != language) continue;
                try files.ensureUnusedCapacity(a, 1);
                const name = try path.join(a, &.{ root, item.path });
                errdefer a.free(name);
                if (self.ignoredPath(name) or (try seen.getOrPut(a, name)).found_existing) {
                    a.free(name);
                    continue;
                }
                files.appendAssumeCapacity(name);
            }
        }
    }
    std.mem.sortUnstable(String, files.items, {}, less);
    return files.toOwnedSlice(a);
}

fn withoutSkipped(self: Project, a: Allocator, files: []const String) ![]const String {
    var kept: std.ArrayList(String) = .empty;
    for (files) |file| {
        const name = if (within(self.paths.root, file)) file[self.paths.root.len + 1 ..] else file;
        if (!try Foundry.skips(a, self.skipped, try portableName(a, name))) try kept.append(a, file);
    }
    return kept.items;
}

pub fn effectiveSettings(self: Project, overrides: Input.Settings) Input.Settings {
    if (overrides.json != null) return overrides;
    var merged = overrides;
    if (merged.optimizer == null) merged.optimizer = self.settings.optimizer;
    if (merged.evm_version == null) merged.evm_version = self.settings.evm_version;
    if (merged.via_ir == null) merged.via_ir = self.settings.via_ir;
    if (merged.remappings == null) merged.remappings = self.settings.remappings;
    return merged;
}

// Retain all standard JSON fields of the project (including optimizer
// details, libraries and metadata). Typed overrides win. A raw JSON override is
// already complete and is never merged with project settings.
fn buildSettings(self: Project, a: Allocator, overrides: Input.Settings) !Input.Settings {
    const typed = self.effectiveSettings(overrides);
    const profile = self.standard_settings orelse return typed;
    if (typed.json != null) return typed;
    var values = try typed.standardObject(a);
    var it = profile.object.iterator();
    while (it.next()) |field| {
        const key = field.key_ptr.*;
        if (std.mem.eql(u8, key, "optimizer")) {
            if (field.value_ptr.* == .object) {
                if (field.value_ptr.object.get("details")) |details| try values.object.getPtr("optimizer").?.object.put(a, "details", details);
            }
            continue;
        }
        if (std.mem.eql(u8, key, "metadata")) {
            if (typed.metadata_hash) |hash| {
                var meta = try @import("ast/tree.zig").copy(a, field.value_ptr.*);
                if (meta != .object) return error.InvalidSettings;
                try meta.object.put(a, "bytecodeHash", .{ .string = @tagName(hash) });
                try values.object.put(a, key, meta);
                continue;
            }
        }
        if (std.mem.eql(u8, key, "outputSelection")) {
            if (typed.parse_only) continue;
        } else if (values.object.contains(key)) continue;
        try values.object.put(a, key, field.value_ptr.*);
    }
    return .{ .json = try std.json.Stringify.valueAlloc(a, values, .{}), .remapping_format = typed.remapping_format };
}

/// Resolve explicit project version pins before executing compiler code.
pub fn checkVersion(self: Project, allocator: Allocator, io: Io, options: Options) !void {
    const expected = self.solc_version orelse return;
    if (options.solc.len == 0 or std.mem.findScalar(u8, options.solc, 0) != null) return error.InvalidArgument;
    const result = try std.process.run(allocator, io, .{
        .argv = &.{ options.solc, "--version" },
        .stdout_limit = .limited(4096),
        .stderr_limit = .limited(4096),
    });
    defer allocator.free(result.stdout);
    defer allocator.free(result.stderr);
    if (!result.term.success()) return error.CompilerProcessFailed;
    const marker = "Version: ";
    const index = std.mem.find(u8, result.stdout, marker) orelse return error.MissingCompilerVersion;
    const tail = result.stdout[index + marker.len ..];
    const actual = tail[0 .. std.mem.findAny(u8, tail, "+ \t\r\n") orelse tail.len];
    if (!std.mem.eql(u8, expected, actual)) return error.CompilerVersionMismatch;
}

/// Share the project root and search order during discovery and compilation.
/// Include slices are owned by the scratch arena for one request.
pub fn resolverOptions(self: Project, a: Allocator, base: Options) !Options {
    var options = base;
    options.base_path = self.paths.root;
    // solc counts each matching search root, including a repeated base.
    // Preserve the first occurrence across includes, defaults and overrides.
    const combined = try std.mem.concat(a, String, &.{ self.paths.include_paths, self.paths.libraries });
    const paths = try self.canonicalPaths(a, combined);
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    try seen.put(a, self.paths.root, {});
    var count: usize = 0;
    for (paths) |dir| {
        if ((try seen.getOrPut(a, dir)).found_existing) continue;
        combined[count] = dir;
        count += 1;
    }
    options.include_paths = combined[0..count];
    options.allow_paths = self.paths.allowed_paths;
    return options;
}

const tree = @import("ast/tree.zig");
const Dependency = struct { source: Input.Source, physical: String };
const Selection = struct {
    absolute_graph: bool = false,
    files: []const String = &.{},
    dependency: ?Dependency = null,
    entry: ?String = null,
};

// solc 0.8.4 emits only "file" in parsing mode. Derive the logical
// unit name using Solidity's relative paths and longest matching remapping.
// Newer compilers resolve this themselves, including context prefixes.
fn importSpelling(a: Allocator, parent: String, raw: String) !String {
    if (std.mem.startsWith(u8, raw, "./") or std.mem.startsWith(u8, raw, "../"))
        return path.resolveAllocPosix(a, &.{ path.dirnamePosix(parent) orelse ".", raw });
    return raw;
}

fn importName(a: Allocator, node: std.json.Value, parent: String, mappings: []const String) !String {
    const key = tree.text(node, "absolutePath");
    if (key.len != 0) return key;
    const raw = tree.text(node, "file");
    return remapImport(a, parent, try importSpelling(a, parent, raw), mappings);
}

fn remapImport(a: Allocator, parent: String, logical: String, mappings: []const String) !String {
    var longest_context: usize = 0;
    var longest_prefix: usize = 0;
    var replacement: ?String = null;
    for (mappings) |mapping| {
        const equal = std.mem.findScalar(u8, mapping, '=') orelse continue;
        const left = mapping[0..equal];
        const colon = std.mem.findScalar(u8, left, ':');
        const context = if (colon) |i| left[0..i] else "";
        const prefix = if (colon) |i| left[i + 1 ..] else left;
        if (context.len < longest_context or (context.len == longest_context and prefix.len < longest_prefix)) continue;
        if (!std.mem.startsWith(u8, parent, context) or !std.mem.startsWith(u8, logical, prefix)) continue;
        longest_context = context.len;
        longest_prefix = prefix.len;
        replacement = mapping[equal + 1 ..];
    }
    if (replacement) |target| return try std.mem.concat(a, u8, &.{ target, logical[longest_prefix..] });
    return logical;
}

// User rules have encoded drive prefixes. Interpret a literal drive path in
// that same coordinate system.
fn encodeImport(a: Allocator, node: std.json.Value, parent: String, name: String, mappings: []const String) !String {
    if (path.sep == '/' or !drivePath(name)) return name;
    const encoded = try windowsUnit(a, name);
    return if (std.mem.eql(u8, name, tree.text(node, "file"))) remapImport(a, parent, encoded, mappings) else encoded;
}

test "legacy parse-only imports use the importing unit, context and longest prefix" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var node: std.json.Value = .{ .object = .empty };
    try node.object.put(a, "file", .{ .string = "../dep/C.sol" });
    const parent = "contracts/util/A.sol";
    try t.expectEqualStrings("contracts/dep/C.sol", try importName(a, node, parent, &.{}));
    const mappings = [_]String{ "contracts/dep/=first/", "contracts/:contracts/dep/=lib/", "contracts/:contracts/=other/", "test/:contracts/dep/=wrong/" };
    try t.expectEqualStrings("lib/C.sol", try importName(a, node, parent, &mappings));
    try node.object.put(a, "absolutePath", .{ .string = "solc/C.sol" });
    try t.expectEqualStrings("solc/C.sol", try importName(a, node, parent, &mappings));
}

/// Names a discovered import like the build does: an absolute import of a
/// project file becomes that file's own unit. A supplied file keeps its unit
/// even if an include path has a file with the same name.
const UnitNames = struct {
    project: Project,
    absolute_graph: bool,
    supplied: std.StringHashMapUnmanaged(void),
    search: []const String,
    allowed: []const String,

    fn of(self: UnitNames, a: Allocator, key: String) !String {
        if (self.absolute_graph or !path.isAbsolute(key)) return key;
        const unit = try self.project.sourceName(a, key);
        return if (self.supplied.contains(unit) or try self.project.isProjectFile(a, self.search, self.allowed, unit, key)) unit else key;
    }
};

// Keep the import edges discovered in each parse batch. Output arenas
// expire between batches, so intern unit names in the request arena.
const ImportGraph = struct {
    edges: std.StringHashMapUnmanaged(std.ArrayList(String)) = .empty,
    pending: std.ArrayList(String) = .empty,

    fn collect(self: *ImportGraph, a: Allocator, names: UnitNames, unit: std.json.Value, parent: String, mappings: []const String) !void {
        var children: std.ArrayList(String) = .empty;
        for ((try tree.list(unit, "nodes")).items) |node| {
            if (!tree.is(node, "ImportDirective")) continue;
            const import = try encodeImport(a, node, parent, try importName(a, node, parent, mappings), mappings);
            if (import.len == 0) continue;
            const key = try names.of(a, import);
            const slot = try self.edges.getOrPut(a, key);
            if (!slot.found_existing) {
                slot.key_ptr.* = try a.dupe(u8, key);
                slot.value_ptr.* = .empty;
                try self.pending.append(a, slot.key_ptr.*);
            }
            try children.append(a, slot.key_ptr.*);
        }
        self.edges.getPtr(parent).?.* = children;
    }

    fn reachable(self: ImportGraph, a: Allocator, files: []const String, entry: String) ![]const String {
        var pending: std.ArrayList(String) = .empty;
        var needed: std.StringHashMapUnmanaged(void) = .empty;
        try pending.append(a, entry);
        while (pending.pop()) |file| {
            if ((try needed.getOrPut(a, file)).found_existing) continue;
            if (self.edges.get(file)) |children| try pending.appendSlice(a, children.items);
        }
        // Only explicit inputs are exempt from callback restrictions.
        var filtered: std.ArrayList(String) = .empty;
        for (files) |file| if (needed.contains(file)) {
            try filtered.append(a, file);
        };
        return filtered.items;
    }
};

test "named selection matches transitive closure on all three-unit graphs" {
    const t = std.testing;
    const units = [_]String{ "A.sol", "include/B.sol", "C.sol" };
    const supplied = [_]String{ units[0], units[2] };
    // The middle vertex is a callback unit. Include cycles and self-imports.
    for (0..512) |bits| {
        var arena = std.heap.ArenaAllocator.init(t.allocator);
        defer arena.deinit();
        const a = arena.allocator();
        var graph: ImportGraph = .{};
        var reach: [3][3]bool = undefined;
        for (units, 0..) |source, i| {
            var children: std.ArrayList(String) = .empty;
            for (units, 0..) |child, j| {
                const edge = bits & (@as(usize, 1) << @intCast(3 * i + j)) != 0;
                reach[i][j] = i == j or edge;
                if (edge) try children.append(a, child);
            }
            try graph.edges.put(a, source, children);
        }
        // Independent Floyd-Warshall reference.
        for (0..3) |k| {
            for (0..3) |i| {
                for (0..3) |j| reach[i][j] = reach[i][j] or (reach[i][k] and reach[k][j]);
            }
        }
        for (units, 0..) |entry, i| {
            const actual = try graph.reachable(a, &supplied, entry);
            var expected: usize = 0;
            for ([_]usize{ 0, 2 }) |j| {
                if (!reach[i][j]) continue;
                try t.expect(expected < actual.len);
                try t.expectEqualStrings(units[j], actual[expected]);
                expected += 1;
            }
            try t.expectEqual(expected, actual.len);
        }
    }
}

fn within(dir: String, file: String) bool {
    return dir.len != 0 and std.mem.startsWith(u8, file, dir) and file.len > dir.len and
        (path.isSep(dir[dir.len - 1]) or path.isSep(file[dir.len]));
}

// Workspace package managers link a package directory, sometimes under
// @scope, to its checkout. Accept the link only through its logical
// library path. Neither its parent directory nor links escaping the
// resolved package become compiler-wide allow paths.
fn linkedPackage(self: Project, a: Allocator, file: String, physical: String) !bool {
    if (self.layout == .synthetic) return false;
    for (self.paths.libraries) |library| {
        // Include search uses the physical library directory, whereas
        // Foundry remappings can retain the logical symlink spelling.
        const dir = if (within(library, file)) library else Dir.cwd().realPathFileAlloc(self.io, library, a) catch |err| switch (err) {
            error.FileNotFound, error.NotDir, error.AccessDenied => continue,
            else => return err,
        };
        if (!within(dir, file)) continue;
        const relative = std.mem.trimStart(u8, file[dir.len..], path.sep_str);
        var parts = std.mem.tokenizeScalar(u8, relative, path.sep);
        const first = parts.next() orelse continue;
        if (first[0] == '.') continue;
        const package = if (first[0] == '@') parts.next() orelse continue else first;
        if (package[0] == '.' or parts.next() == null) continue;
        const logical = if (first[0] == '@') try path.join(a, &.{ dir, first, package }) else try path.join(a, &.{ dir, package });
        const root = Dir.cwd().realPathFileAlloc(self.io, logical, a) catch |err| switch (err) {
            error.FileNotFound, error.NotDir, error.AccessDenied => continue,
            else => return err,
        };
        if (!std.mem.eql(u8, root, logical) and within(root, physical)) return true;
    }
    return false;
}

// The parse-only callback leaves imports unresolved. Follow only the
// logical names reported by solc, within configured search/allowed roots.
// Ignore unresolved imports here so an unrelated broken file cannot hide
// a valid target. Compiling a target still reports its own missing imports.
fn dependencyPath(self: Project, a: Allocator, search: []const String, allowed: []const String, key: String) !?String {
    if (std.mem.findScalar(u8, key, 0) != null) return null;
    var match: ?String = null;
    for (search) |base| {
        const file = try resolve(a, base, key);
        const physical = Dir.cwd().realPathFileAlloc(self.io, file, a) catch |err| switch (err) {
            error.FileNotFound, error.NotDir, error.AccessDenied => continue,
            else => return err,
        };
        for (allowed) |dir| {
            if (std.mem.eql(u8, dir, physical) or within(dir, physical)) break;
        } else if (!try self.linkedPackage(a, file, physical)) continue;
        if (match) |other| {
            if (!std.mem.eql(u8, other, physical)) return null;
        }
        match = physical;
        if (path.isAbsolute(key)) break;
    }
    return match;
}

// solc must find the same file under the relative name. An include path can
// hold another file with that name.
fn isProjectFile(self: Project, a: Allocator, search: []const String, allowed: []const String, unit: String, absolute: String) !bool {
    if (path.isAbsolute(unit)) return false;
    const lhs = try self.dependencyPath(a, search, allowed, unit) orelse return false;
    return std.mem.eql(u8, lhs, try self.dependencyPath(a, search, allowed, absolute) orelse return false);
}

fn dependency(self: Project, a: Allocator, search: []const String, allowed: []const String, key: String, remaining: *usize) !?Dependency {
    const file = try self.dependencyPath(a, search, allowed, key) orelse return null;
    const stat = try Dir.cwd().statFile(self.io, file, .{});
    if (stat.kind != .file) return null;
    const content = try Dir.cwd().readFileAlloc(self.io, file, a, .limited(remaining.*));
    remaining.* -= content.len;
    return .{ .source = .{ .path = key, .content = content }, .physical = file };
}

fn parseBatch(a: Allocator, parser: anytype, batch: *std.ArrayList(Input.Source), parse: Input.Settings, excluded: *bool) !Output {
    var parsed = try withUnits(try parser.compileSources(.solidity, batch.items, parse));
    errdefer parsed.deinit();
    // A single parser error suppresses every AST in a solc response.
    // Retry with the surviving units and retain the original graph for
    // a diagnostic build when no matching declaration can be found.
    while (parsed.hasCompilerErrors()) {
        excluded.* = true;
        var broken: std.StringHashMapUnmanaged(void) = .empty;
        for (parsed.diagnostics) |d| {
            if (d.severity != .@"error") continue;
            if (d.source_location) |loc| try broken.put(a, tree.text(loc, "file"), {});
        }
        var count: usize = 0;
        for (batch.items) |src| {
            if (broken.contains(src.path)) continue;
            batch.items[count] = src;
            count += 1;
        }
        if (count == 0 or count == batch.items.len) break;
        batch.shrinkRetainingCapacity(count);
        var retry = try withUnits(try parser.compileSources(.solidity, batch.items, parse));
        std.mem.swap(Output, &parsed, &retry);
        retry.deinit();
    }
    return parsed;
}

fn importedContract(self: Project, a: Allocator, parser: anytype, units: Output, files: []const String, name: String, parse: Input.Settings, selected: ?String, excluded: *bool, graph: *ImportGraph) !?Dependency {
    const pending = &graph.pending;
    const options = if (parser.options.base_path == null) try self.resolverOptions(a, parser.options) else parser.options;
    const search = try std.mem.concat(a, String, &.{ &.{self.paths.root}, options.include_paths });
    const allowed = try std.mem.concat(a, String, &.{ search, options.allow_paths });
    var supplied: std.StringHashMapUnmanaged(void) = .empty;
    for (files) |file| {
        try supplied.put(a, file, {});
        try graph.edges.put(a, file, .empty);
    }
    const names: UnitNames = .{ .project = self, .absolute_graph = path.isAbsolute(files[0]), .supplied = supplied, .search = search, .allowed = allowed };
    for (files) |file| {
        if (units.ast(file)) |unit| try graph.collect(a, names, unit, file, parse.remappings orelse &.{});
    }
    if (pending.items.len == 0) return null;
    parser.options = options;
    var remaining: usize = @TypeOf(parser.*).max_input_bytes;
    var match: ?Dependency = null;
    var physical: std.StringHashMapUnmanaged(String) = .empty;
    const selected_path = if (selected) |entry| try Dir.cwd().realPathFileAlloc(self.io, try resolve(a, self.paths.root, entry), a) else null;
    var batch: std.ArrayList(Input.Source) = .empty;
    while (pending.items.len != 0) {
        batch.clearRetainingCapacity();
        for (pending.items) |key| {
            if (try self.dependency(a, search, allowed, key, &remaining)) |dep| {
                try physical.put(a, key, dep.physical);
                try batch.append(a, dep.source);
            }
        }
        pending.clearRetainingCapacity();
        if (batch.items.len == 0) break;
        var parsed = try parseBatch(a, parser, &batch, parse, excluded);
        defer parsed.deinit();
        for (batch.items) |source| {
            const unit = parsed.ast(source.path) orelse continue;
            try graph.collect(a, names, unit, source.path, parse.remappings orelse &.{});
            _ = tree.contract(unit, name) catch |err| switch (err) {
                error.ContractNotFound => continue,
                else => return err,
            };
            const file = physical.get(source.path).?;
            if (selected_path) |entry| {
                if (std.mem.eql(u8, entry, file)) continue;
                return error.AmbiguousContract;
            }
            if (match) |prior| {
                if (std.mem.eql(u8, prior.physical, file)) continue;
                return error.AmbiguousContract;
            }
            match = .{ .source = source, .physical = file };
        }
    }
    return match;
}

// Ask solc for the import graph without type-checking unrelated contracts.
// The discovery compiler owns a separate cache, so it cannot evict a prior
// successful build of the selected closure.
fn selectFiles(self: Project, a: Allocator, compiler: anytype, root: Dir, files: []const String, name: String, settings: Input.Settings) !Selection {
    if (files.len == 0) return error.ContractNotFound;
    var options = compiler.options;
    options.cache_dir = null;
    options.capture_input = false;
    var parser = @TypeOf(compiler.*).init(compiler.allocator, compiler.io, options);
    defer parser.deinit();
    const mappings = if (settings.json) |json| (try std.json.parseFromSliceLeaky(
        struct { remappings: []const String = &.{} },
        a,
        json,
        .{ .ignore_unknown_fields = true },
    )).remappings else settings.remappings orelse &.{};
    const parse: Input.Settings = .{ .parse_only = true, .remappings = mappings, .remapping_format = settings.remapping_format };
    var units = try parseInventory(&parser, root, files, parse);
    defer units.deinit();
    // Some older compilers resolve imports even during discovery.
    // Retry with the project search paths before excluding broken files.
    if (options.base_path == null) {
        for (units.diagnostics) |d| {
            if (d.missingImport() == null) continue;
            parser.options = try self.resolverOptions(a, options);
            var resolved = try parseInventory(&parser, root, files, parse);
            std.mem.swap(Output, &units, &resolved);
            resolved.deinit();
            break;
        }
    }
    var excluded_broken = units.hasCompilerErrors();
    if (excluded_broken) {
        // Exclude files with parser errors on the discovery pass. If no
        // declaration can be found, preserve the original diagnostics.
        var broken: std.StringHashMapUnmanaged(void) = .empty;
        for (units.diagnostics) |d| {
            if (d.severity != .@"error") continue;
            if (d.source_location) |loc| try broken.put(a, tree.text(loc, "file"), {});
        }
        var valid: std.ArrayList(String) = .empty;
        for (files) |file| if (!broken.contains(file)) {
            try valid.append(a, file);
        };
        if (valid.items.len == 0) return .{ .files = files };
        // solc 0.4.11 does not locate errors but still returns every AST.
        // Without an AST, no declaration matches and all files compile.
        if (valid.items.len < files.len) {
            var retry = try parseInventory(&parser, root, valid.items, parse);
            std.mem.swap(Output, &units, &retry);
            retry.deinit();
            if (units.hasCompilerErrors()) return .{ .files = files };
        }
    }
    var selected: ?String = null;
    for (files) |file| {
        const unit = units.ast(file) orelse continue;
        _ = tree.contract(unit, name) catch |err| switch (err) {
            error.ContractNotFound => continue,
            else => return err,
        };
        if (selected) |prior| {
            const lhs = try Dir.cwd().realPathFileAlloc(self.io, try resolve(a, self.paths.root, prior), a);
            const rhs = try Dir.cwd().realPathFileAlloc(self.io, try resolve(a, self.paths.root, file), a);
            if (std.mem.eql(u8, lhs, rhs)) continue;
            return error.AmbiguousContract;
        }
        selected = file;
    }
    var graph: ImportGraph = .{};
    const dependency_match = try self.importedContract(a, &parser, units, files, name, parse, selected, &excluded_broken, &graph);
    const entry = if (dependency_match) |dep| dep.source.path else selected orelse return if (excluded_broken) .{ .files = files } else error.ContractNotFound;
    return .{ .files = try graph.reachable(a, files, entry), .dependency = dependency_match, .entry = entry };
}

pub fn compileProject(self: Project, compiler: anytype, overrides: Input.Settings) !Output {
    return self.compileSelection(compiler, overrides, null);
}

/// Convert a canonical file path into a solc source unit name. The result
/// borrows from file on Unix and from the caller's scratch arena on Windows.
pub fn sourceName(self: Project, scratch: Allocator, file: String) !String {
    const root = try portableName(scratch, self.paths.root);
    const unit = try portableName(scratch, file);
    if (std.mem.startsWith(u8, unit, root) and unit.len > root.len and
        (root[root.len - 1] == '/' or unit[root.len] == '/'))
        return std.mem.trimStart(u8, unit[root.len..], "/");
    return unit;
}

fn addAlias(a: Allocator, mapped: *std.json.Value, files: std.json.Value, alias: String, entry: std.json.Value) !void {
    if (files.object.contains(alias)) return;
    const slot = try mapped.object.getOrPut(a, alias);
    if (!slot.found_existing) slot.value_ptr.* = entry;
}

// solc uses ':' to separate an importer's context from the prefix.
// Use reversible, slash-separated unit names inside the disk graph.
// A drive colon in an absolute context would select the wrong rule.
const drive_prefix = "/@drive/";

fn drivePath(name: String) bool {
    return name.len >= 3 and std.ascii.isAlphabetic(name[0]) and name[1] == ':' and (name[2] == '/' or name[2] == '\\');
}

fn extendedDrive(name: String) bool {
    return std.mem.startsWith(u8, name, "\\\\?\\") and drivePath(name[4..]);
}

fn windowsUnit(a: Allocator, file: String) !String {
    const name = if (extendedDrive(file)) file[4..] else file;
    const normalized = if (drivePath(name)) try std.mem.concat(a, u8, &.{ drive_prefix, name[0..1], name[2..] }) else if (std.mem.findScalar(u8, name, '\\') != null) try a.dupe(u8, name) else return name;
    std.mem.replaceScalar(u8, normalized, '\\', '/');
    return normalized;
}

fn windowsFile(a: Allocator, unit: String) !String {
    if (!std.mem.startsWith(u8, unit, drive_prefix)) return unit;
    const tail = unit[drive_prefix.len..];
    if (tail.len < 2 or !std.ascii.isAlphabetic(tail[0]) or tail[1] != '/') return unit;
    const file = try std.mem.concat(a, u8, &.{ tail[0..1], ":", tail[1..] });
    std.mem.replaceScalar(u8, file, '/', '\\');
    return file;
}

fn nativeFile(a: Allocator, unit: String) !String {
    return if (path.sep == '/') unit else windowsFile(a, unit);
}

fn portableName(scratch: Allocator, name: String) !String {
    return if (path.sep == '/') name else windowsUnit(scratch, name);
}

fn windowsRule(a: Allocator, rule: String) !String {
    const equal = std.mem.findScalar(u8, rule, '=') orelse return rule;
    const lhs = rule[0..equal];
    const rhs = try windowsUnit(a, rule[equal + 1 ..]);
    // A drive colon is part of the path. Only a later one ends a context.
    const start: usize = if (drivePath(lhs)) 2 else if (extendedDrive(lhs)) 6 else 0;
    if (std.mem.findScalar(u8, lhs[start..], ':')) |offset| {
        const colon = start + offset;
        return std.mem.concat(a, u8, &.{ try windowsUnit(a, lhs[0..colon]), ":", try windowsUnit(a, lhs[colon + 1 ..]), "=", rhs });
    }
    return std.mem.concat(a, u8, &.{ try windowsUnit(a, lhs), "=", rhs });
}

fn graphRule(a: Allocator, raw: String) !String {
    return if (path.sep == '/') raw else windowsRule(a, raw);
}

fn absoluteNames(a: Allocator, files: []const String) ![]const String {
    if (path.sep == '/') return files;
    const names = try a.alloc(String, files.len);
    for (files, names) |file, *name| name.* = try windowsUnit(a, file);
    return names;
}

fn readUnits(a: Allocator, compiler: anytype, root: Dir, names: []const String) ![]const Input.Source {
    if (path.sep == '/') return compiler.readFiles(a, root, names, .solidity);
    const files = try a.alloc(String, names.len);
    for (names, files) |name, *file| file.* = try windowsFile(a, name);
    const sources = try compiler.readFiles(a, root, files, .solidity);
    const units = try a.dupe(Input.Source, sources);
    for (units, names) |*unit, name| unit.path = name;
    return units;
}

fn parseInventory(parser: anytype, root: Dir, names: []const String, settings: Input.Settings) !Output {
    if (path.sep == '/') return withUnits(try parser.compileFiles(root, names, settings));
    var scratch: std.heap.ArenaAllocator = .init(parser.allocator);
    defer scratch.deinit();
    return withUnits(try parser.compileSources(.solidity, try readUnits(scratch.allocator(), parser, root, names), settings));
}

// solc 0.4.11 emits only the AST shape that 0.4.12 replaced. Selection reads
// top-level contracts and imports, so give those nodes the current keys.
fn withUnits(parsed: Output) !Output {
    var out = parsed;
    errdefer out.deinit();
    const a = out.arena.allocator();
    const sources = tree.get(out.raw, "sources") orelse return out;
    if (sources.* != .object) return out;
    for (sources.object.values()) |*src| {
        if (tree.get(src.*, "ast") != null) continue;
        const nodes = tree.list((tree.get(src.*, "legacyAST") orelse continue).*, "children") catch continue;
        for (nodes.items) |*node| {
            var fields = (tree.get(node.*, "attributes") orelse continue).*;
            if (fields != .object) continue;
            try fields.object.put(a, "nodeType", .{ .string = tree.text(node.*, "name") });
            node.* = fields;
        }
        var unit: std.json.Value = .{ .object = .empty };
        try unit.object.put(a, "nodes", .{ .array = nodes.* });
        try src.object.put(a, "ast", unit);
    }
    return out;
}

test "Windows disk units keep drive letters out of solc remapping contexts" {
    const t = std.testing;
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const unit = try windowsUnit(a, "C:\\proj/src\\A.sol");
    try t.expectEqualStrings("/@drive/C/proj/src/A.sol", unit);
    try t.expectEqualStrings("C:\\proj\\src\\A.sol", try windowsFile(a, unit));
    try t.expectEqualStrings(unit, try windowsUnit(a, "\\\\?\\C:\\proj\\src\\A.sol"));
    try t.expectEqualStrings("/@drive/D/deps/A.sol", try windowsUnit(a, "D:/deps/A.sol"));
    try t.expectEqualStrings("/@drive/C/proj/src/:pkg/=/@drive/D/deps/", try windowsRule(a, "C:\\proj/src/:pkg/=D:/deps/"));
    try t.expectEqualStrings("pkg/=/@drive/C/proj/src/", try windowsRule(a, "pkg/=C:/proj/src/"));
    try t.expectEqualStrings("/@drive/C/pkg/=/@drive/D/src/", try windowsRule(a, "C:/pkg/=D:\\src\\"));
    try t.expectEqualStrings("/@drive/C/proj/src/:pkg/=/@drive/D/deps/", try windowsRule(a, "\\\\?\\C:\\proj\\src\\:pkg/=\\\\?\\D:\\deps\\"));
    try t.expectEqualStrings("/@drive/C/pkg/=lib/", try windowsRule(a, "\\\\?\\C:\\pkg\\=lib/"));
    try t.expect(importsDrive("import \"C:/proj/src/A.sol\";"));
    try t.expect(importsDrive("a ? b : c; import 'd:\\\\deps/A.sol';"));
    try t.expect(!importsDrive("import \"./A.sol\"; // see https://example.com: \"note: x\""));
}

/// Settings keyed by a filename use the same source identity as solc input.
/// The JSON object and any rewritten keys live in the caller's scratch arena.
/// Do not silently drop entries when two spellings address the same file.
pub fn fileSettings(self: Project, scratch: Allocator, settings: Input.Settings) !Input.Settings {
    return self.settingsFor(scratch, settings, .{});
}

fn requestedRemappings(a: Allocator, settings: Input.Settings) ![]const String {
    const json = settings.json orelse return settings.remappings orelse &.{};
    return (try std.json.parseFromSliceLeaky(struct { remappings: []const String = &.{} }, a, json, .{ .ignore_unknown_fields = true })).remappings;
}

/// Use one coordinate system for the entire disk request. An absolute
/// prefix can distinguish "/root/pkg/B.sol" from the bare "pkg/B.sol".
/// Shortening the former would conflate rules and can even erase a prefix
/// equal to the project root. External sources must keep their contexts.
pub fn diskNames(self: Project, a: Allocator, files: []const String, settings: Input.Settings) ![]const String {
    const root = try portableName(a, self.paths.root);
    for (try requestedRemappings(a, settings)) |raw| {
        const mapping = try graphRule(a, raw);
        const equal = std.mem.findScalar(u8, mapping, '=') orelse continue;
        const lhs = mapping[0..equal];
        const prefix = if (std.mem.findScalar(u8, lhs, ':')) |i| lhs[i + 1 ..] else lhs;
        if (path.isAbsolute(prefix)) return absoluteNames(a, files);
        // A root-qualified rule cannot be flattened if the resolver may
        // subsequently load an absolute unit outside this project.
        if (std.mem.findScalar(u8, lhs, ':')) |colon| {
            const context = std.mem.trimEnd(u8, lhs[0..colon], "/");
            if (std.mem.eql(u8, context, root)) {
                const paths = try self.resolverOptions(a, .{});
                for ([_][]const String{ paths.allow_paths, paths.include_paths }) |dirs| {
                    for (dirs) |dir| if (!std.mem.eql(u8, dir, self.paths.root) and !within(self.paths.root, dir)) return absoluteNames(a, files);
                }
            }
        }
    }
    const names = try a.alloc(String, files.len);
    for (files, names) |file, *name| {
        name.* = try self.sourceName(a, file);
        if (path.isAbsolute(name.*)) return absoluteNames(a, files);
    }
    return names;
}

// Contexts are matched against the importing unit. Only requests with
// entirely project-relative names and prefixes take this path.
fn relativeRemappings(self: Project, a: Allocator, settings: Input.Settings) !Input.Settings {
    const requested = try requestedRemappings(a, settings);
    if (requested.len == 0) return settings;
    const root = try portableName(a, self.paths.root);
    const mappings = try a.alloc(String, requested.len);
    var changed = false;
    for (requested, mappings) |raw, *rule| {
        const portable = try graphRule(a, raw);
        rule.* = if (settings.remapping_format == .solc) portable else try @import("Compatibility.zig").remapping(a, portable);
        if (!std.mem.eql(u8, rule.*, raw)) changed = true;
    }
    // solc compares context length before prefix length. A project-root
    // context becomes empty on relative names, so remove the global rules
    // shadowed by that context before comparing the remaining prefixes.
    const RootRule = struct { length: usize, prefix: String };
    var scoped: std.ArrayList(RootRule) = .empty;
    for (mappings) |mapping| {
        const equal = std.mem.findScalar(u8, mapping, '=') orelse continue;
        const colon = std.mem.findScalar(u8, mapping[0..equal], ':') orelse continue;
        const context = mapping[0..colon];
        if (context.len == 0 or !std.mem.eql(u8, std.mem.trimEnd(u8, context, "/"), root)) continue;
        const prefix = mapping[colon + 1 .. equal];
        if (prefix.len != 0) try scoped.append(a, .{ .length = context.len, .prefix = prefix });
    }
    var translated: std.ArrayList(String) = .empty;
    for (mappings) |mapping| {
        const equal = std.mem.findScalar(u8, mapping, '=') orelse {
            try translated.append(a, mapping);
            continue;
        };
        const lhs = mapping[0..equal];
        const colon = std.mem.findScalar(u8, lhs, ':');
        const context = if (colon) |i| lhs[0..i] else "";
        const prefix = if (colon) |i| lhs[i + 1 ..] else lhs;
        const local_context = if (std.mem.eql(u8, context, root)) "" else try self.sourceName(a, context);
        // Normalize the destination without changing rule priority. Inferring
        // an exact prefix from a matching destination would defeat an
        // unrelated longer rule with a different destination.
        if (local_context.len == 0) {
            var shadowed = false;
            for (scoped.items) |rule| {
                if (rule.length > context.len and std.mem.startsWith(u8, prefix, rule.prefix)) {
                    shadowed = true;
                    break;
                }
            }
            if (shadowed) {
                changed = true;
                continue;
            }
        }
        const target = mapping[equal + 1 ..];
        const local_target = try self.sourceName(a, target);
        const target_changed = !std.mem.eql(u8, local_target, target);
        const rhs = if (target_changed) try std.mem.concat(a, u8, &.{ "=", local_target }) else mapping[equal..];
        try translated.append(a, if (target_changed) try std.mem.concat(a, u8, &.{ lhs, rhs }) else mapping);
        changed = changed or target_changed;
        if (std.mem.eql(u8, local_context, context)) continue;
        const qualifier = if (local_context.len == 0) "" else try std.mem.concat(a, u8, &.{ local_context, ":" });
        if (prefix.len != 0) try translated.append(a, try std.mem.concat(a, u8, &.{ qualifier, prefix, rhs }));
    }
    if (!changed and translated.items.len == mappings.len) return settings;
    return replaceRemappings(a, settings, translated.items);
}

fn replaceRemappings(a: Allocator, settings: Input.Settings, rules: []const String) !Input.Settings {
    if (settings.json == null) {
        var result = settings;
        result.remapping_format = .solc;
        result.remappings = rules;
        return result;
    }
    var obj = try settings.standardObject(a);
    var array = std.json.Array.init(a);
    for (rules) |item| try array.append(.{ .string = item });
    try obj.object.put(a, "remappings", .{ .array = array });
    return .{ .json = try std.json.Stringify.valueAlloc(a, obj, .{}), .remapping_format = .solc };
}

// Keep configured prefixes and destinations intact. Only contexts
// naming local importers need a second spelling for an absolute graph.
fn absoluteRemappings(self: Project, a: Allocator, settings: Input.Settings) !Input.Settings {
    const requested = try requestedRemappings(a, settings);
    if (requested.len == 0) return settings;
    const root = try portableName(a, self.paths.root);
    const base = if (std.mem.endsWith(u8, root, "/")) root else try std.mem.concat(a, u8, &.{ root, "/" });
    var translated: std.ArrayList(String) = .empty;
    for (requested) |raw| {
        const portable = try graphRule(a, raw);
        const rule = if (settings.remapping_format == .solc) portable else try @import("Compatibility.zig").remapping(a, portable);
        const equal = std.mem.findScalar(u8, rule, '=') orelse return error.InvalidRemapping;
        try translated.append(a, rule);
        if (std.mem.findScalar(u8, rule[0..equal], ':')) |colon| {
            const context = rule[0..colon];
            if (context.len != 0 and !path.isAbsolute(context)) {
                try translated.append(a, try std.mem.concat(a, u8, &.{ base, rule }));
            }
        }
    }
    return replaceRemappings(a, settings, translated.items);
}

// A directory prefix inferred from one input can hide an unrelated
// include-path file. Ask solc for the actual import edges instead. Only
// qualify a bare name when the supplied inventory or the project root
// resolves it. An include-only or ambiguous name stays with solc.
pub fn resolveDiskImports(self: Project, a: Allocator, compiler: anytype, sources: []const Input.Source, absolute_graph: bool, settings: Input.Settings) !Input.Settings {
    if (sources.len == 0) return settings;
    if (!canParse(compiler.options)) {
        // Absolute units already match absolute literals, except on Windows
        // where the units encode the drive.
        if (absolute_graph and path.sep == '/') return settings;
        return self.aliasLiterals(a, compiler, sources, absolute_graph, settings);
    }
    if (!absolute_graph) {
        // A Windows drive literal can resolve successfully under a second
        // identity. Other relative graphs only need this pass on recovery.
        if (path.sep == '/') return settings;
        for (sources) |src| {
            if (importsDrive(src.content)) break;
        } else return settings;
    }
    return self.resolveImportEdges(a, compiler, sources, absolute_graph, settings);
}

// Without a parsing mode, map absolute literals in the supplied text to
// their project units. solc before 0.6.9 would load them again under a second name
// and later releases would not find them. Each rule names its importer and
// starts from the configured remappings. Literals that already resolve are
// repeated because a rule for one path also matches longer paths. A literal
// outside an import adds an unused rule. Drive literals always get their
// encoded name, which configured rules and other importers also use.
fn aliasLiterals(self: Project, a: Allocator, compiler: anytype, sources: []const Input.Source, absolute_graph: bool, settings: Input.Settings) !Input.Settings {
    const rules = try requestedRemappings(a, settings);
    const opts = try self.resolverOptions(a, compiler.options);
    const search = try std.mem.concat(a, String, &.{ &.{self.paths.root}, opts.include_paths });
    const allowed = try std.mem.concat(a, String, &.{ search, opts.allow_paths });
    var units: std.StringHashMapUnmanaged(void) = .empty;
    for (sources) |src| try units.put(a, src.path, {});
    var edges: std.json.ArrayHashMap(String) = .{};
    var remaining: usize = @TypeOf(compiler.*).max_input_bytes;
    var changed = false;
    for (sources) |src| {
        if (std.mem.find(u8, src.content, "import") == null or std.mem.findAny(u8, src.path, ":=") != null) continue;
        var start: usize = 0;
        while (std.mem.findAnyPos(u8, src.content, start, "\"'")) |quote| {
            start = quote + 1;
            const tail = src.content[start..];
            const literal = tail[0 .. std.mem.findAny(u8, tail, "\"'\r\n") orelse break];
            if (!path.isAbsolute(literal) or std.mem.findAny(u8, literal, "\\=") != null) continue;
            const drive = path.sep != '/' and drivePath(literal);
            const name = if (drive) try windowsUnit(a, literal) else literal;
            var target = try remapImport(a, src.path, name, rules);
            if (drive) changed = true;
            if (path.isAbsolute(target)) {
                const unit = if (units.contains(target)) target else try self.sourceName(a, target);
                if (units.contains(unit) or (!absolute_graph and try self.isProjectFile(a, search, allowed, unit, target))) {
                    target = unit;
                    changed = true;
                } else if (!drive and std.mem.eql(u8, target, name)) target = literal;
            }
            const size = src.path.len + literal.len + target.len + 2;
            if (size > remaining) return error.InputTooLarge;
            remaining -= size;
            try edges.map.put(a, try std.mem.concat(a, u8, &.{ src.path, ":", literal }), target);
        }
    }
    if (!changed) return settings;
    var all: std.ArrayList(String) = .empty;
    try all.appendSlice(a, rules);
    for (edges.map.keys(), edges.map.values()) |edge, target| try all.append(a, try std.mem.concat(a, u8, &.{ edge, "=", target }));
    return replaceRemappings(a, settings, all.items);
}

// Avoid an extra compiler process for ordinary relative projects. A false
// positive in a comment or string only costs the parsing pass.
fn importsDrive(content: String) bool {
    var start: usize = 0;
    while (std.mem.findScalarPos(u8, content, start, ':')) |colon| : (start = colon + 1) {
        if (colon < 2 or !drivePath(content[colon - 1 ..])) continue;
        const quote = content[colon - 2];
        if (quote == '"' or quote == '\'') return true;
    }
    return false;
}

// solc added stopAfter in 0.7.3. Earlier releases cannot report imports
// without resolving them.
fn canParse(options: Options) bool {
    const version = options.solc_version orelse return true;
    return version.order(.{ .major = 0, .minor = 7, .patch = 3 }) != .lt;
}

fn resolveImportEdges(self: Project, a: Allocator, compiler: anytype, sources: []const Input.Source, absolute_graph: bool, settings: Input.Settings) !Input.Settings {
    if (!canParse(compiler.options)) return settings;
    var arena: std.heap.ArenaAllocator = .init(compiler.allocator);
    defer arena.deinit();
    const tmp = arena.allocator();
    var batch: std.ArrayList(Input.Source) = .empty;
    // Explicit source units outrank filesystem callbacks. A previous
    // callback lookup (even a successful one) must not mask ambiguity.
    var seen: std.StringHashMapUnmanaged(bool) = .empty;
    var remaining: usize = @TypeOf(compiler.*).max_input_bytes;
    var edge_bytes: usize = @TypeOf(compiler.*).max_input_bytes;
    for (sources) |src| {
        remaining -|= src.content.len;
        try seen.put(tmp, src.path, true);
        if (std.mem.find(u8, src.content, "import") != null) try batch.append(tmp, src);
    }
    if (batch.items.len == 0) return settings;
    const opts = try self.resolverOptions(tmp, compiler.options);
    const search = try std.mem.concat(tmp, String, &.{ &.{self.paths.root}, opts.include_paths });
    const allowed = try std.mem.concat(tmp, String, &.{ search, opts.allow_paths });
    var options = compiler.options;
    options.cache_dir = null;
    options.capture_input = false;
    var parser = @TypeOf(compiler.*).init(compiler.allocator, compiler.io, options);
    defer parser.deinit();
    const rules = try requestedRemappings(tmp, settings);
    const parse: Input.Settings = .{ .parse_only = true, .remappings = rules, .remapping_format = .solc };
    var edges: std.json.ArrayHashMap(String) = .{};
    var changed = false;
    var excluded = false;
    var next: std.ArrayList(Input.Source) = .empty;
    while (batch.items.len != 0) {
        var parsed = try parseBatch(tmp, &parser, &batch, parse, &excluded);
        defer parsed.deinit();
        next.clearRetainingCapacity();
        for (batch.items) |source| {
            const unit = parsed.ast(source.path) orelse continue;
            for ((try tree.list(unit, "nodes")).items) |node| {
                if (!tree.is(node, "ImportDirective")) continue;
                const name = try importName(tmp, node, source.path, rules);
                if (name.len == 0 or std.mem.findScalar(u8, name, 0) != null) continue;
                var resolved = try encodeImport(tmp, node, source.path, name, rules);
                if (!absolute_graph and path.isAbsolute(resolved)) {
                    const unit_name = try self.sourceName(tmp, resolved);
                    if ((seen.get(unit_name) orelse false) or try self.isProjectFile(tmp, search, allowed, unit_name, resolved)) resolved = unit_name;
                } else if (absolute_graph and !path.isAbsolute(resolved)) {
                    const local = try portableName(tmp, try resolve(tmp, self.paths.root, resolved));
                    if (seen.get(local) orelse false) {
                        resolved = local;
                    } else if (try self.dependencyPath(tmp, search, allowed, resolved)) |physical| {
                        if (try self.dependencyPath(tmp, search, allowed, local)) |direct| {
                            if (std.mem.eql(u8, physical, direct)) resolved = local;
                        }
                    }
                }
                // Rules are prefixes. Retain longer matching imports and
                // explicit remap results in the same importing file too.
                const raw = try importSpelling(tmp, source.path, tree.text(node, "file"));
                if (raw.len != 0 and std.mem.findScalar(u8, raw, '=') == null and std.mem.findScalar(u8, source.path, '=') == null) {
                    const size = source.path.len + raw.len + resolved.len + 2;
                    if (size > edge_bytes) return error.InputTooLarge;
                    edge_bytes -= size;
                    const edge = try std.mem.concat(tmp, u8, &.{ source.path, ":", raw });
                    try edges.map.put(tmp, edge, try tmp.dupe(u8, resolved));
                    changed = changed or !std.mem.eql(u8, name, resolved);
                }
                if (seen.contains(resolved)) continue;
                const owned = try tmp.dupe(u8, resolved);
                try seen.put(tmp, owned, false);
                const dep = try self.dependency(tmp, search, allowed, owned, &remaining) orelse continue;
                if (std.mem.find(u8, dep.source.content, "import") != null) try next.append(tmp, dep.source);
            }
        }
        std.mem.swap(std.ArrayList(Input.Source), &batch, &next);
    }
    if (!changed) return settings;
    const all = try a.alloc(String, rules.len + edges.map.count());
    for (rules, all[0..rules.len]) |rule, *out| out.* = try a.dupe(u8, rule);
    for (edges.map.keys(), edges.map.values(), all[rules.len..]) |edge, resolved, *out| out.* = try std.mem.concat(a, u8, &.{ edge, "=", resolved });
    return replaceRemappings(a, settings, all);
}

pub fn diskSettings(self: Project, scratch: Allocator, settings: Input.Settings, sources: []const Input.Source) !Input.Settings {
    const absolute = sources.len != 0 and path.isAbsolute(sources[0].path);
    const names = try scratch.alloc(String, sources.len);
    for (sources, names) |src, *name| name.* = src.path;
    const normalized = if (absolute) try self.absoluteRemappings(scratch, settings) else try self.relativeRemappings(scratch, settings);
    return self.settingsFor(scratch, normalized, .{ .files = names, .absolute_graph = absolute });
}

fn settingsFor(self: Project, scratch: Allocator, settings: Input.Settings, selection: Selection) !Input.Settings {
    if (settings.json == null) return settings;
    var obj = try settings.standardObject(scratch);
    var changed = false;
    var search: ?[]const String = null;
    var physical_files: ?[]const String = null;
    var resolved: []const String = undefined;
    const absolute_graph = selection.absolute_graph;
    for ([_]String{ "libraries", "outputSelection", "modelChecker" }) |key| {
        const files = keyedFiles(&obj, key) orelse continue;
        var mapped: std.json.Value = .{ .object = .empty };
        for (files.object.keys(), files.object.values()) |name, entry| {
            // Keep the original key for bare imports from include paths.
            // Explicit absolute entries take precedence over this alias.
            if (absolute_graph and name.len != 0 and !path.isAbsolute(name) and !std.mem.eql(u8, name, "*")) {
                const qualified = try portableName(scratch, try resolve(scratch, self.paths.root, name));
                try addAlias(scratch, &mapped, files.*, qualified, entry);
                changed = true;
            }
            const logical = if (path.isAbsolute(name)) blk: {
                if (std.mem.findScalar(u8, name, 0) != null) return error.InvalidPath;
                const physical = Dir.cwd().realPathFileAlloc(self.io, name, scratch) catch |err| switch (err) {
                    error.FileNotFound, error.NotDir => try path.resolveAlloc(scratch, &.{name}),
                    else => return err,
                };
                // The compiler uses the logical spelling from the input graph.
                // Prefer a direct selection, then translate physical source roots
                // back to their logical project names (including directory links).
                if (selection.dependency) |dep| {
                    if (std.mem.eql(u8, dep.physical, physical)) break :blk dep.source.path;
                }
                const physical_key = try portableName(scratch, physical);
                for (selection.files) |unit| {
                    if (std.mem.eql(u8, unit, physical_key)) break :blk unit;
                }
                const absolute = try path.resolveAlloc(scratch, &.{name});
                const absolute_key = try portableName(scratch, absolute);
                if (absolute_graph) for (selection.files) |unit| {
                    if (std.mem.eql(u8, unit, absolute_key)) break :blk unit;
                };
                const direct = try self.sourceName(scratch, absolute);
                for (selection.files) |unit| {
                    if (std.mem.eql(u8, unit, direct)) break :blk direct;
                }
                const canonical = try self.sourceName(scratch, physical);
                for (selection.files) |unit| {
                    if (std.mem.eql(u8, unit, canonical)) break :blk canonical;
                }
                // Links may occur anywhere under a source root, including
                // links to individual files. Resolve the selected inventory
                // lazily, at most once across all three settings maps.
                if (selection.files.len != 0) {
                    if (physical_files == null) physical_files = try self.canonicalPaths(scratch, selection.files);
                    var first: ?String = null;
                    for (selection.files, physical_files.?) |unit, real| {
                        if (!std.mem.eql(u8, physical, real)) continue;
                        if (first == null) first = unit else try addAlias(scratch, &mapped, files.*, unit, entry);
                    }
                    if (first) |unit| break :blk unit;
                }
                if (absolute_graph) break :blk absolute_key;
                // Imports keep their logical spelling through a linked package.
                // A bare name must never shadow a different project input.
                if (!std.mem.eql(u8, direct, canonical) and !path.isAbsolute(direct)) {
                    try addAlias(scratch, &mapped, files.*, direct, entry);
                    changed = true;
                }
                if (search == null) {
                    search = try std.mem.concat(scratch, String, &.{ self.paths.include_paths, self.paths.libraries });
                    resolved = try self.canonicalPaths(scratch, search.?);
                }
                for (search.?, resolved) |logical_dir, real_dir| {
                    for ([_]String{ absolute, physical }, [_]String{ logical_dir, real_dir }, 0..) |file, dir, index| {
                        if (index == 1 and std.mem.eql(u8, absolute, physical) and std.mem.eql(u8, logical_dir, real_dir)) continue;
                        if (!within(dir, file)) continue;
                        const suffix = std.mem.trimStart(u8, file[dir.len..], path.sep_str);
                        if (index == 1 and !std.mem.eql(u8, logical_dir, real_dir)) {
                            const linked = try self.sourceName(scratch, try path.join(scratch, &.{ logical_dir, suffix }));
                            if (!std.mem.eql(u8, linked, canonical)) {
                                try addAlias(scratch, &mapped, files.*, linked, entry);
                                changed = true;
                            }
                        }
                        const bare = try portableName(scratch, suffix);
                        if (bare.len == 0 or std.mem.eql(u8, bare, canonical)) continue;
                        const local = try resolve(scratch, self.paths.root, bare);
                        if (Dir.cwd().realPathFileAlloc(self.io, local, scratch)) |real| {
                            if (!std.mem.eql(u8, real, physical)) continue;
                        } else |err| switch (err) {
                            error.FileNotFound, error.NotDir => {},
                            else => return err,
                        }
                        try addAlias(scratch, &mapped, files.*, bare, entry);
                        changed = true;
                    }
                }
                break :blk canonical;
            } else name;
            if (mapped.object.contains(logical)) return error.DuplicateSourcePath;
            try mapped.object.put(scratch, logical, entry);
            if (!std.mem.eql(u8, logical, name)) changed = true;
        }
        // Disk requests may canonicalize the input before solc sees it.
        // Resolve relative selectors through directory and file links after
        // explicit keys, retaining the original for package imports.
        if (selection.files.len != 0 or selection.dependency != null) {
            for (files.object.keys(), files.object.values()) |name, entry| {
                if (name.len == 0 or path.isAbsolute(name) or std.mem.eql(u8, name, "*")) continue;
                const candidate = try resolve(scratch, self.paths.root, name);
                const physical = Dir.cwd().realPathFileAlloc(self.io, candidate, scratch) catch |err| switch (err) {
                    error.FileNotFound, error.NotDir, error.AccessDenied => continue,
                    else => return err,
                };
                const before = mapped.object.count();
                if (selection.dependency) |dep| {
                    if (std.mem.eql(u8, dep.physical, physical)) try addAlias(scratch, &mapped, files.*, dep.source.path, entry);
                }
                if (physical_files == null) physical_files = try self.canonicalPaths(scratch, selection.files);
                for (selection.files, physical_files.?) |unit, real| {
                    if (std.mem.eql(u8, physical, real)) try addAlias(scratch, &mapped, files.*, unit, entry);
                }
                changed = changed or mapped.object.count() != before;
            }
        }
        files.* = mapped;
    }
    if (!changed) return settings;
    return .{ .json = try std.json.Stringify.valueAlloc(scratch, obj, .{}), .remapping_format = settings.remapping_format };
}

/// Without a project layout solc receives plain absolute names. It joins
/// relative imports with forward slashes only, so Windows files and the
/// settings that refer to them must share that spelling.
pub fn slashName(a: Allocator, file: String) !String {
    const name = if (extendedDrive(file)) file[4..] else file;
    return if (std.mem.findScalar(u8, name, '\\') == null) name else std.mem.replaceOwned(u8, a, name, "\\", "/");
}

pub fn slashSettings(a: Allocator, settings: Input.Settings) !Input.Settings {
    if (settings.json == null) {
        const rules = settings.remappings orelse return settings;
        const slashed = try a.alloc(String, rules.len);
        for (rules, slashed) |rule, *out| out.* = try slashRule(a, rule);
        var result = settings;
        result.remappings = slashed;
        return result;
    }
    var obj = try settings.standardObject(a);
    if (obj.object.getPtr("remappings")) |rules| if (rules.* == .array) {
        for (rules.array.items) |*rule| if (rule.* == .string) {
            rule.string = try slashRule(a, rule.string);
        };
    };
    for ([_]String{ "libraries", "outputSelection", "modelChecker" }) |key| {
        const files = keyedFiles(&obj, key) orelse continue;
        var mapped: std.json.Value = .{ .object = .empty };
        for (files.object.keys(), files.object.values()) |name, entry| {
            const unit = try slashName(a, name);
            if (std.mem.eql(u8, unit, name)) try mapped.object.put(a, name, entry) else try addAlias(a, &mapped, files.*, unit, entry);
        }
        files.* = mapped;
    }
    return .{ .json = try std.json.Stringify.valueAlloc(a, obj, .{}), .remapping_format = settings.remapping_format };
}

fn slashRule(a: Allocator, rule: String) !String {
    const equal = std.mem.findScalar(u8, rule, '=') orelse return rule;
    return std.mem.concat(a, u8, &.{ try slashName(a, rule[0..equal]), "=", try slashName(a, rule[equal + 1 ..]) });
}

test "standalone Windows settings use the same names as their sources" {
    const t = std.testing;
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try t.expectEqualStrings("C:/dir/A.sol", try slashName(a, "\\\\?\\C:\\dir\\A.sol"));
    try t.expectEqualStrings("//host/share/A.sol", try slashName(a, "\\\\host\\share\\A.sol"));
    const actual = try slashSettings(a, .{ .json =
        \\{"remappings":["pkg/=C:\\deps\\"],"libraries":{"C:\\dir\\L.sol":{"L":"0x1"},"C:/dir/M.sol":{"M":"0x2"},"C:\\dir\\M.sol":{"M":"0x3"}},
        \\"outputSelection":{"*":{"*":["abi"]},"\\\\?\\C:\\dir\\A.sol":{"A":["ir"]}},"modelChecker":{"contracts":{"C:\\dir\\A.sol":["A"]}}}
    });
    try t.expectEqualStrings(
        \\{"remappings":["pkg/=C:/deps/"],"libraries":{"C:/dir/L.sol":{"L":"0x1"},"C:/dir/M.sol":{"M":"0x2"}},"outputSelection":{"*":{"*":["abi"]},"C:/dir/A.sol":{"A":["ir"]}},"modelChecker":{"contracts":{"C:/dir/A.sol":["A"]}}}
    , actual.json.?);
}

fn keyedFiles(settings: *std.json.Value, key: String) ?*std.json.Value {
    const field = settings.object.getPtr(key) orelse return null;
    if (field.* != .object) return null;
    const files = if (std.mem.eql(u8, key, "modelChecker"))
        field.object.getPtr("contracts") orelse return null
    else
        field;
    return if (files.* == .object) files else null;
}

// Only the compiler knows the complete set of imported unit names after
// remapping and package links. Match unresolved settings against its actual
// graph. An explicitly supplied source (including a virtual one) keeps its
// own key, even if a disk file has the same spelling.
fn importedSettings(self: Project, a: Allocator, options: Options, units: []const Input.Source, requested: Input.Settings, sent: Input.Settings, out: Output, kind: SourceKind) !?Input.Settings {
    if (requested.json == null or sent.json == null or out.hasCompilerErrors()) return null;
    const graph = out.raw.object.get("sources") orelse return null;
    if (graph.object.count() <= units.len) return null;
    var original = try requested.standardObject(a);
    var corrected = try sent.standardObject(a);
    var changed = false;
    var imports: std.StringHashMapUnmanaged(std.ArrayList(String)) = .empty;
    var indexed = false;
    for ([_]String{ "libraries", "outputSelection", "modelChecker" }) |key| {
        const from = keyedFiles(&original, key) orelse continue;
        const to = keyedFiles(&corrected, key) orelse continue;
        for (from.object.keys(), from.object.values()) |name, entry| {
            if (name.len == 0 or std.mem.eql(u8, name, "*")) continue;
            if (!path.isAbsolute(name) and kind != .files) continue;
            if (std.mem.findScalar(u8, name, 0) != null) return error.InvalidPath;
            if (!indexed) {
                var explicit: std.StringHashMapUnmanaged(void) = .empty;
                for (units) |src| try explicit.put(a, src.path, {});
                const search = try std.mem.concat(a, String, &.{ &.{self.paths.root}, options.include_paths });
                const allowed = try std.mem.concat(a, String, &.{ search, options.allow_paths });
                for (graph.object.keys()) |unit| {
                    if (explicit.contains(unit)) continue;
                    const physical = try self.dependencyPath(a, search, allowed, unit) orelse continue;
                    const slot = try imports.getOrPut(a, physical);
                    if (!slot.found_existing) slot.value_ptr.* = .empty;
                    try slot.value_ptr.append(a, unit);
                }
                indexed = true;
            }
            const candidate = try resolve(a, self.paths.root, name);
            const physical = Dir.cwd().realPathFileAlloc(self.io, candidate, a) catch |err| switch (err) {
                error.FileNotFound, error.NotDir, error.AccessDenied => continue,
                else => return err,
            };
            const aliases = imports.get(physical) orelse continue;
            for (aliases.items) |alias| {
                if (to.object.contains(alias)) continue;
                try to.object.put(a, alias, entry);
                changed = true;
            }
        }
    }
    if (!changed) return null;
    return .{ .json = try std.json.Stringify.valueAlloc(a, corrected, .{}), .remapping_format = sent.remapping_format };
}

const Graph = struct { output: Output, inputs: []const Input.Source, settings: Input.Settings };

// solc may prefix absolute imports with --base-path or reject a
// workspace link outside its search roots. Supply only the requested
// units in batches. Keep ordinary missing and ambiguous imports intact.
fn recoverableImport(d: Output.Diagnostic) ?String {
    const key = d.missingImport() orelse return null;
    if (path.isAbsolute(key) or std.mem.find(u8, d.message, "File outside of allowed directories") != null) return key;
    return null;
}

fn compileGraph(self: Project, a: Allocator, compiler: anytype, initial: []const Input.Source, absolute_graph: bool, requested: Input.Settings, kind: SourceKind) !Graph {
    var settings = requested;
    var result = try compiler.compileSources(.solidity, initial, settings);
    for (result.diagnostics) |d| {
        if (recoverableImport(d) != null) break;
    } else {
        const graph = result.raw.object.get("sources");
        if (!compiler.options.capture_input or result.hasCompilerErrors() or graph == null or graph.?.object.count() <= initial.len)
            return .{ .output = result, .inputs = initial, .settings = settings };
    }

    var sources: std.ArrayList(Input.Source) = .empty;
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    var remaining: usize = @TypeOf(compiler.*).max_input_bytes;
    var search: []const String = undefined;
    var allowed: []const String = undefined;
    // Builds without a project layout keep plain drive names, so a drive
    // literal already names its unit. Every other disk graph encodes it.
    const encoded = path.sep != '/' and kind == .files and for (initial) |src| {
        if (drivePath(src.path)) break false;
    } else true;
    var aliased: std.StringHashMapUnmanaged(usize) = .empty;
    var pass: usize = 0;
    {
        errdefer result.deinit();
        search = try std.mem.concat(a, String, &.{ &.{self.paths.root}, compiler.options.include_paths });
        allowed = try std.mem.concat(a, String, &.{ search, compiler.options.allow_paths });
        try sources.appendSlice(a, initial);
        for (initial) |src| {
            try seen.put(a, src.path, {});
            remaining -|= src.content.len;
        }
    }
    while (true) : (pass += 1) {
        const before = sources.items.len;
        var alias_needed = false;
        {
            errdefer result.deinit();
            for (result.diagnostics) |d| {
                const key = recoverableImport(d) orelse continue;
                if (seen.contains(key)) continue;
                const drive = encoded and drivePath(key);
                const known = !drive and kind == .files and path.isAbsolute(key) and !absolute_graph and known: {
                    const unit = try self.sourceName(a, key);
                    break :known !path.isAbsolute(unit) and (seen.contains(unit) or try self.isProjectFile(a, search, allowed, unit, key));
                };
                if (drive or known) {
                    // Remappings and other importers use the unit's own name.
                    // Supply this one only if an alias has no effect.
                    // A later pass can find another importer of the file.
                    const parent = if (d.source_location) |loc| tree.text(loc, "file") else "";
                    const slot = try aliased.getOrPut(a, try std.mem.concat(a, u8, &.{ parent, ":", key }));
                    if (!slot.found_existing) slot.value_ptr.* = pass;
                    if (slot.value_ptr.* == pass) {
                        alias_needed = true;
                        // Without a parsing mode, only supplied text can be
                        // searched for the literal.
                        if (!canParse(compiler.options) and parent.len != 0 and !seen.contains(parent)) {
                            const importer = try a.dupe(u8, parent);
                            try seen.put(a, importer, {});
                            if (try self.dependency(a, search, allowed, importer, &remaining)) |dep| try sources.append(a, dep.source);
                        }
                        continue;
                    }
                }
                const owned = try a.dupe(u8, key);
                try seen.put(a, owned, {});
                const dep = try self.dependency(a, search, allowed, owned, &remaining) orelse continue;
                try sources.append(a, dep.source);
                // solc can load a drive literal itself under a second name.
                if (encoded and importsDrive(dep.source.content)) alias_needed = true;
            }
            // An unscoped prefix rule for T.sol could redirect T.solExtra.sol.
            // Discover every import in the same context before adding aliases.
            if (alias_needed) settings = if (canParse(compiler.options))
                try self.resolveImportEdges(a, compiler, initial, absolute_graph, settings)
            else
                try self.aliasLiterals(a, compiler, sources.items, absolute_graph, settings);
            // A build record must replay without filesystem callbacks.
            // Supply the observed dependency graph and compile it again
            // before capturing the input. Never patch a finished record.
            if (compiler.options.capture_input and !result.hasCompilerErrors()) {
                if (result.raw.object.get("sources")) |graph| for (graph.object.keys()) |key| {
                    if (seen.contains(key)) continue;
                    const owned = try a.dupe(u8, key);
                    try seen.put(a, owned, {});
                    const dep = try self.dependency(a, search, allowed, owned, &remaining) orelse return error.MissingCompilerInput;
                    try sources.append(a, dep.source);
                };
            }
        }
        if (!alias_needed and before == sources.items.len) return .{ .output = result, .inputs = sources.items, .settings = settings };
        result.deinit();
        result = try compiler.compileSources(.solidity, sources.items, settings);
    }
}

/// Use the active project's resolver. Retry settings at most once if
/// the graph contains a missing alias. Only the final output is published.
pub fn compileResolved(self: Project, a: Allocator, compiler: anytype, units: []const Input.Source, absolute_graph: bool, requested: Input.Settings, sent: Input.Settings, kind: SourceKind) !Output {
    const graph = try self.compileGraph(a, compiler, units, absolute_graph, sent, kind);
    var result = graph.output;
    const retry = self.importedSettings(a, compiler.options, units, requested, graph.settings, result, kind) catch |err| {
        result.deinit();
        return err;
    };
    if (retry) |settings| {
        result.deinit();
        return compiler.compileSources(.solidity, graph.inputs, settings);
    }
    return result;
}

fn withSelection(value: Output, entry: ?String) !Output {
    var result = value;
    errdefer result.deinit();
    if (entry) |file| result.selected_source = try result.arena.allocator().dupe(u8, file);
    return result;
}

/// Every unit that a build needs, read from disk before solc runs. One solc
/// run then replaces the discovery, retry and replay runs. The request also
/// names its whole input, so both caches can keep the response.
const Closure = struct {
    project: Project,
    /// The given units, then the files they import in the order found.
    sources: std.ArrayList(Input.Source) = .empty,
    given: usize,
    units: std.StringHashMapUnmanaged(Imports.Unit) = .empty,
    graph: ImportGraph = .{},
    /// Canonical files of the imported units.
    files: std.StringHashMapUnmanaged(String) = .empty,

    // Null means that only solc can tell: the scanner declines a source, an
    // import has an absolute name, or its file is missing, ambiguous or
    // outside the permitted folders.
    fn init(project: Project, a: Allocator, options: Options, given: []const Input.Source, settings: Input.Settings, limit: usize) !?Closure {
        var self: Closure = .{ .project = project, .given = given.len };
        var remaining = limit;
        for (given) |src| {
            if (path.isAbsolute(src.path) or drivePath(src.path) or src.content.len > remaining) return null;
            remaining -= src.content.len;
            try self.graph.edges.put(a, src.path, .empty);
        }
        try self.sources.appendSlice(a, given);
        const requested = try requestedRemappings(a, settings);
        const rules = try a.alloc(String, requested.len);
        for (requested, rules) |raw, *rule| rule.* = if (settings.remapping_format == .solc) raw else try @import("Compatibility.zig").remapping(a, raw);
        const search = try std.mem.concat(a, String, &.{ &.{project.paths.root}, options.include_paths });
        const allowed = try std.mem.concat(a, String, &.{ search, options.allow_paths });
        var next: usize = 0;
        while (next < self.sources.items.len) : (next += 1) {
            const src = self.sources.items[next];
            const unit = try Imports.scan(a, src.content) orelse return null;
            try self.units.put(a, src.path, unit);
            var children: std.ArrayList(String) = .empty;
            for (unit.imports) |raw| {
                const name = try remapImport(a, src.path, try importSpelling(a, src.path, raw), rules);
                if (name.len == 0 or path.isAbsolute(name) or drivePath(name)) return null;
                const slot = try self.graph.edges.getOrPut(a, name);
                if (!slot.found_existing) {
                    slot.value_ptr.* = .empty;
                    const found = project.dependency(a, search, allowed, name, &remaining) catch |err| switch (@as(anyerror, err)) {
                        error.OutOfMemory, error.Canceled => return err,
                        else => return null,
                    };
                    const dep = found orelse return null;
                    try self.files.put(a, name, dep.physical);
                    try self.sources.append(a, dep.source);
                }
                try children.append(a, name);
            }
            self.graph.edges.getPtr(src.path).?.* = children;
        }
        return self;
    }

    // Null leaves a missing or ambiguous name to the general path, which
    // also excludes the declarations of files that do not parse.
    fn select(self: Closure, a: Allocator, name: String) !?Selection {
        var entry: ?Dependency = null;
        for (self.sources.items) |src| {
            if (!self.units.get(src.path).?.declares(name)) continue;
            const physical = try self.file(a, src.path);
            if (entry) |prior| {
                if (std.mem.eql(u8, prior.physical, physical)) continue;
                return null;
            }
            entry = .{ .source = src, .physical = physical };
        }
        const found = entry orelse return null;
        const names = try a.alloc(String, self.sources.items.len);
        for (self.sources.items, names) |src, *out| out.* = src.path;
        return .{
            .files = try self.graph.reachable(a, names[0..self.given], found.source.path),
            .dependency = if (self.files.contains(found.source.path)) found else null,
            .entry = found.source.path,
        };
    }

    fn file(self: Closure, a: Allocator, unit: String) !String {
        return self.files.get(unit) orelse Dir.cwd().realPathFileAlloc(self.project.io, try resolve(a, self.project.paths.root, unit), a);
    }

    // Null means that solc still misses a unit.
    fn compile(self: Closure, a: Allocator, compiler: anytype, options: Options, requested: Input.Settings, selection: Selection) !?Output {
        var sources = self.sources.items;
        if (selection.entry) |entry| {
            const names = try a.alloc(String, sources.len);
            for (sources, names) |src, *out| out.* = src.path;
            var needed: std.StringHashMapUnmanaged(void) = .empty;
            for (try self.graph.reachable(a, names, entry)) |name| try needed.put(a, name, {});
            var kept: std.ArrayList(Input.Source) = .empty;
            for (sources) |src| if (needed.contains(src.path)) try kept.append(a, src);
            sources = kept.items;
        }
        const settings = try self.project.settingsFor(a, requested, selection);
        const saved = compiler.options;
        defer compiler.options = saved;
        compiler.options.base_path = null;
        compiler.options.include_paths = &.{};
        compiler.options.allow_paths = &.{};
        var result = try compiler.compileSources(.solidity, sources, settings);
        for (result.diagnostics) |diagnostic| {
            if (diagnostic.missingImport() == null) continue;
            result.deinit();
            return null;
        }
        const retry = self.project.importedSettings(a, options, sources[0..selection.files.len], requested, settings, result, .files) catch |err| {
            result.deinit();
            return err;
        };
        if (retry) |corrected| {
            result.deinit();
            result = try compiler.compileSources(.solidity, sources, corrected);
        }
        return try withSelection(result, selection.entry);
    }
};

fn compileSelection(self: Project, compiler: anytype, overrides: Input.Settings, target: ?String) !Output {
    const a = compiler.allocator;
    var scratch: std.heap.ArenaAllocator = .init(a);
    defer scratch.deinit();
    var files = try self.sourceFiles(scratch.allocator(), compiler.io, .solidity);
    // A contract requested by name stays available, as in the inventory.
    if (target == null and self.skipped.len != 0) files = try self.withoutSkipped(scratch.allocator(), files);
    try self.checkVersion(a, compiler.io, compiler.options);
    // Empty project inventories are valid. No compiler ran, so there is
    // no input to publish. Explicit source requests still reject empty lists.
    if (files.len == 0) {
        if (target != null) return error.ContractNotFound;
        return Output.parse(a, "{\"sources\":{},\"contracts\":{},\"errors\":[]}");
    }
    // Use one logical source name for both "./B.sol" and "src/B.sol"
    // inside src/A.sol. Never change process cwd to resolve project files.
    const root = try Dir.openDirAbsolute(compiler.io, self.paths.root, .{});
    defer root.close(compiler.io);
    const requested = try self.buildSettings(scratch.allocator(), overrides);
    const names = try self.diskNames(scratch.allocator(), files, requested);
    const absolute_graph = path.isAbsolute(names[0]);
    const inspect = absolute_graph or path.sep != '/' or !canParse(compiler.options);
    const disk_sources: ?[]const Input.Source = if (inspect) try readUnits(scratch.allocator(), compiler, root, names) else null;
    const rules = if (absolute_graph) try self.absoluteRemappings(scratch.allocator(), requested) else try self.relativeRemappings(scratch.allocator(), requested);
    const defaults = if (disk_sources) |initial| try self.resolveDiskImports(scratch.allocator(), compiler, initial, absolute_graph, rules) else rules;
    if (!absolute_graph) {
        const initial = disk_sources orelse try readUnits(scratch.allocator(), compiler, root, names);
        const options = if (compiler.options.base_path == null) try self.resolverOptions(scratch.allocator(), compiler.options) else compiler.options;
        if (try Closure.init(self, scratch.allocator(), options, initial, defaults, @TypeOf(compiler.*).max_input_bytes)) |closure| {
            const selection = if (target) |name| try closure.select(scratch.allocator(), name) else Selection{ .files = names };
            if (selection) |found| if (try closure.compile(scratch.allocator(), compiler, options, defaults, found)) |output| return output;
        }
    }
    var selection = if (target) |name| try self.selectFiles(scratch.allocator(), compiler, root, names, name, defaults) else Selection{ .files = names };
    // Imported targets can have a bare unit name and no inventory of
    // their own, but their imports still use the parent graph's rules.
    selection.absolute_graph = absolute_graph;
    const settings = try self.settingsFor(scratch.allocator(), defaults, selection);
    if (selection.dependency) |dep| {
        const options = try self.resolverOptions(scratch.allocator(), compiler.options);
        var resolver = @TypeOf(compiler.*).init(a, compiler.io, options);
        defer resolver.deinit();
        const inventory = try readUnits(scratch.allocator(), compiler, root, selection.files);
        const closure = try std.mem.concat(scratch.allocator(), Input.Source, &.{ &.{dep.source}, inventory });
        return withSelection(try self.compileResolved(scratch.allocator(), &resolver, closure, absolute_graph, defaults, settings, .files), selection.entry);
    }
    const selected = selection.files;
    const units = if (disk_sources != null and target == null) disk_sources.? else try readUnits(scratch.allocator(), compiler, root, selected);
    if (compiler.options.base_path != null) return withSelection(try self.compileResolved(scratch.allocator(), compiler, units, absolute_graph, defaults, settings, .files), selection.entry);
    var result = try compiler.compileSources(.solidity, units, settings);
    // A project can import a library outside the enumerated source tree.
    // Let solc resolve that import under the explicit project root. A disk
    // callback can observe changing files, so its result is never memoized.
    for (result.diagnostics) |diagnostic| {
        if (diagnostic.missingImport() == null) continue;
        result.deinit();
        const options = try self.resolverOptions(scratch.allocator(), compiler.options);
        var resolver = @TypeOf(compiler.*).init(a, compiler.io, options);
        defer resolver.deinit();
        return withSelection(try self.compileResolved(scratch.allocator(), &resolver, units, absolute_graph, defaults, settings, .files), selection.entry);
    }
    return withSelection(result, selection.entry);
}

pub fn compileContract(self: Project, compiler: anytype, name: String, overrides: Input.Settings) !Output {
    var out = try self.compileSelection(compiler, overrides, name);
    errdefer out.deinit();
    if (out.hasCompilerErrors()) return out;
    // Discovery can exclude a file whose imports only the complete build
    // resolves, notably before solc gained a parsing mode. Then the build
    // itself identifies the contract.
    if (out.selected_source == null) for (out.contracts) |contract| {
        if (!std.mem.eql(u8, name, contract.name)) continue;
        if (out.selected_source != null) return error.AmbiguousContract;
        out.selected_source = contract.source_path;
    };
    const source = out.selected_source orelse return error.ContractNotFound;
    for (out.contracts, 0..) |contract, i| {
        if (!std.mem.eql(u8, source, contract.source_path) or !std.mem.eql(u8, name, contract.name)) continue;
        out.contracts = out.contracts[i..][0..1];
        return out;
    }
    // A source-only output selection can omit every contract artifact.
    // Declaration existence has already been established during discovery.
    out.contracts = &.{};
    return out;
}

fn encode(a: Allocator, value: anytype) ![]u8 {
    return std.json.Stringify.valueAlloc(a, value, .{ .emit_null_optional_fields = false });
}

// A compiler cache hit says nothing about the requested files. Compare
// the contents with bounded scratch space before replacing an artifact.
fn matches(io: Io, output_path: String, bytes: String) !bool {
    const file = Dir.cwd().openFile(io, output_path, .{}) catch |err| switch (err) {
        error.FileNotFound => return false,
        else => return err,
    };
    defer file.close(io);
    var buf: [8192]u8 = undefined;
    var remaining = bytes;
    while (file.readStreaming(io, &.{&buf})) |n| {
        if (n == 0) break;
        if (!std.mem.startsWith(u8, remaining, buf[0..n])) return false;
        remaining = remaining[n..];
    } else |err| switch (err) {
        error.EndOfStream => {},
        else => return err,
    }
    return remaining.len == 0;
}

fn publish(io: Io, output_path: String, bytes: String) !void {
    if (try matches(io, output_path, bytes)) return;
    var tmp = try Dir.cwd().createFileAtomic(io, output_path, .{ .make_path = true, .replace = true });
    defer tmp.deinit(io);
    try tmp.file.writeStreamingAll(io, bytes);
    try tmp.replace(io);
}

const Sha256 = std.crypto.hash.sha2.Sha256;

/// Write the exact standard JSON input and output from one compilation.
/// The caller must enable Options.capture_input and supply the selected version.
pub fn writeBuildInfo(project: Project, a: Allocator, io: Io, release: String, out: Output) !void {
    if (out.hasCompilerErrors()) return error.CompilationFailed;
    const version = try @import("Solc.zig").releaseVersion(release);
    const input = out.input orelse return error.MissingCompilerInput;
    const raw = try encode(a, out.raw);
    defer a.free(raw);
    var h = Sha256.init(.{});
    h.update(version);
    h.update(input);
    h.update(raw);
    const id = try std.fmt.allocPrint(a, "{x}", .{&h.finalResult()});
    defer a.free(id);
    const filename = try std.fmt.allocPrint(a, "tevm-{s}.json", .{id});
    defer a.free(filename);
    const output_path = try std.fs.path.join(a, &.{ project.paths.build_infos, filename });
    defer a.free(output_path);
    const bytes = try std.fmt.allocPrint(a, "{{\"id\":\"{s}\",\"solcVersion\":\"{s}\",\"input\":{s},\"output\":{s}}}", .{ id, version, input, raw });
    defer a.free(bytes);
    try publish(io, output_path, bytes);
}

/// Publish only the contracts in the selected result, one file at a time.
pub fn writeArtifacts(project: Project, a: Allocator, io: Io, out: Output) !void {
    if (out.hasCompilerErrors()) return error.CompilationFailed;
    for (out.contracts) |contract| {
        // Compiler output and source path strings never become path components.
        var h = Sha256.init(.{});
        h.update(contract.source_path);
        h.update(&.{0});
        h.update(contract.name);
        const filename = try std.fmt.allocPrint(a, "{x}.json", .{&h.finalResult()});
        defer a.free(filename);
        const output_path = try std.fs.path.join(a, &.{ project.paths.artifacts, "tevm-zig", filename });
        defer a.free(output_path);
        const data = try encode(a, .{ .sourcePath = contract.source_path, .contractName = contract.name, .contract = contract.raw });
        defer a.free(data);
        try publish(io, output_path, data);
    }
}

/// Relative name used for a single inline Solidity source in a synthetic workspace.
pub fn virtualSourcePath(a: Allocator, content: String) ![]u8 {
    return std.fmt.allocPrint(a, ".tevm/virtual-sources/virtual-{x:0>16}.sol", .{std.hash.XxHash3.hash(0, content)});
}

/// Restore source and artifact independently of memory or disk cache hits.
pub fn writeVirtualArtifacts(project: Project, a: Allocator, io: Io, content: String, out: Output) !void {
    if (project.layout != .synthetic) return error.InvalidProject;
    if (out.hasCompilerErrors()) return error.CompilationFailed;
    const relative = try virtualSourcePath(a, content);
    defer a.free(relative);
    const source = try path.join(a, &.{ project.paths.virtual_sources.?, path.basename(relative) });
    defer a.free(source);
    const name = try std.fmt.allocPrint(a, "{s}.json", .{path.basename(relative)});
    defer a.free(name);
    const output_path = try path.join(a, &.{ project.paths.artifacts, "tevm-zig", name });
    defer a.free(output_path);
    const data = try encode(a, out.raw);
    defer a.free(data);
    try publish(io, source, content);
    try publish(io, output_path, data);

    // Never overwrite an existing Foundry cache file.
    const dir = Dir.cwd();
    if (dir.access(io, project.paths.cache, .{})) |_| return else |err| if (err != error.FileNotFound) return err;
    var tmp = try dir.createFileAtomic(io, project.paths.cache, .{ .make_path = true, .replace = false });
    defer tmp.deinit(io);
    try tmp.file.writeStreamingAll(io, "{\"format\":\"tevm-zig-1\",\"artifacts\":\".tevm/out/tevm-zig\"}");
    tmp.link(io) catch |err| if (err != error.PathAlreadyExists) return err;
}

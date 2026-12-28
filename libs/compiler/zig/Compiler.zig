const std = @import("std");
const Input = @import("Input.zig");
const Output = @import("Output.zig");
const DiskCache = @import("DiskCache.zig");
const Process = @import("Process.zig");
const Allocator = std.mem.Allocator;
const String = []const u8;
const Io = std.Io;

pub const Options = Process.Options;

fn relativeImport(name: String) bool {
    if (name.len == 0 or std.fs.path.isAbsolute(name) or std.mem.findScalar(u8, name, 0) != null) return false;
    var parts = std.mem.tokenizeAny(u8, name, "/\\");
    while (parts.next()) |part| if (std.mem.eql(u8, part, "..")) return false;
    return true;
}

pub const Config = struct {
    /// Backend.run has the signature of Process.run. Custom backends must
    /// return an allocator-owned standard JSON response.
    backend: type = Process,
    max_input_bytes: usize = 64 * 1024 * 1024,
    max_output_bytes: usize = 128 * 1024 * 1024,
    /// One-entry exact-match cache, bounded across request and response.
    /// Set to zero to compile out caching.
    cache_bytes: usize = 16 * 1024 * 1024,
};

const Cache = struct {
    request: []u8,
    response: []u8,
    persisted: bool,

    fn deinit(self: Cache, allocator: Allocator) void {
        allocator.free(self.request);
        allocator.free(self.response);
    }
};

/// A single-owner compilation context. Options and executable identity must
/// remain stable until clearCache or deinit. Results may outlive the compiler and each other.
pub fn Compiler(comptime config: Config) type {
    return struct {
        const Self = @This();
        pub const max_input_bytes = config.max_input_bytes;
        allocator: Allocator,
        io: Io,
        options: Options,
        binary_digest: ?DiskCache.Digest = null,
        generation: if (config.cache_bytes != 0) u32 else void = if (config.cache_bytes != 0) 0 else {},
        cache: if (config.cache_bytes != 0) ?Cache else void = if (config.cache_bytes != 0) null else {},

        pub fn init(allocator: Allocator, io: Io, options: Options) Self {
            return .{ .allocator = allocator, .io = io, .options = options };
        }

        pub fn clearCache(self: *Self) void {
            self.binary_digest = null;
            self.evict();
        }

        fn evict(self: *Self) void {
            if (config.cache_bytes == 0) return;
            if (self.cache) |cache| cache.deinit(self.allocator);
            self.cache = null;
        }

        pub fn deinit(self: *Self) void {
            self.clearCache();
            self.* = undefined;
        }

        fn decode(self: *Self, request: String, bytes: String) !Output {
            var out = try Output.parse(self.allocator, bytes);
            errdefer out.deinit();
            if (self.options.capture_input) out.input = try out.arena.allocator().dupe(u8, request);
            return out;
        }

        pub fn compileSource(self: *Self, language: Input.Language, content: String, settings: Input.Settings) !Output {
            return self.compileSources(language, &.{.{ .path = language.virtualName(), .content = content }}, settings);
        }

        pub fn compileFiles(self: *Self, dir: Io.Dir, paths: []const String, settings: Input.Settings) !Output {
            if (paths.len == 0) return error.EmptySources;
            const language = try Input.Language.fromPath(paths[0]);
            var scratch: std.heap.ArenaAllocator = .init(self.allocator);
            defer scratch.deinit();
            const sources = try self.readFiles(scratch.allocator(), dir, paths, language);
            return self.compileSources(language, sources, settings);
        }

        /// Load an input snapshot for one or more compilation passes. All
        /// source buffers belong to the caller's arena. Paths are borrowed.
        pub fn readFiles(self: *Self, a: Allocator, dir: Io.Dir, paths: []const String, language: Input.Language) ![]const Input.Source {
            const sources = try a.alloc(Input.Source, paths.len);
            var remaining: usize = config.max_input_bytes;
            for (paths, sources) |path, *source| {
                if (try Input.Language.fromPath(path) != language) return error.MixedLanguages;
                const contents = try dir.readFileAlloc(self.io, path, a, .limited(remaining));
                remaining -= contents.len;
                source.* = .{ .path = path, .content = contents };
            }
            return sources;
        }

        pub fn compileSources(self: *Self, language: Input.Language, sources: []const Input.Source, settings: Input.Settings) !Output {
            return (try self.compileWithMemo(language, sources, settings, null)).?;
        }

        /// Retain a previously returned snapshot in the caller's representation.
        /// Pass only a token produced by this exact instance. A null result
        /// means that both the full request and response generation match.
        /// Saturation disables token reuse instead of wrapping to an old ID.
        pub fn compileWithMemo(self: *Self, language: Input.Language, sources: []const Input.Source, settings: Input.Settings, token: ?u32) !?Output {
            if (config.backend == Process and language == .solidity and self.options.base_path != null and
                self.options.include_paths.len != 0 and !self.options.supportsIncludePaths())
            {
                return try self.compileLegacyImports(sources, settings);
            }
            return self.compileOnce(language, sources, settings, token);
        }

        // Before --include-path, solc can still report the logical source
        // names after applying remappings. Supply only the missing dependency
        // closure, in batches, keeping disk input out of both caches.
        fn compileLegacyImports(self: *Self, initial: []const Input.Source, settings: Input.Settings) !Output {
            var scratch = std.heap.ArenaAllocator.init(self.allocator);
            defer scratch.deinit();
            const a = scratch.allocator();
            var sources: std.ArrayList(Input.Source) = .empty;
            try sources.appendSlice(a, initial);
            var seen: std.StringHashMapUnmanaged(void) = .empty;
            var remaining: usize = config.max_input_bytes;
            for (initial) |source| {
                try seen.put(a, source.path, {});
                remaining -|= source.content.len;
            }
            while (true) {
                var result = (try self.compileOnce(.solidity, sources.items, settings, null)).?;
                errdefer result.deinit();
                const old_count = sources.items.len;
                for (result.diagnostics) |diagnostic| {
                    const name = diagnostic.missingImport() orelse continue;
                    if (seen.contains(name) or !relativeImport(name)) continue;
                    const owned = try a.dupe(u8, name);
                    try seen.put(a, owned, {});
                    var content: ?String = null;
                    for (self.options.include_paths) |root| {
                        const file = try std.fs.path.join(a, &.{ root, owned });
                        const bytes = std.Io.Dir.cwd().readFileAlloc(self.io, file, a, .limited(remaining)) catch |err| switch (err) {
                            error.FileNotFound, error.NotDir => continue,
                            else => return err,
                        };
                        if (content != null) return error.AmbiguousImport;
                        content = bytes;
                    }
                    if (content) |bytes| {
                        try sources.append(a, .{ .path = owned, .content = bytes });
                        remaining -= bytes.len;
                    }
                }
                if (sources.items.len == old_count) return result;
                result.deinit();
            }
        }

        // The persistent cache is optional. Preserve allocation and cancellation
        // errors, but do not discard a compilation when storage is unavailable.
        fn persist(entry: DiskCache, io: Io, response: String) !bool {
            entry.save(io, response) catch |err| switch (@as(anyerror, err)) {
                error.OutOfMemory, error.Canceled => return err,
                else => return false,
            };
            return true;
        }

        fn compileOnce(self: *Self, language: Input.Language, sources: []const Input.Source, settings: Input.Settings, token: ?u32) !?Output {
            var size = if (settings.json) |json| json.len else @as(usize, 0);
            if (settings.evm_version) |version| size +|= version.len;
            for (settings.remappings orelse &.{}) |path| size +|= path.len;
            for (sources) |source| size +|= source.path.len +| source.content.len;
            if (size > config.max_input_bytes) return error.InputTooLarge;
            const a = self.allocator;
            const request = try @import("Compatibility.zig").encode(a, language, sources, settings, self.options.solc_version);
            var retained = false;
            defer if (!retained) a.free(request);
            if (request.len > config.max_input_bytes) return error.InputTooLarge;
            // Standard JSON includes the language, every source name/content
            // and the complete settings object. Never cache ambient imports.
            const eligible = config.cache_bytes != 0 and language != .vyper and self.options.base_path == null;
            if (config.cache_bytes != 0 and eligible) {
                if (self.cache) |cache| {
                    if (std.mem.eql(u8, cache.request, request)) {
                        // A noArtifacts call may populate memory without writing the
                        // disk cache. Publish on the first subsequent writable hit.
                        if (config.backend == Process and !cache.persisted) {
                            if (self.options.cache_dir) |dir| {
                                if (self.binary_digest == null) self.binary_digest = try DiskCache.executableDigest(self.io, self.options.solc);
                                const entry = try DiskCache.init(a, dir, self.binary_digest.?, request);
                                defer entry.deinit(a);
                                self.cache.?.persisted = try persist(entry, self.io, cache.response);
                            }
                        }
                        const id = if (self.generation < std.math.maxInt(u32)) self.generation else null;
                        if (id != null and token == id) return null;
                        var out = try self.decode(request, cache.response);
                        out.memo_token = id;
                        out.cache_hit = true;
                        return out;
                    }
                }
            }
            var disk: ?DiskCache = null;
            defer if (disk) |entry| entry.deinit(a);
            const remaining = config.cache_bytes -| request.len;
            if (eligible and config.backend == Process and remaining != 0) {
                if (self.options.cache_dir) |dir| {
                    if (self.binary_digest == null) self.binary_digest = try DiskCache.executableDigest(self.io, self.options.solc);
                    disk = try DiskCache.init(a, dir, self.binary_digest.?, request);
                }
            }
            const saved = if (disk) |entry| entry.load(a, self.io, @min(remaining, config.max_output_bytes)) catch |err| switch (@as(anyerror, err)) {
                error.OutOfMemory, error.Canceled => return err,
                else => null,
            } else null;
            const response = saved orelse try config.backend.run(a, self.io, self.options, language, request, config.max_output_bytes);
            defer if (!retained) a.free(response);
            if (response.len > config.max_output_bytes) return error.StreamTooLong;
            var out = try self.decode(request, response);
            errdefer out.deinit();
            if (config.cache_bytes != 0 and eligible and !out.hasCompilerErrors() and
                request.len <= config.cache_bytes and response.len <= config.cache_bytes - request.len)
            {
                out.cache_hit = saved != null;
                const persisted = if (disk) |entry| out.cache_hit or try persist(entry, self.io, response) else false;
                self.evict();
                self.cache = .{ .request = request, .response = response, .persisted = persisted };
                self.generation +|= 1;
                if (self.generation < std.math.maxInt(u32)) out.memo_token = self.generation;
                retained = true;
            }
            return out;
        }
    };
}

const TestBackend = struct {
    pub fn run(a: Allocator, _: Io, _: Options, _: Input.Language, request: String, _: usize) ![]u8 {
        if (std.mem.find(u8, request, "bad-response") != null) return a.dupe(u8, "{}");
        return a.dupe(u8,
            \\{"sources":{"A.sol":{"id":0}},"contracts":{"A.sol":{"A":{"evm":{"bytecode":{"object":"6000"}}}}}}
        );
    }
};

fn cacheSequence(allocator: Allocator) !void {
    const t = std.testing;
    var c = Compiler(.{ .backend = TestBackend }).init(allocator, t.io, .{});
    defer c.deinit();
    var first = try c.compileSource(.solidity, "a", .{});
    defer first.deinit();
    try t.expect(!first.cache_hit);
    var second = try c.compileSource(.solidity, "a", .{});
    defer second.deinit();
    try t.expect(second.cache_hit);
    var last = try c.compileSource(.solidity, "b", .{});
    defer last.deinit();
    try t.expect(!last.cache_hit);
    c.clearCache();
    try t.expectEqualStrings("A.sol", second.contracts[0].source_path);
    try t.expectEqualSlices(u8, &.{ 0x60, 0 }, first.contracts[0].creation_bytecode.?.bytes);
}

test "every allocation failure on miss, hit, replacement or eviction is leak free" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, cacheSequence, .{});
}

test "cache model agrees with 2048 generated calls including bypass, failure and clear" {
    const t = std.testing;
    var c = Compiler(.{ .backend = TestBackend }).init(t.allocator, t.io, .{});
    defer c.deinit();
    var prng = std.Random.DefaultPrng.init(0x1D5);
    var previous: ?u8 = null;
    for (0..2048) |_| {
        const op = prng.random().uintLessThan(u8, 12);
        switch (op) {
            0 => {
                previous = null;
                c.clearCache();
            },
            1 => try t.expectError(error.InvalidOutput, c.compileSource(.solidity, "bad-response", .{})),
            2 => {
                var out = try c.compileSource(.vyper, "a", .{});
                defer out.deinit();
                try t.expect(!out.cache_hit);
            },
            else => {
                const key = op % 4;
                var out = try c.compileSource(.solidity, if (key & 1 == 0) "a" else "b", .{ .via_ir = key >= 2 });
                defer out.deinit();
                try t.expectEqual(previous == key, out.cache_hit);
                previous = key;
            },
        }
    }
}

test "budget and filesystem import bypass" {
    const t = std.testing;
    var small = Compiler(.{ .backend = TestBackend, .cache_bytes = 10, .max_input_bytes = 512 }).init(t.allocator, t.io, .{});
    defer small.deinit();
    try t.expectError(error.InputTooLarge, small.compileSource(.solidity, &@as([513]u8, @splat(120)), .{}));
    var fs = Compiler(.{ .backend = TestBackend }).init(t.allocator, t.io, .{ .base_path = "." });
    defer fs.deinit();
    for (0..2) |_| {
        var too_big = try small.compileSource(.solidity, "a", .{});
        defer too_big.deinit();
        try t.expect(!too_big.cache_hit);
        var ambient = try fs.compileSource(.solidity, "a", .{});
        defer ambient.deinit();
        try t.expect(!ambient.cache_hit);
    }
}

test "caller memo requires the exact request, a live generation and a stable backend" {
    const t = std.testing;
    var c = Compiler(.{ .backend = TestBackend }).init(t.allocator, t.io, .{});
    defer c.deinit();
    const sources = [_]Input.Source{.{ .path = "A.sol", .content = "a" }};
    var first = try c.compileSources(.solidity, &sources, .{});
    defer first.deinit();
    const token = first.memo_token.?;
    try t.expect(try c.compileWithMemo(.solidity, &sources, .{}, token) == null);
    var changed = (try c.compileWithMemo(.solidity, &sources, .{ .via_ir = true }, token)).?;
    defer changed.deinit();
    try t.expect(changed.memo_token != token);
    var again = (try c.compileWithMemo(.solidity, &sources, .{}, token)).?;
    defer again.deinit();
    try t.expect(again.memo_token != token);
    var stale = (try c.compileWithMemo(.solidity, &sources, .{}, token)).?;
    defer stale.deinit();
    try t.expect(stale.cache_hit);
    try t.expectEqual(again.memo_token, stale.memo_token);
    c.clearCache();
    c.generation = std.math.maxInt(u32) - 1;
    for (0..2) |_| {
        var saturated = (try c.compileWithMemo(.solidity, &sources, .{}, token)).?;
        defer saturated.deinit();
        try t.expect(saturated.memo_token == null);
    }
    var bypass = (try c.compileWithMemo(.vyper, &sources, .{}, token)).?;
    defer bypass.deinit();
    try t.expect(bypass.memo_token == null);
}

test "fuzz memo after clear, stale caller handles, malformed results and overflow" {
    try std.testing.fuzz({}, struct {
        fn run(_: void, smith: *std.testing.Smith) !void {
            const t = std.testing;
            var bytes: [24]u8 = undefined;
            const len = smith.sliceWithHash(&bytes, 0x1d53);
            var arena: std.heap.ArenaAllocator = .init(t.allocator);
            defer arena.deinit();
            var c = Compiler(.{ .backend = TestBackend }).init(arena.allocator(), t.io, .{});
            defer c.deinit();
            var entry: ?u8 = null;
            var held: ?u32 = null;
            var held_key: ?u8 = null;
            var current = false;
            for (bytes[0..len]) |op| {
                switch (op & 15) {
                    0 => {
                        c.clearCache();
                        entry = null;
                        current = false;
                    },
                    1 => try t.expectError(error.InvalidOutput, c.compileSource(.solidity, "bad-response", .{})),
                    2 => {
                        c.clearCache();
                        c.generation = std.math.maxInt(u32) - 1;
                        entry = null;
                        current = false;
                    },
                    else => {
                        const key = op & 7;
                        const lang: Input.Language = if (op & 16 != 0) .vyper else .solidity;
                        const source: Input.Source = .{
                            .path = if (key & 1 != 0) "A.sol" else "B.sol",
                            .content = if (key & 2 != 0) "b" else "a",
                        };
                        const settings: Input.Settings = .{ .evm_version = if (key & 4 != 0) "london" else null };
                        const same = lang == .solidity and entry == key;
                        const result = try c.compileWithMemo(lang, &.{source}, settings, held);
                        try t.expectEqual(same and current and held != null, result == null);
                        if (result) |value| {
                            var out = value;
                            defer out.deinit();
                            try t.expectEqual(same, out.cache_hit);
                            if (!same and lang == .solidity) {
                                entry = key;
                                current = false;
                            }
                            if (op & 32 == 0 and out.memo_token != null) {
                                held_key = key;
                                held = out.memo_token;
                                current = true;
                            }
                        } else try t.expectEqual(held_key.?, key);
                    },
                }
            }
        }
    }.run, .{ .corpus = &.{ "\x03\x03\x02\x03", "\x08\x09\x08\x00\x08", "\x04\x24\x14\x04" } });
}

test "public cache invalidation also forgets the selected executable" {
    var c = Compiler(.{}).init(std.testing.allocator, std.testing.io, .{});
    defer c.deinit();
    c.binary_digest = @splat(0x12);
    c.evict();
    try std.testing.expect(c.binary_digest != null);
    c.clearCache();
    try std.testing.expect(c.binary_digest == null);
}

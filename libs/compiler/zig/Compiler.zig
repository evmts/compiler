const std = @import("std");
const Input = @import("Input.zig");
const Output = @import("Output.zig");
const Process = @import("Process.zig");
const Allocator = std.mem.Allocator;
const String = []const u8;
const Io = std.Io;

pub const Options = Process.Options;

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

    fn deinit(self: Cache, allocator: Allocator) void {
        allocator.free(self.request);
        allocator.free(self.response);
    }
};

/// A single-owner compilation context. Options and executable identity must
/// remain stable until deinit. Results may outlive the compiler and each other.
pub fn Compiler(comptime config: Config) type {
    return struct {
        const Self = @This();
        allocator: Allocator,
        io: Io,
        options: Options,
        cache: if (config.cache_bytes != 0) ?Cache else void = if (config.cache_bytes != 0) null else {},

        pub fn init(allocator: Allocator, io: Io, options: Options) Self {
            return .{ .allocator = allocator, .io = io, .options = options };
        }

        pub fn clearCache(self: *Self) void {
            if (config.cache_bytes == 0) return;
            if (self.cache) |cache| cache.deinit(self.allocator);
            self.cache = null;
        }

        pub fn deinit(self: *Self) void {
            self.clearCache();
            self.* = undefined;
        }

        pub fn compileSource(self: *Self, language: Input.Language, content: String, settings: Input.Settings) !Output {
            return self.compileSources(language, &.{.{ .path = language.virtualName(), .content = content }}, settings);
        }

        pub fn compileFiles(self: *Self, dir: Io.Dir, paths: []const String, settings: Input.Settings) !Output {
            if (paths.len == 0) return error.EmptySources;
            const language = try Input.Language.fromPath(paths[0]);
            var scratch: std.heap.ArenaAllocator = .init(self.allocator);
            defer scratch.deinit();
            const a = scratch.allocator();
            const sources = try a.alloc(Input.Source, paths.len);
            var remaining: usize = config.max_input_bytes;
            for (paths, sources) |path, *source| {
                if (try Input.Language.fromPath(path) != language) return error.MixedLanguages;
                const contents = try dir.readFileAlloc(self.io, path, a, .limited(remaining));
                remaining -= contents.len;
                source.* = .{ .path = path, .content = contents };
            }
            return self.compileSources(language, sources, settings);
        }

        pub fn compileSources(self: *Self, language: Input.Language, sources: []const Input.Source, settings: Input.Settings) !Output {
            var size = if (settings.json) |json| json.len else @as(usize, 0);
            if (settings.evm_version) |version| size +|= version.len;
            for (settings.remappings) |path| size +|= path.len;
            for (sources) |source| size +|= source.path.len +| source.content.len;
            if (size > config.max_input_bytes) return error.InputTooLarge;
            const a = self.allocator;
            const request = try Input.encode(a, language, sources, settings);
            var retained = false;
            defer if (!retained) a.free(request);
            if (request.len > config.max_input_bytes) return error.InputTooLarge;
            // Standard JSON includes the language, every source name/content
            // and the complete settings object. Never cache ambient imports.
            const eligible = config.cache_bytes != 0 and language != .vyper and self.options.base_path == null;
            if (config.cache_bytes != 0 and eligible) {
                if (self.cache) |cache| {
                    if (std.mem.eql(u8, cache.request, request)) {
                        var out = try Output.parse(a, cache.response);
                        out.cache_hit = true;
                        return out;
                    }
                }
            }
            const response = try config.backend.run(a, self.io, self.options, language, request, config.max_output_bytes);
            defer if (!retained) a.free(response);
            if (response.len > config.max_output_bytes) return error.StreamTooLong;
            const out = try Output.parse(a, response);
            if (config.cache_bytes != 0 and eligible and !out.hasCompilerErrors() and
                request.len <= config.cache_bytes and response.len <= config.cache_bytes - request.len)
            {
                self.clearCache();
                self.cache = .{ .request = request, .response = response };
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

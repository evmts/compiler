//! Optional local cache for a trusted project. Entries contain one response
//! and a checksum covering both the key and the response. This detects
//! accidental damage and misplaced files. It does not authenticate a writer.
const std = @import("std");
const Sha256 = std.crypto.hash.sha2.Sha256;
const String = []const u8;
const Allocator = std.mem.Allocator;
const Io = std.Io;
const DiskCache = @This();
pub const Digest = [32]u8;

path: []u8,
key: Digest,

pub fn executableDigest(io: Io, solc: String) !Digest {
    if (!std.fs.path.isAbsolute(solc) or std.mem.findScalar(u8, solc, 0) != null) return error.InvalidCompilerPath;
    const file = try Io.Dir.openFileAbsolute(io, solc, .{});
    defer file.close(io);
    var h = Sha256.init(.{});
    var buf: [32768]u8 = undefined;
    while (file.readStreaming(io, &.{&buf})) |n| {
        if (n == 0) break;
        h.update(buf[0..n]);
    } else |err| switch (err) {
        error.EndOfStream => {},
        else => return err,
    }
    return h.finalResult();
}

pub fn init(a: Allocator, dir: String, binary: Digest, request: String) !DiskCache {
    if (dir.len == 0 or std.mem.findScalar(u8, dir, 0) != null) return error.InvalidPath;
    var hash = Sha256.init(.{});
    hash.update("tevm-solc-standard-json-v1");
    hash.update(&binary);
    hash.update(request);
    const key = hash.finalResult();
    const name = try std.fmt.allocPrint(a, "{x}.bin", .{&key});
    defer a.free(name);
    return .{ .path = try std.fs.path.join(a, &.{ dir, name }), .key = key };
}

pub fn deinit(self: DiskCache, a: Allocator) void {
    a.free(self.path);
}

fn checksum(self: DiskCache, bytes: String) Digest {
    var h = Sha256.init(.{});
    h.update(&self.key);
    h.update(bytes);
    return h.finalResult();
}

pub fn load(self: DiskCache, a: Allocator, io: Io, limit: usize) !?[]u8 {
    const data = Io.Dir.cwd().readFileAlloc(io, self.path, a, .limited(limit +| 33)) catch |err| switch (err) {
        error.FileNotFound, error.StreamTooLong => return null,
        else => return err,
    };
    defer a.free(data);
    if (data.len <= 32 or data.len - 32 > limit or !std.mem.eql(u8, data[0..32], &self.checksum(data[32..]))) return null;
    return try a.dupe(u8, data[32..]);
}

pub fn save(self: DiskCache, io: Io, response: String) !void {
    var tmp = try Io.Dir.cwd().createFileAtomic(io, self.path, .{ .make_path = true, .replace = true });
    defer tmp.deinit(io);
    try tmp.file.writeStreamingAll(io, &self.checksum(response));
    try tmp.file.writeStreamingAll(io, response);
    try tmp.replace(io);
}

test "persistent entries bind the full request, compiler binary and response bytes" {
    const t = std.testing;
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    var path: [Io.Dir.max_path_bytes]u8 = undefined;
    const dir = path[0..try tmp.dir.realPath(t.io, &path)];
    const a = t.allocator;
    const digest: Digest = @splat(1);
    const first = try init(a, dir, digest, "request");
    defer first.deinit(a);
    try t.expect(try first.load(a, t.io, 1024) == null);
    try first.save(t.io, "response");
    const data = (try first.load(a, t.io, 8)).?;
    defer a.free(data);
    try t.expectEqualStrings("response", data);
    try t.expect(try first.load(a, t.io, 7) == null);
    const second = try init(a, dir, digest, "changed request");
    defer second.deinit(a);
    const third = try init(a, dir, @splat(2), "request");
    defer third.deinit(a);
    try t.expect(!std.mem.eql(u8, first.path, second.path));
    try t.expect(!std.mem.eql(u8, first.path, third.path));
    try Io.Dir.cwd().writeFile(t.io, .{ .sub_path = second.path, .data = &first.checksum("response") ++ "response" });
    try t.expect(try second.load(a, t.io, 1024) == null);
    try Io.Dir.cwd().writeFile(t.io, .{ .sub_path = first.path, .data = "truncated" });
    try t.expect(try first.load(a, t.io, 1024) == null);
}

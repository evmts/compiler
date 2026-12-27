//! Explicit SVM-compatible release lookup and installation. No invocation of
//! a shell, package manager or downloaded binary during installation.
const std = @import("std");
const builtin = @import("builtin");
const String = []const u8;
const Io = std.Io;
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;
const max_binary_bytes = 64 * 1024 * 1024;

pub fn releaseVersion(input: String) !String {
    const value = std.mem.trim(u8, input, " \r\n\t");
    const version = if (std.mem.startsWith(u8, value, "v")) value[1..] else value;
    const parsed = std.SemanticVersion.parse(version) catch return error.InvalidCompilerVersion;
    if (parsed.pre != null or parsed.build != null) return error.InvalidCompilerVersion;
    return version;
}

pub fn executable(a: Allocator, svm: String, version: String) ![]u8 {
    const release = try releaseVersion(version);
    const suffix = if (builtin.os.tag == .windows) ".exe" else "";
    const file = try std.fmt.allocPrint(a, "solc-{s}{s}", .{ release, suffix });
    defer a.free(file);
    return std.fs.path.join(a, &.{ svm, release, file });
}

pub fn isInstalled(a: Allocator, io: Io, svm: String, version: String) !bool {
    const file = try executable(a, svm, version);
    defer a.free(file);
    const dir = Io.Dir.cwd();
    const stat = dir.statFile(io, file, .{}) catch |err| switch (err) {
        error.FileNotFound => return false,
        else => return err,
    };
    if (stat.kind != .file or stat.size == 0) return false;
    dir.access(io, file, .{ .execute = true }) catch |err| switch (err) {
        error.FileNotFound, error.AccessDenied, error.PermissionDenied => return false,
        else => return err,
    };
    return true;
}

fn platform() !String {
    return switch (builtin.os.tag) {
        .macos => switch (builtin.cpu.arch) {
            .x86_64, .aarch64 => "macosx-amd64",
            else => error.UnsupportedPlatform,
        },
        .linux => switch (builtin.cpu.arch) {
            .x86_64 => "linux-amd64",
            .aarch64 => "linux-aarch64",
            else => error.UnsupportedPlatform,
        },
        .windows => if (builtin.cpu.arch == .x86_64) "windows-amd64" else error.UnsupportedPlatform,
        else => error.UnsupportedPlatform,
    };
}

const Release = struct {
    filename: String,
    sha256: [32]u8,

    fn resolve(a: Allocator, manifest: String, version: String) !Release {
        const Build = struct { path: String, version: String, sha256: String };
        const List = struct { builds: []Build, releases: std.json.ArrayHashMap(String) };
        const list = try std.json.parseFromSliceLeaky(List, a, manifest, .{ .ignore_unknown_fields = true });
        const target = list.releases.map.get(version) orelse return error.UnknownCompilerVersion;
        if (!std.mem.startsWith(u8, target, "solc-")) return error.InvalidManifest;
        for (target) |ch| {
            if (!std.ascii.isAlphanumeric(ch) and std.mem.findScalar(u8, ".+-_", ch) == null) return error.InvalidManifest;
        }
        for (list.builds) |build| {
            if (!std.mem.eql(u8, build.path, target)) continue;
            if (!std.mem.eql(u8, build.version, version)) return error.InvalidManifest;
            if (build.sha256.len != 66 or !std.mem.startsWith(u8, build.sha256, "0x")) return error.InvalidManifest;
            var digest: [32]u8 = undefined;
            _ = std.fmt.hexToBytes(&digest, build.sha256[2..]) catch return error.InvalidManifest;
            return .{ .filename = target, .sha256 = digest };
        }
        return error.InvalidManifest;
    }
};

fn download(a: Allocator, client: *std.http.Client, name: String, limit: usize) !String {
    const url = try std.fmt.allocPrint(a, "https://binaries.soliditylang.org/{s}/{s}", .{ try platform(), name });
    const buf = try a.alloc(u8, limit);
    var writer: Io.Writer = .fixed(buf);
    const response = try client.fetch(.{
        .location = .{ .url = url },
        .response_writer = &writer,
        .redirect_behavior = .unhandled,
    });
    if (response.status != .ok) return error.ReleaseDownloadFailed;
    return writer.buffered();
}

fn publish(io: Io, file: String, bytes: String, expected: [32]u8) !void {
    var actual: [32]u8 = undefined;
    Sha256.hash(bytes, &actual, .{});
    if (bytes.len == 0 or !std.mem.eql(u8, &actual, &expected)) return error.CompilerDigestMismatch;
    var tmp = try Io.Dir.cwd().createFileAtomic(io, file, .{ .permissions = .executable_file, .make_path = true });
    defer tmp.deinit(io);
    try tmp.file.writeStreamingAll(io, bytes);
    // Another concurrent installer may have won. Never overwrite that file.
    tmp.link(io) catch |err| switch (err) {
        error.PathAlreadyExists => {
            const existing = try Io.Dir.cwd().readFileAlloc(io, file, std.heap.page_allocator, .limited(max_binary_bytes));
            defer std.heap.page_allocator.free(existing);
            if (!std.mem.eql(u8, bytes, existing)) return error.ExistingCompilerMismatch;
        },
        else => return err,
    };
}

/// Network access occurs only on an explicit install call for an absent
/// release. Use a trusted per-user SVM directory. Existing executable files
/// are trusted in the same way as explicit compiler paths.
pub fn install(a: Allocator, io: Io, svm: String, version: String) !void {
    const requested = try releaseVersion(version);
    if (try isInstalled(a, io, svm, requested)) return;
    var arena: std.heap.ArenaAllocator = .init(a);
    defer arena.deinit();
    const scratch = arena.allocator();
    var client: std.http.Client = .{ .allocator = a, .io = io };
    defer client.deinit();
    const manifest = try download(scratch, &client, "list.json", 4 * 1024 * 1024);
    const release = try Release.resolve(scratch, manifest, requested);
    const bytes = try download(scratch, &client, release.filename, max_binary_bytes);
    try publish(io, try executable(scratch, svm, requested), bytes, release.sha256);
    if (!try isInstalled(a, io, svm, requested)) return error.InstalledCompilerNotExecutable;
}

test "only stable versions become path components" {
    const t = std.testing;
    try t.expectEqualStrings("0.8.30", try releaseVersion(" v0.8.30 "));
    for ([_]String{ "../0.8.30", "0.8", "0.8.30+foo", "v0.8.30-dev", "0.08.30", "0.8.30\x00" }) |version| {
        try t.expectError(error.InvalidCompilerVersion, releaseVersion(version));
    }
}

test "release checksum, exclusive publication and cached install" {
    const t = std.testing;
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var path: [Io.Dir.max_path_bytes]u8 = undefined;
    const root = path[0..try tmp.dir.realPath(t.io, &path)];
    const manifest =
        \\{"builds":[{"path":"solc-example","version":"0.8.30","sha256":"0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"}],"releases":{"0.8.30":"solc-example"}}
    ;
    try t.expectError(error.UnknownCompilerVersion, Release.resolve(a, manifest, "0.8.29"));
    const release = try Release.resolve(a, manifest, "0.8.30");
    const file = try executable(a, root, "0.8.30");
    try t.expectError(error.CompilerDigestMismatch, publish(t.io, file, "bad", release.sha256));
    try t.expect(!try isInstalled(a, t.io, root, "0.8.30"));
    try publish(t.io, file, "abc", release.sha256);
    try publish(t.io, file, "abc", release.sha256);
    try t.expect(try isInstalled(a, t.io, root, "0.8.30"));
    try install(t.allocator, t.io, root, "0.8.30");
}

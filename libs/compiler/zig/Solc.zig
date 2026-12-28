//! Explicit SVM-compatible release lookup and installation. No invocation of
//! a shell, package manager or downloaded binary during installation.
const std = @import("std");
const builtin = @import("builtin");
const String = []const u8;
const Io = std.Io;
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;
// Universal macOS releases can exceed 75 MiB (solc 0.8.24).
const max_binary_bytes = 128 * 1024 * 1024;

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

/// Resolve an existing SVM compiler. Upstream svm-rs uses a suffixless
/// path even on Windows. Keep the .exe path for fresh installs and
/// support both layouts without copying or modifying existing binaries.
pub fn resolveExecutable(a: Allocator, io: Io, svm: String, version: String) ![]u8 {
    return resolveFor(a, io, svm, version, builtin.os.tag == .windows);
}

fn resolveFor(a: Allocator, io: Io, svm: String, version: String, windows: bool) ![]u8 {
    if (!windows) return executable(a, svm, version);
    const release = try releaseVersion(version);
    const file = try std.fmt.allocPrint(a, "solc-{s}", .{release});
    defer a.free(file);
    const base = try std.fs.path.join(a, &.{ svm, release, file });
    errdefer a.free(base);
    const candidate = try std.mem.concat(a, u8, &.{ base, ".exe" });
    errdefer a.free(candidate);
    if (!try available(io, candidate, true) and try available(io, base, true)) {
        a.free(candidate);
        return base;
    }
    a.free(base);
    return candidate;
}

pub fn isInstalled(a: Allocator, io: Io, svm: String, version: String) !bool {
    const file = try resolveExecutable(a, io, svm, version);
    defer a.free(file);
    return available(io, file, builtin.os.tag == .windows);
}

fn available(io: Io, file: String, windows: bool) !bool {
    const dir = Io.Dir.cwd();
    const stat = dir.statFile(io, file, .{}) catch |err| switch (err) {
        error.FileNotFound => return false,
        else => return err,
    };
    if (stat.kind != .file or stat.size == 0) return false;
    if (windows and try isArchive(io, file)) return false;
    dir.access(io, file, .{ .execute = true }) catch |err| switch (err) {
        error.FileNotFound, error.AccessDenied, error.PermissionDenied => return false,
        else => return err,
    };
    return true;
}

const official = "https://binaries.soliditylang.org/";
// The same immutable Linux ARM64 release source used by svm-rs 0.5.22.
// The Solidity team began distributing linux-arm64 with solc 0.8.31.
const legacy_arm = "https://raw.githubusercontent.com/nikitastupin/solc/2287d4326237172acf91ce42fd7ec18a67b7f512/linux/aarch64/";

fn linuxArmBase(version: std.SemanticVersion) String {
    return if (version.order(.{ .major = 0, .minor = 8, .patch = 31 }) == .lt) legacy_arm else official ++ "linux-arm64/";
}

// svm-rs 0.5.22 pins native builds through 0.8.24 inclusive.
const mac_arm = "https://raw.githubusercontent.com/alloy-rs/solc-builds/e4b80d33bc4d015b2fc3583e217fbf248b2014e1/macosx/aarch64/";

fn macArmBase(version: std.SemanticVersion) String {
    return if (version.major == 0 and version.minor == 8 and version.patch >= 5 and version.patch <= 24) mac_arm else official ++ "macosx-amd64/";
}

fn platform(version: String) !String {
    return switch (builtin.os.tag) {
        .macos => switch (builtin.cpu.arch) {
            .x86_64 => official ++ "macosx-amd64/",
            .aarch64 => macArmBase(try std.SemanticVersion.parse(version)),
            else => error.UnsupportedPlatform,
        },
        .linux => switch (builtin.cpu.arch) {
            .x86_64 => official ++ "linux-amd64/",
            .aarch64 => linuxArmBase(try std.SemanticVersion.parse(version)),
            else => error.UnsupportedPlatform,
        },
        .windows => if (builtin.cpu.arch == .x86_64) official ++ "windows-amd64/" else error.UnsupportedPlatform,
        else => error.UnsupportedPlatform,
    };
}

const Release = struct {
    filename: String,
    sha256: [32]u8,

    fn resolve(a: Allocator, manifest: String, version: String) !Release {
        const Build = struct { path: ?String = null, version: String, sha256: String };
        const List = struct { builds: []Build, releases: std.json.ArrayHashMap(String) };
        const list = try std.json.parseFromSliceLeaky(List, a, manifest, .{ .ignore_unknown_fields = true });
        const target = list.releases.map.get(version) orelse return error.UnknownCompilerVersion;
        if (!std.mem.startsWith(u8, target, "solc-")) return error.InvalidManifest;
        for (target) |ch| {
            if (!std.ascii.isAlphanumeric(ch) and std.mem.findScalar(u8, ".+-_", ch) == null) return error.InvalidManifest;
        }
        for (list.builds) |build| {
            if (build.path) |file| {
                if (!std.mem.eql(u8, file, target)) continue;
                if (!std.mem.eql(u8, build.version, version)) return error.InvalidManifest;
                if (!std.mem.startsWith(u8, build.sha256, "0x")) return error.InvalidManifest;
            } else {
                // The pinned ARM64 list associates sha256 with a version,
                // and lists filenames only in the releases map.
                if (!std.mem.eql(u8, build.version, version)) continue;
                if (!std.mem.startsWith(u8, target, "solc-v") or !std.mem.eql(u8, target[6..], version)) return error.InvalidManifest;
            }
            const hex = if (std.mem.startsWith(u8, build.sha256, "0x")) build.sha256[2..] else build.sha256;
            if (hex.len != 64) return error.InvalidManifest;
            var digest: [32]u8 = undefined;
            _ = std.fmt.hexToBytes(&digest, hex) catch return error.InvalidManifest;
            return .{ .filename = target, .sha256 = digest };
        }
        return error.InvalidManifest;
    }
};

/// How to reach the download hosts.
pub const Network = struct {
    /// An HTTP proxy, such as `http://user:password@host:3128`.
    proxy: String = "",
    /// Hosts to reach without the proxy, in the NO_PROXY format.
    bypass: String = "",
    /// PEM root certificates to trust besides the system store. Validate them
    /// first: the standard library does not check the bounds of their fields.
    certificates: String = "",

    // A bypass entry names a host and all its subdomains.
    fn proxied(network: Network, host: String) bool {
        if (network.proxy.len == 0) return false;
        var names = std.mem.tokenizeAny(u8, network.bypass, ", ");
        while (names.next()) |entry| {
            if (std.mem.eql(u8, entry, "*")) return false;
            const name = std.mem.trimStart(u8, entry, ".");
            if (name.len == 0 or !std.ascii.endsWithIgnoreCase(host, name)) continue;
            if (name.len == host.len or host[host.len - name.len - 1] == '.') return false;
        }
        return true;
    }

    // Minimal container images have no system store.
    fn trust(network: Network, client: *std.http.Client) !void {
        const now = Io.Clock.real.now(client.io);
        const roots = &client.ca_bundle;
        roots.rescan(client.allocator, client.io, now) catch |err| switch (err) {
            error.Canceled, error.OutOfMemory => return err,
            else => {},
        };
        const decoder = std.base64.standard.decoderWithIgnore(" \t\r\n");
        var rest = network.certificates;
        while (std.mem.cut(u8, rest, "-----BEGIN CERTIFICATE-----")) |found| {
            const body, rest = std.mem.cut(u8, found[1], "-----END CERTIFICATE-----") orelse break;
            const start: u32 = @intCast(roots.bytes.items.len);
            try roots.bytes.ensureUnusedCapacity(client.allocator, body.len);
            // Skip what the standard library does not support, and trust the rest.
            roots.bytes.items.len += decoder.decode(roots.bytes.unusedCapacitySlice(), body) catch continue;
            roots.parseCert(client.allocator, start, now.toSeconds()) catch |err| switch (err) {
                error.OutOfMemory => return err,
                else => roots.bytes.items.len = start,
            };
        }
        client.now = now;
    }
};

fn download(a: Allocator, client: *std.http.Client, network: Network, base: String, name: String, limit: usize) !String {
    const url = try std.fmt.allocPrint(a, "{s}{s}", .{ base, name });
    const uri = try std.Uri.parse(url);
    const buf = try a.alloc(u8, limit);
    var writer: Io.Writer = .fixed(buf);
    const status = if (network.proxied(uri.host.?.percent_encoded))
        try tunnel(a, client, network.proxy, uri, &writer)
    else
        (try client.fetch(.{
            .location = .{ .url = url },
            .response_writer = &writer,
            .redirect_behavior = .unhandled,
        })).status;
    if (status != .ok) return error.ReleaseDownloadFailed;
    return writer.buffered();
}

// std.http.Client keeps the proxy's own protocol inside a tunnel, so it would
// send an HTTPS request as plain text. Start TLS with the target host here.
fn tunnel(a: Allocator, client: *std.http.Client, proxy: String, uri: std.Uri, out: *Io.Writer) !std.http.Status {
    const io = client.io;
    const Tls = std.crypto.tls.Client;
    const Head = std.http.Client.Response.Head;
    const host = uri.host.?.percent_encoded;
    const via = try std.Uri.parse(if (std.mem.find(u8, proxy, "://") == null) try std.mem.concat(a, u8, &.{ "http://", proxy }) else proxy);
    if (!std.ascii.eqlIgnoreCase(via.scheme, "http")) return error.UnsupportedProxy;
    var name: [Io.net.HostName.max_len]u8 = undefined;
    const stream = try (try Io.net.HostName.fromUri(via, &name)).connect(io, via.port orelse 80, .{ .mode = .stream });
    defer stream.close(io);
    var input = stream.reader(io, try a.alloc(u8, 2 * Tls.min_buffer_len));
    var output = stream.writer(io, try a.alloc(u8, 2 * Tls.min_buffer_len));
    const plain = &output.interface;
    try plain.print("CONNECT {s}:443 HTTP/1.1\r\nHost: {s}:443\r\n", .{ host, host });
    if (via.user != null or via.password != null) {
        const user = if (via.user) |part| try part.toRawMaybeAlloc(a) else "";
        const password = if (via.password) |part| try part.toRawMaybeAlloc(a) else "";
        try plain.print("Proxy-Authorization: Basic {b64}\r\n", .{try std.mem.concat(a, u8, &.{ user, ":", password })});
    }
    try plain.writeAll("\r\n");
    try plain.flush();
    var response: std.http.Reader = .{ .in = &input.interface, .interface = undefined, .state = .ready, .max_head_len = Tls.min_buffer_len, .side = .response };
    if ((try Head.parse(try response.receiveHead())).status.class() != .success) return error.ProxyRefusedConnection;

    var entropy: [Tls.Options.entropy_len]u8 = undefined;
    io.random(&entropy);
    var tls = try Tls.init(&input.interface, plain, .{
        .host = .{ .explicit = host },
        .ca = .{ .bundle = .{ .gpa = client.allocator, .io = io, .lock = &client.ca_bundle_lock, .bundle = &client.ca_bundle } },
        .read_buffer = try a.alloc(u8, 2 * Tls.min_buffer_len),
        .write_buffer = try a.alloc(u8, Tls.min_buffer_len),
        .entropy = &entropy,
        .realtime_now = client.now.?,
        // The release checksum detects a truncated download.
        .allow_truncation_attacks = true,
    });
    try tls.writer.print("GET {s} HTTP/1.1\r\nHost: {s}\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n", .{ uri.path.percent_encoded, host });
    try tls.writer.flush();
    try plain.flush();
    response = .{ .in = &tls.reader, .interface = undefined, .state = .ready, .max_head_len = Tls.min_buffer_len, .side = .response };
    const head = try Head.parse(try response.receiveHead());
    const status = head.status;
    var transfer: [64]u8 = undefined;
    _ = try response.bodyReader(&transfer, head.transfer_encoding, head.content_length).streamRemaining(out);
    return status;
}

test "a proxy serves every host that its bypass list does not name" {
    const t = std.testing;
    const host = "binaries.soliditylang.org";
    try t.expect(!(Network{}).proxied(host));
    for ([_]String{ "", "localhost, 10.0.0.0/8", "ang.org", "other.soliditylang.org", "x.binaries.soliditylang.org" }) |bypass| {
        try t.expect((Network{ .proxy = "http://p", .bypass = bypass }).proxied(host));
    }
    for ([_]String{ "*", host, "SolidityLang.org", ".soliditylang.org", "localhost,.org" }) |bypass| {
        try t.expect(!(Network{ .proxy = "http://p", .bypass = bypass }).proxied(host));
    }
}

test "configured root certificates extend the system store" {
    const t = std.testing;
    const pem =
        \\-----BEGIN CERTIFICATE-----
        \\MIIBfzCCASWgAwIBAgIUabMmgfSGsvBaWt6nKGklZXZHUCAwCgYIKoZIzj0EAwIw
        \\FDESMBAGA1UEAwwJVGVzdCBSb290MCAXDTI2MTIyODE2MDkyMVoYDzIwODEwOTMw
        \\MTYwOTIxWjAUMRIwEAYDVQQDDAlUZXN0IFJvb3QwWTATBgcqhkjOPQIBBggqhkjO
        \\PQMBBwNCAASP5for18qWzshEVmaC/+1vWo/Itf5ms9ZBNH0Z4l52RWSVTLxKlB6s
        \\taqhpfpX/cEQuaHKNQvP5QEIyM+SlLCpo1MwUTAdBgNVHQ4EFgQUD8CWlRM3EbEU
        \\v7uHUGUXbLgrIDIwHwYDVR0jBBgwFoAUD8CWlRM3EbEUv7uHUGUXbLgrIDIwDwYD
        \\VR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiAZhByX2BJvZE3/p48SfmaA
        \\+ss23DncZknQ0IEPqoGjkQIhANjE2t+LlR0MAf2gfzseiyQ+jhTv8TC0J+EsOTD7
        \\9OpF
        \\-----END CERTIFICATE-----
    ;
    const subject = "\x31\x12\x30\x10\x06\x03\x55\x04\x03\x0c\x09Test Root";
    const unreadable = "-----BEGIN CERTIFICATE-----\nMIU=\n-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----\n!\n-----END CERTIFICATE-----\n";
    for ([_]String{ pem[0..100], "# comment\n" ++ pem, pem ++ "\n" ++ pem, unreadable ++ pem }, 0..) |certificates, i| {
        var client: std.http.Client = .{ .allocator = t.allocator, .io = t.io };
        defer client.deinit();
        try (Network{ .certificates = certificates }).trust(&client);
        try t.expect(client.now != null);
        try t.expectEqual(i > 0, client.ca_bundle.find(subject) != null);
    }
}

fn isArchive(io: Io, file: String) !bool {
    const existing = try Io.Dir.cwd().openFile(io, file, .{});
    defer existing.close(io);
    var head: [4]u8 = undefined;
    return try existing.readPositionalAll(io, &head, 0) == head.len and std.mem.eql(u8, &head, "PK\x03\x04");
}

fn checkDigest(bytes: String, expected: [32]u8) !void {
    var actual: [32]u8 = undefined;
    Sha256.hash(bytes, &actual, .{});
    if (bytes.len == 0 or !std.mem.eql(u8, &actual, &expected)) return error.CompilerDigestMismatch;
}

fn publish(io: Io, file: String, bytes: String, expected: [32]u8) !void {
    try checkDigest(bytes, expected);
    try publishVerified(io, file, bytes, null);
}

// The previous installer could cache the whole Windows ZIP as the
// executable. Only replace that exact, independently verified archive.
fn publishVerified(io: Io, file: String, bytes: String, archive: ?String) !void {
    var tmp = try Io.Dir.cwd().createFileAtomic(io, file, .{ .permissions = .executable_file, .make_path = true, .replace = archive != null });
    defer tmp.deinit(io);
    try tmp.file.writeStreamingAll(io, bytes);
    tmp.link(io) catch |err| switch (err) {
        error.PathAlreadyExists => {
            const existing = try Io.Dir.cwd().readFileAlloc(io, file, std.heap.page_allocator, .limited(max_binary_bytes));
            defer std.heap.page_allocator.free(existing);
            if (std.mem.eql(u8, bytes, existing)) return;
            if (archive) |zip| if (std.mem.eql(u8, existing, zip)) return tmp.replace(io);
            return error.ExistingCompilerMismatch;
        },
        else => return err,
    };
}

// Legacy Windows releases contain solc.exe and Visual C++ runtime DLLs.
// Verify the archive before parsing, bound expansion and ignore soltest.
// No archive path is used as a filesystem path. Publish solc last so a
// successful installation check implies the dependencies are present.
fn installWindowsZip(a: Allocator, io: Io, file: String, bytes: String, expected: [32]u8) !void {
    try checkDigest(bytes, expected);
    const parent = std.fs.path.dirname(file) orelse return error.InvalidPath;
    const dir = Io.Dir.cwd();
    try dir.createDirPath(io, parent);
    var nonce: [16]u8 = undefined;
    io.random(&nonce);
    const temp = try std.fs.path.join(a, &.{ parent, &std.fmt.bytesToHex(nonce, .lower) });
    const zip = try dir.createFile(io, temp, .{ .read = true, .exclusive = true });
    defer {
        zip.close(io);
        dir.deleteFile(io, temp) catch {};
    }
    try zip.writeStreamingAll(io, bytes);
    var buffer: [8192]u8 = undefined;
    var reader = zip.reader(io, &buffer);
    var entries = try std.zip.Iterator.init(&reader);
    const names = [_]String{ "solc.exe", "msvcp140.dll", "msvcp140_1.dll", "msvcp140_2.dll", "vcruntime140.dll", "vcruntime140_1.dll" };
    var contents: [names.len]?String = @splat(null);
    var remaining: usize = 64 * 1024 * 1024;
    while (try entries.next()) |entry| {
        var filename: [256]u8 = undefined;
        const name = try entry.getFilename(&reader, &filename, .{});
        if (std.ascii.eqlIgnoreCase(name, "soltest.exe")) continue;
        for (names, 0..) |known, i| {
            if (!std.ascii.eqlIgnoreCase(known, name)) continue;
            if (contents[i] != null or entry.uncompressed_size < 2 or entry.uncompressed_size > remaining) return error.InvalidCompilerArchive;
            const body = try a.alloc(u8, @intCast(entry.uncompressed_size));
            remaining -= body.len;
            var writer: Io.Writer = .fixed(body);
            try entry.extractTo(&reader, &writer);
            if (writer.buffered().len != body.len or !std.mem.startsWith(u8, body, "MZ") or std.hash.Crc32.hash(body) != entry.crc32) return error.InvalidCompilerArchive;
            contents[i] = body;
            break;
        } else return error.InvalidCompilerArchive;
    }
    const exe = contents[0] orelse return error.InvalidCompilerArchive;
    for (names[1..], contents[1..]) |name, data| {
        if (data) |dll| try publishVerified(io, try std.fs.path.join(a, &.{ parent, name }), dll, null);
    }
    try publishVerified(io, file, exe, bytes);
}

/// Network access occurs only on an explicit install call for an absent
/// release. Use a trusted per-user SVM directory. Existing executable files
/// are trusted in the same way as explicit compiler paths.
pub fn install(a: Allocator, io: Io, svm: String, version: String) !void {
    return installThrough(a, io, svm, version, .{});
}

/// Install like `install` with explicit network settings.
pub fn installThrough(a: Allocator, io: Io, svm: String, version: String, network: Network) !void {
    const requested = try releaseVersion(version);
    if (try isInstalled(a, io, svm, requested)) return;
    var arena: std.heap.ArenaAllocator = .init(a);
    defer arena.deinit();
    const scratch = arena.allocator();
    var client: std.http.Client = .{ .allocator = a, .io = io };
    defer client.deinit();
    try network.trust(&client);
    const base = try platform(requested);
    const manifest = try download(scratch, &client, network, base, "list.json", 4 * 1024 * 1024);
    const release = try Release.resolve(scratch, manifest, requested);
    const bytes = try download(scratch, &client, network, base, release.filename, if (builtin.os.tag == .macos) max_binary_bytes else 64 * 1024 * 1024);
    const file = try executable(scratch, svm, requested);
    if (builtin.os.tag == .windows and std.mem.endsWith(u8, release.filename, ".zip")) {
        try installWindowsZip(scratch, io, file, bytes, release.sha256);
    } else try publish(io, file, bytes, release.sha256);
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

test "Linux ARM64 release source and legacy manifest checksum" {
    const t = std.testing;
    try t.expectEqualStrings(legacy_arm, linuxArmBase(try std.SemanticVersion.parse("0.8.30")));
    try t.expectEqualStrings(official ++ "linux-arm64/", linuxArmBase(try std.SemanticVersion.parse("0.8.31")));
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const manifest =
        \\{"builds":[{"version":"0.8.30","sha256":"54f48274e5ec8a58b378f07c226fa1e25801526b6b0d16129f3a14a18efe72cd"}],"releases":{"0.8.30":"solc-v0.8.30"}}
    ;
    const release = try Release.resolve(arena.allocator(), manifest, "0.8.30");
    try t.expectEqualStrings("solc-v0.8.30", release.filename);
    try t.expectEqualStrings("54f48274e5ec8a58b378f07c226fa1e25801526b6b0d16129f3a14a18efe72cd", &std.fmt.bytesToHex(release.sha256, .lower));
}

test "Apple Silicon uses the native svm archive only for its supported interval" {
    const t = std.testing;
    for ([_]String{ "0.8.5", "0.8.20", "0.8.24" }) |v| try t.expectEqualStrings(mac_arm, macArmBase(try std.SemanticVersion.parse(v)));
    for ([_]String{ "0.8.4", "0.8.25", "0.9.0" }) |v| try t.expectEqualStrings(official ++ "macosx-amd64/", macArmBase(try std.SemanticVersion.parse(v)));
    try t.expect(max_binary_bytes >= 78981344);
}

test "Windows ZIP validates, installs only runtime files and repairs an exact cached archive" {
    const t = std.testing;
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var path: [Io.Dir.max_path_bytes]u8 = undefined;
    const root = path[0..try tmp.dir.realPath(t.io, &path)];
    const file = try std.fs.path.join(a, &.{ root, "solc-0.6.12.exe" });
    // Tiny deflated ZIP with MZ-prefixed marker bytes, no executable code.
    const hex = "504b030414000000080000002100c59c060b090000000700000008000000736f6c632e657865f38d" ++
        "d22dcecf490600504b0304140000000800000021000c8b0b450c0000000a0000000c0000006d7376" ++
        "63703134302e646c6cf38dd22d2acd2bc9cc4d0500504b0304140000000800000021008281c6f509" ++
        "000000070000000b000000736f6c746573742e657865f38dd22dcece2c0000504b01021403140000" ++
        "00080000002100c59c060b0900000007000000080000000000000000000000800100000000736f6c" ++
        "632e657865504b01021403140000000800000021000c8b0b450c0000000a0000000c000000000000" ++
        "000000000080012f0000006d737663703134302e646c6c504b010214031400000008000000210082" ++
        "81c6f509000000070000000b0000000000000000000000800165000000736f6c746573742e657865" ++
        "504b05060000000003000300a9000000970000000000";
    var bytes: [hex.len / 2]u8 = undefined;
    _ = try std.fmt.hexToBytes(&bytes, hex);
    var digest: [32]u8 = undefined;
    Sha256.hash(&bytes, &digest, .{});
    try t.expectError(error.CompilerDigestMismatch, installWindowsZip(a, t.io, file, &bytes, @splat(0)));
    try t.expectError(error.FileNotFound, tmp.dir.statFile(t.io, "msvcp140.dll", .{}));
    try publish(t.io, file, &bytes, digest);
    try t.expect(try isArchive(t.io, file));
    try installWindowsZip(a, t.io, file, &bytes, digest);
    try t.expect(!try isArchive(t.io, file));
    try installWindowsZip(a, t.io, file, &bytes, digest);
    try t.expectEqualStrings("MZ-solc", try tmp.dir.readFileAlloc(t.io, "solc-0.6.12.exe", a, .limited(32)));
    try t.expectEqualStrings("MZ-runtime", try tmp.dir.readFileAlloc(t.io, "msvcp140.dll", a, .limited(32)));
    try t.expectError(error.FileNotFound, tmp.dir.statFile(t.io, "soltest.exe", .{}));
    try tmp.dir.writeFile(t.io, .{ .sub_path = "solc-0.6.12.exe", .data = "unrelated" });
    try t.expectError(error.ExistingCompilerMismatch, installWindowsZip(a, t.io, file, &bytes, digest));
    try t.expectEqualStrings("unrelated", try tmp.dir.readFileAlloc(t.io, "solc-0.6.12.exe", a, .limited(32)));
}

test "Windows resolution accepts the upstream suffixless binary and the Zig install path" {
    const t = std.testing;
    var tmp = t.tmpDir(.{});
    defer tmp.cleanup();
    var path: [Io.Dir.max_path_bytes]u8 = undefined;
    const root = path[0..try tmp.dir.realPath(t.io, &path)];
    const a = t.allocator;
    const base = try std.fs.path.join(a, &.{ root, "0.8.30", "solc-0.8.30" });
    defer a.free(base);
    const windows = try resolveFor(a, t.io, root, "0.8.30", true);
    defer a.free(windows);
    try t.expect(std.mem.endsWith(u8, windows, "solc-0.8.30.exe"));
    try publishVerified(t.io, base, "MZsvm", null);
    const upstream = try resolveFor(a, t.io, root, "0.8.30", true);
    defer a.free(upstream);
    try t.expectEqualStrings(base, upstream);
    try publishVerified(t.io, windows, "MZzig", null);
    const installed = try resolveFor(a, t.io, root, "0.8.30", true);
    defer a.free(installed);
    try t.expectEqualStrings(windows, installed);
}

//! Run a trusted local compiler with standard JSON over pipes. No shell,
//! temporary source files, or implicit network/version installation.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const String = []const u8;
const Language = @import("Input.zig").Language;

pub const Options = struct {
    /// A trusted, writable directory. Requires an absolute solc path.
    cache_dir: ?String = null,
    capture_input: bool = false,
    solc: String = "solc",
    /// Optional trusted release for Foundry-compatible standard JSON settings.
    solc_version: ?std.SemanticVersion = null,
    vyper: String = "vyper",
    /// null makes solc hermetic: imports must be supplied in the source map.
    /// Supplying a root enables filesystem imports and bypasses memoization.
    base_path: ?String = null,
    include_paths: []const String = &.{},
    allow_paths: []const String = &.{},
};

fn send(io: Io, file: Io.File, input: String) !void {
    defer file.close(io);
    try file.writeStreamingAll(io, input);
}

pub fn run(
    allocator: Allocator,
    io: Io,
    options: Options,
    language: Language,
    input: String,
    max_output_bytes: usize,
) ![]u8 {
    var args: std.ArrayList(String) = .empty;
    defer args.deinit(allocator);
    var allowed: ?[]u8 = null;
    defer if (allowed) |paths| allocator.free(paths);
    const vyper = language == .vyper;
    try args.appendSlice(allocator, &.{ if (vyper) options.vyper else options.solc, "--standard-json" });
    if (!vyper) {
        if (options.base_path) |path| {
            try args.appendSlice(allocator, &.{ "--base-path", path });
            for (options.include_paths) |inc| try args.appendSlice(allocator, &.{ "--include-path", inc });
            if (options.allow_paths.len != 0) {
                for (options.allow_paths) |item| {
                    if (item.len == 0 or std.mem.findScalar(u8, item, ',') != null) return error.InvalidPath;
                }
                allowed = try std.mem.join(allocator, ",", options.allow_paths);
                try args.appendSlice(allocator, &.{ "--allow-paths", allowed.? });
            }
        } else {
            if (options.include_paths.len != 0 or options.allow_paths.len != 0) return error.MissingBasePath;
            try args.append(allocator, "--no-import-callback");
        }
    }
    for (args.items) |arg| if (arg.len == 0 or std.mem.findScalar(u8, arg, 0) != null) return error.InvalidArgument;
    return invoke(allocator, io, args.items, input, max_output_bytes) catch |err| {
        // Older solc versions reject --no-import-callback. Keep them out of
        // the working directory and give the import callback an empty root.
        if (err != error.UnknownImportFlag or vyper or options.base_path != null) return err;
        var nonce: [16]u8 = undefined;
        io.random(&nonce);
        const prefix = if (@import("builtin").os.tag == .windows) "" else "/tmp/";
        const empty = try std.fmt.allocPrint(allocator, "{s}tevm-empty-{x}", .{ prefix, &nonce });
        defer allocator.free(empty);
        const cwd = Io.Dir.cwd();
        try cwd.createDir(io, empty, if (@import("builtin").os.tag == .windows) .default_dir else .fromMode(0o700));
        defer cwd.deleteDir(io, empty) catch {};
        return invoke(allocator, io, &.{ options.solc, "--standard-json", "--base-path", empty }, input, max_output_bytes);
    };
}

fn invoke(allocator: Allocator, io: Io, argv: []const String, input: String, max_output_bytes: usize) ![]u8 {
    var child = try std.process.spawn(io, .{
        .argv = argv,
        .stdin = .pipe,
        .stdout = .pipe,
        .stderr = .pipe,
        .create_no_window = true,
    });
    defer child.kill(io);
    // A compiler may write diagnostics before consuming all of stdin. Drain
    // both output streams while feeding it, even for inputs larger than a pipe.
    var writer = try io.concurrent(send, .{ io, child.stdin.?, input });
    child.stdin = null;
    errdefer {
        child.kill(io);
        writer.cancel(io) catch {};
    }
    var buffer: Io.File.MultiReader.Buffer(2) = undefined;
    var reader: Io.File.MultiReader = undefined;
    reader.init(allocator, io, buffer.toStreams(), &.{ child.stdout.?, child.stderr.? });
    defer reader.deinit();
    while (reader.fill(4096, .none)) |_| {
        if (reader.reader(0).buffered().len > max_output_bytes or
            reader.reader(1).buffered().len > 1024 * 1024) return error.StreamTooLong;
    } else |err| switch (err) {
        error.EndOfStream => {},
        else => return err,
    }
    try reader.checkAnyError();
    // An unsupported option can close stdin before a large write completes.
    const written = writer.await(io);
    const term = try child.wait(io);
    if (!term.success()) {
        const stderr = reader.reader(1).buffered();
        if (std.mem.find(u8, stderr, "unrecognised option '--no-import-callback'") != null or
            std.mem.find(u8, stderr, "unrecognized option '--no-import-callback'") != null)
            return error.UnknownImportFlag;
        return error.CompilerProcessFailed;
    }
    try written;
    return reader.toOwnedSlice(0);
}

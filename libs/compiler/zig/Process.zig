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
    /// Optional host launcher for absolute paths. It must preserve argv and
    /// return a child with piped stdin, stdout and stderr owned by the caller.
    launcher: ?struct {
        spawn: *const fn (Allocator, []const String, std.process.Environ) anyerror!std.process.Child,
        environ: std.process.Environ,
    } = null,

    capture_input: bool = false,
    /// Optional borrowed sink for the reason when a compiler does not exit
    /// with status 0: its exit status or signal, then what it printed.
    failure_log: ?*Io.Writer = null,
    solc: String = "solc",
    /// Optional trusted release for Foundry-compatible standard JSON settings.
    solc_version: ?std.SemanticVersion = null,
    vyper: String = "vyper",
    /// null makes solc hermetic: imports must be supplied in the source map.
    /// Supplying a root enables filesystem imports and bypasses memoization.
    base_path: ?String = null,
    include_paths: []const String = &.{},
    /// solc cannot receive a path that contains a comma, so it rejects imports
    /// from there. Project builds supply those files themselves.
    allow_paths: []const String = &.{},

    pub fn supportsIncludePaths(self: Options) bool {
        const v = self.solc_version orelse return true;
        return v.order(.{ .major = 0, .minor = 8, .patch = 8 }) != .lt;
    }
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
    const supports_base = if (options.solc_version) |v| v.order(.{ .major = 0, .minor = 6, .patch = 9 }) != .lt else true;
    var cwd: std.process.Child.Cwd = .inherit;
    try args.appendSlice(allocator, &.{ if (vyper) options.vyper else options.solc, "--standard-json" });
    if (!vyper) {
        if (options.base_path) |path| {
            if (supports_base) {
                try args.appendSlice(allocator, &.{ "--base-path", path });
            } else {
                cwd = .{ .path = path };
            }
            if (options.supportsIncludePaths()) {
                for (options.include_paths) |inc| try args.appendSlice(allocator, &.{ "--include-path", inc });
            }
            // solc splits this list at every comma, so it cannot name a path
            // that contains one. Projects supply the files solc then rejects.
            var listed: std.ArrayList(String) = .empty;
            defer listed.deinit(allocator);
            for (options.allow_paths) |item| {
                if (item.len == 0) return error.InvalidPath;
                if (std.mem.findScalar(u8, item, ',') == null) try listed.append(allocator, item);
            }
            if (listed.items.len != 0) {
                allowed = try std.mem.join(allocator, ",", listed.items);
                try args.appendSlice(allocator, &.{ "--allow-paths", allowed.? });
            }
        } else {
            if (options.include_paths.len != 0 or options.allow_paths.len != 0) return error.MissingBasePath;
            try args.append(allocator, "--no-import-callback");
        }
    }
    for (args.items) |arg| if (arg.len == 0 or std.mem.findScalar(u8, arg, 0) != null) return error.InvalidArgument;
    return invoke(allocator, io, options, cwd, args.items, input, max_output_bytes) catch |err| {
        // Older solc versions reject --no-import-callback. Keep them out of
        // the working directory and give the import callback an empty root.
        if (err != error.UnknownImportFlag or vyper or options.base_path != null) return err;
        var nonce: [16]u8 = undefined;
        io.random(&nonce);
        const prefix = try tempPrefix(allocator);
        defer allocator.free(prefix);
        const empty = try std.fmt.allocPrint(allocator, "{s}tevm-empty-{x}", .{ prefix, &nonce });
        defer allocator.free(empty);
        const parent = Io.Dir.cwd();
        try parent.createDir(io, empty, if (@import("builtin").os.tag == .windows) .default_dir else .fromMode(0o700));
        defer parent.deleteDir(io, empty) catch {};
        // Before 0.6.9 even --base-path is unknown. Changing only the child's
        // cwd avoids reading imports from the parent process's directory.
        return invoke(allocator, io, options, .{ .path = empty }, &.{ options.solc, "--standard-json" }, input, max_output_bytes);
    };
}

fn tempPrefix(allocator: Allocator) ![]u8 {
    if (@import("builtin").os.tag != .windows) return allocator.dupe(u8, "/tmp/");
    const windows = struct {
        extern "kernel32" fn GetTempPathW(len: u32, buffer: [*]u16) callconv(.winapi) u32;
    };
    // The result is at most MAX_PATH + 1 units and ends with a separator.
    var buffer: [262]u16 = undefined;
    const len = windows.GetTempPathW(buffer.len, &buffer);
    if (len == 0 or len > buffer.len) return error.InvalidPath;
    return std.unicode.wtf16LeToWtf8Alloc(allocator, buffer[0..len]);
}

fn invoke(allocator: Allocator, io: Io, options: Options, cwd: std.process.Child.Cwd, argv: []const String, input: String, max_output_bytes: usize) ![]u8 {
    const child_options: std.process.SpawnOptions = .{
        .argv = argv,
        .cwd = cwd,
        .stdin = .pipe,
        .stdout = .pipe,
        .stderr = .pipe,
        .create_no_window = true,
    };
    // A legacy compiler can require a private working directory. Only use
    // the host launcher when no path or cwd resolution is necessary.
    var child = if (options.launcher != null and cwd == .inherit and std.fs.path.isAbsolute(argv[0]))
        options.launcher.?.spawn(allocator, argv, options.launcher.?.environ) catch |err| switch (err) {
            error.ClosedStandardStream => try std.process.spawn(io, child_options),
            else => return err,
        }
    else
        try std.process.spawn(io, child_options);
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
        if (options.failure_log) |log| explain(log, argv[0], term, reader.reader(0).buffered(), stderr) catch {};
        return error.CompilerProcessFailed;
    }
    try written;
    return reader.toOwnedSlice(0);
}

// The words of Rust's ExitStatus. A signal means that the compiler crashed,
// which no change to the installation or the options can repair.
fn explain(log: *Io.Writer, tool: String, term: std.process.Child.Term, stdout: String, stderr: String) Io.Writer.Error!void {
    try log.print("{s} exited with ", .{if (std.mem.find(u8, std.fs.path.basename(tool), "vyper") != null) "vyper" else "solc"});
    switch (term) {
        .exited => |code| try log.print("{s}: {d}", .{ if (@import("builtin").os.tag == .windows) "exit code" else "exit status", code }),
        .signal, .stopped => |signal| {
            try log.print("{s}: {d}", .{ if (term == .signal) "signal" else "stopped by signal", @backingInt(signal) });
            if (std.enums.tagName(std.posix.SIG, signal)) |name| try log.print(" (SIG{s})", .{name});
        },
        .unknown => |status| try log.print("unknown status: {d}", .{status}),
    }
    const printed = std.mem.trim(u8, if (std.mem.trim(u8, stderr, " \t\r\n").len != 0) stderr else stdout, " \t\r\n");
    try log.print("\n{s}", .{if (printed.len == 0) "<empty output>" else printed});
}

test "a failed compiler reports its status and what it printed" {
    const t = std.testing;
    const SIG = std.posix.SIG;
    for ([_]struct { String, std.process.Child.Term, String, String, String }{
        .{ "/a/solc-0.4.11", .{ .signal = SIG.SEGV }, "", "", "solc exited with signal: 11 (SIGSEGV)\n<empty output>" },
        .{ "/a/solc-0.8.30", .{ .exited = 1 }, "ignored", " bad option\n", "solc exited with exit status: 1\nbad option" },
        .{ "vyper", .{ .exited = 2 }, "from stdout\n", "\n", "vyper exited with exit status: 2\nfrom stdout" },
    }) |case| {
        if (@import("builtin").os.tag == .windows) return error.SkipZigTest;
        var log: Io.Writer.Allocating = .init(t.allocator);
        defer log.deinit();
        try explain(&log.writer, case[0], case[1], case[2], case[3]);
        try t.expectEqualStrings(case[4], log.written());
    }
}

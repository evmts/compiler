//! The Linux Node host can have a large address space. Use libc's posix_spawn
//! for absolute executables so launching solc does not fork the entire VM.
//! Stdio still uses the regular concurrent Zig transport and its limits.
const std = @import("std");
const c = @import("spawn_h");
const Threaded = std.Io.Threaded;
const File = std.Io.File;

fn check(rc: c_int) !void {
    if (rc == 0) return;
    return switch (@as(std.posix.E, @fromBackingInt(@intCast(rc)))) {
        .NOENT => error.FileNotFound,
        .ACCES => error.AccessDenied,
        .NOMEM => error.OutOfMemory,
        .AGAIN => error.SystemResources,
        .NOEXEC => error.InvalidExe,
        else => error.CompilerProcessFailed,
    };
}

fn file(fd: c_int) File {
    return .{ .handle = fd, .flags = .{ .nonblocking = false } };
}

pub fn spawn(allocator: std.mem.Allocator, args: []const []const u8, env: std.process.Environ) !std.process.Child {
    var arena = std.heap.ArenaAllocator.init(allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const argv = try a.allocSentinel(?[*:0]const u8, args.len, null);
    for (args, argv) |arg, *p| p.* = try a.dupeSentinel(u8, arg, 0);

    var actions: c.posix_spawn_file_actions_t = undefined;
    try check(c.posix_spawn_file_actions_init(&actions));
    defer _ = c.posix_spawn_file_actions_destroy(&actions);

    // The parent owns all six ends until spawn succeeds. Only the three
    // dup2 destinations survive exec. The child never inherits parent ends.
    var fds: [3][2]c_int = undefined;
    var opened: usize = 0;
    defer for (fds[0..opened], 0..) |pair, index| {
        Threaded.closeFd(pair[@intFromBool(index != 0)]);
    };
    errdefer for (fds[0..opened], 0..) |pair, index| {
        Threaded.closeFd(pair[@intFromBool(index == 0)]);
    };
    for (&fds, 0..) |*pipe, index| {
        pipe.* = try Threaded.pipe2(.{ .CLOEXEC = true });
        opened += 1;
        // Protect against clobbering a source if the caller closed stdio.
        if (pipe[0] < 3 or pipe[1] < 3) return error.ClosedStandardStream;
        try check(c.posix_spawn_file_actions_adddup2(&actions, pipe[@intFromBool(index != 0)], @intCast(index)));
    }
    var pid: std.posix.pid_t = undefined;
    try check(c.posix_spawn(&pid, argv[0].?, &actions, null, @ptrCast(argv.ptr), @ptrCast(@constCast(env.block.slice.ptr))));
    return .{
        .id = pid,
        .thread_handle = {},
        .stdin = file(fds[0][1]),
        .stdout = file(fds[1][0]),
        .stderr = file(fds[2][0]),
        .request_resource_usage_statistics = false,
    };
}

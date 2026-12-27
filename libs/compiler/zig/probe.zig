//! Benchmark/differential worker. Keep process startup, JSON transport and
//! verification outside the measured interval. Each job owns a fresh compiler.
const std = @import("std");
const tevm = @import("tevm_compiler");
const Io = std.Io;
const String = []const u8;

const Job = struct {
    sources: []const tevm.Source,
    language: tevm.Language = .solidity,
    cached: bool = false,
    optimize: bool = false,
    warmup: u16 = 0,
    samples: u16 = 1,
};

fn snapshot(a: std.mem.Allocator, out: tevm.Output) ![]u8 {
    const Entry = struct {
        name: String,
        creation: ?String,
        deployed: ?String,
        abi: ?std.json.Value,
    };
    const entries = try a.alloc(Entry, out.contracts.len);
    for (out.contracts, entries) |contract, *entry| {
        entry.* = .{
            .name = contract.name,
            .creation = if (contract.creation_bytecode) |code| try code.toHex(a) else null,
            .deployed = if (contract.deployed_bytecode) |code| try code.toHex(a) else null,
            .abi = contract.abi,
        };
    }
    var errors: std.ArrayList(String) = .empty;
    for (out.diagnostics) |d| if (d.severity == .@"error") try errors.append(a, d.message);
    return std.json.Stringify.valueAlloc(a, .{ .contracts = entries, .errors = errors.items }, .{});
}

fn run(comptime cached: bool, init: std.process.Init, job: Job, writer: *Io.Writer) !void {
    const config: tevm.Config = .{ .cache_bytes = if (cached) 16 * 1024 * 1024 else 0 };
    var compiler = tevm.Compiler(config).init(init.gpa, init.io, .{
        .solc = init.environ_map.get("TEVM_SOLC") orelse "solc",
    });
    defer compiler.deinit();
    const settings: tevm.Settings = switch (job.language) {
        .vyper => .{},
        else => .{ .metadata_hash = .none, .optimizer = .{ .enabled = job.optimize } },
    };
    var expected = try compiler.compileSources(job.language, job.sources, settings);
    defer expected.deinit();
    var storage: std.heap.ArenaAllocator = .init(init.gpa);
    defer storage.deinit();
    const result = try snapshot(storage.allocator(), expected);
    const samples = try storage.allocator().alloc(i96, job.samples);
    for (0..@as(usize, job.warmup) + job.samples) |i| {
        const start = Io.Timestamp.now(init.io, .awake);
        var out = try compiler.compileSources(job.language, job.sources, settings);
        const elapsed = start.durationTo(Io.Timestamp.now(init.io, .awake)).toNanoseconds();
        defer out.deinit();
        if (i >= job.warmup) samples[i - job.warmup] = elapsed;
        var scratch: std.heap.ArenaAllocator = .init(init.gpa);
        defer scratch.deinit();
        if (!std.mem.eql(u8, result, try snapshot(scratch.allocator(), out))) return error.OutputChanged;
        if (cached and !out.cache_hit) return error.ExpectedCacheHit;
    }
    try writer.print("{{\"result\":{s},\"ns\":{f}}}\n", .{ result, std.json.fmt(samples, .{}) });
}

pub fn main(init: std.process.Init) !void {
    var in_buffer: [8192]u8 = undefined;
    var out_buffer: [8192]u8 = undefined;
    var in = Io.File.stdin().readerStreaming(init.io, &in_buffer);
    var out = Io.File.stdout().writer(init.io, &out_buffer);
    const a = init.arena.allocator();
    const json = try in.interface.allocRemaining(a, .limited(64 * 1024 * 1024));
    const jobs = try std.json.parseFromSliceLeaky([]Job, a, json, .{});
    for (jobs) |job| {
        if (job.cached) try run(true, init, job, &out.interface) else try run(false, init, job, &out.interface);
    }
    try out.interface.flush();
}

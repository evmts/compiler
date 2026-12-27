const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const mod = b.addModule("tevm_compiler", .{
        .root_source_file = b.path("libs/compiler/zig/root.zig"),
        .target = target,
        .optimize = optimize,
    });
    const toml = b.dependency("toml", .{ .target = target, .optimize = optimize });
    mod.addImport("toml", toml.module("toml"));
    const filter = b.option([]const u8, "filter", "Run unit tests containing this text");
    const unit = b.addTest(.{
        .root_module = mod,
        // The native x86_64 debug backend can produce an empty sanitizer
        // coverage table on Linux. Use LLVM for instrumented test builds.
        .use_llvm = if (filter != null) true else null,
        .filters = if (filter) |f| &.{f} else &.{},
    });
    const tests = b.addRunArtifact(unit);
    b.step("test", "Run Zig unit, property and allocation failure tests").dependOn(&tests.step);

    const integration = b.addTest(.{ .root_module = b.createModule(.{
        .root_source_file = b.path("libs/compiler/zig/integration.zig"),
        .imports = &.{.{ .name = "tevm_compiler", .module = mod }},
        .target = target,
        .optimize = optimize,
    }) });
    b.step("integration", "Compile real Solidity, AST, Yul and Vyper inputs").dependOn(&b.addRunArtifact(integration).step);

    const example = b.addExecutable(.{
        .name = "answer",
        .root_module = b.createModule(.{
            .root_source_file = b.path("libs/compiler/zig/example.zig"),
            .imports = &.{.{ .name = "tevm_compiler", .module = mod }},
            .target = target,
            .optimize = optimize,
        }),
    });
    b.step("example", "Compile the Answer contract").dependOn(&b.addRunArtifact(example).step);

    const binding = b.addLibrary(.{
        .name = "tevm-compiler",
        .linkage = .dynamic,
        .root_module = b.createModule(.{
            .root_source_file = b.path("libs/compiler/zig/napi.zig"),
            .imports = &.{.{ .name = "tevm_compiler", .module = mod }},
            .target = target,
            .optimize = optimize,
            .link_libc = true,
        }),
    });
    if (target.result.os.tag == .linux) {
        const spawn = b.addTranslateC(.{
            .root_source_file = b.addWriteFiles().add("spawn_api.h", "#include <spawn.h>\n"),
            .target = target,
            .optimize = optimize,
        });
        binding.root_module.addImport("spawn_h", spawn.createModule());
    }
    binding.linker_allow_shlib_undefined = true;
    if (target.result.os.tag == .windows and target.result.cpu.arch == .x86_64) {
        const dlltool = b.addSystemCommand(&.{ "zig", "dlltool", "-m", "i386:x86-64", "-d" });
        dlltool.addFileArg(b.path("libs/compiler/bindings/node.def"));
        dlltool.addArg("-l");
        binding.root_module.addObjectFile(dlltool.addOutputFileArg("node.lib"));
    }
    const machine = if (target.result.cpu.arch == .aarch64) "arm64" else "x64";
    const platform = switch (target.result.os.tag) {
        .macos => b.fmt("darwin-{s}", .{machine}),
        .linux => b.fmt("linux-{s}-gnu", .{machine}),
        .windows => "win32-x64-msvc",
        else => "unsupported",
    };
    const node = b.step("node", "Build the native Node/Bun binding");
    node.dependOn(&b.addInstallFile(binding.getEmittedBin(), b.fmt("node/compiler.{s}.node", .{platform})).step);

    node.dependOn(&b.addInstallFile(b.path("libs/compiler/bindings/index.cjs"), "node/index.js").step);
    node.dependOn(&b.addInstallFile(b.path("libs/compiler/bindings/install.cjs"), "node/install.cjs").step);

    node.dependOn(&b.addInstallFile(b.path("libs/compiler/bindings/native.cjs"), "node/native.cjs").step);
    const probe = b.addExecutable(.{
        .name = "compiler-probe",
        .root_module = b.createModule(.{
            .root_source_file = b.path("libs/compiler/zig/probe.zig"),
            .imports = &.{.{ .name = "tevm_compiler", .module = mod }},
            .target = target,
            .optimize = optimize,
        }),
    });
    b.step("probe", "Install benchmark and differential worker").dependOn(&b.addInstallArtifact(probe, .{}).step);
}

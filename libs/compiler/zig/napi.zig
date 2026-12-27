//! Node-API transport. A native function closes over a single Zig compiler.
//! Node owns that function and calls finalize exactly once on collection.
//! Never unwrap foreign JS objects or retain callback-scoped JS handles.
const std = @import("std");
const builtin = @import("builtin");
const tevm = @import("tevm_compiler");
const String = []const u8;
const Allocator = std.mem.Allocator;
const gpa = std.heap.c_allocator;

const Env = *opaque {};
const Value = *opaque {};
const Info = *opaque {};
const Callback = *const fn (Env, Info) callconv(.c) ?Value;
const Finalizer = *const fn (Env, ?*anyopaque, ?*anyopaque) callconv(.c) void;
extern fn napi_get_cb_info(Env, Info, *usize, [*]?Value, ?*Value, *?*anyopaque) c_int;
extern fn napi_get_value_string_utf8(Env, Value, ?[*]u8, usize, *usize) c_int;
extern fn napi_create_string_utf8(Env, [*]const u8, usize, *Value) c_int;
extern fn napi_throw_error(Env, ?[*:0]const u8, [*:0]const u8) c_int;
extern fn napi_create_function(Env, [*:0]const u8, usize, Callback, ?*anyopaque, *Value) c_int;
extern fn napi_add_finalizer(Env, Value, ?*anyopaque, Finalizer, ?*anyopaque, ?*anyopaque) c_int;

fn check(status: c_int) !void {
    if (status != 0) return error.NodeApiFailed;
}

fn fail(env: Env, err: anyerror) ?Value {
    _ = napi_throw_error(env, @errorName(err), @errorName(err));
    return null;
}

fn string(env: Env, bytes: String) !Value {
    var result: Value = undefined;
    try check(napi_create_string_utf8(env, bytes.ptr, bytes.len, &result));
    return result;
}

fn arg(env: Env, info: Info, a: Allocator, data: *?*anyopaque) !String {
    var argc: usize = 1;
    var argv: [1]?Value = .{null};
    try check(napi_get_cb_info(env, info, &argc, &argv, null, data));
    const input = argv[0] orelse return error.MissingArgument;
    var len: usize = 0;
    try check(napi_get_value_string_utf8(env, input, null, 0, &len));
    if (len > 128 * 1024 * 1024) return error.InputTooLarge;
    const buf = try a.alloc(u8, len + 1);
    try check(napi_get_value_string_utf8(env, input, buf.ptr, buf.len, &len));
    return buf[0..len];
}

const Session = struct {
    storage: std.heap.ArenaAllocator,
    threaded: std.Io.Threaded,
    compiler: tevm.Compiler(.{}),
    init_options: Init,
    project: ?tevm.Project = null,

    const Init = struct {
        solc: String = "solc",
        vyper: String = "vyper",
        root: ?String = null,
        svm: ?String = null,
        version: ?String = null,
        paths: tevm.Project.SearchPaths = .{},
        layout: tevm.Project.Layout = .synthetic,
        path: String = "",
        home: String = "",
        cache: bool = true,
    };

    fn create(env: Env, info: Info) !Value {
        const session = try gpa.create(Session);
        errdefer gpa.destroy(session);
        session.storage = .init(gpa);
        errdefer session.storage.deinit();
        const a = session.storage.allocator();
        var data: ?*anyopaque = null;
        const bytes = try arg(env, info, a, &data);
        const options = try std.json.parseFromSliceLeaky(Init, a, bytes, .{});
        session.init_options = options;
        // Keep environment bytes alive across callbacks. Only forward the
        // search paths needed by CLI executables and shebang interpreters.
        const environ: std.process.Environ = if (builtin.os.tag == .windows)
            .{ .block = .global }
        else blk: {
            const values = try a.allocSentinel(?[*:0]const u8, 2, null);
            values[0] = try std.fmt.allocPrintSentinel(a, "PATH={s}", .{options.path}, 0);
            values[1] = try std.fmt.allocPrintSentinel(a, "HOME={s}", .{options.home}, 0);
            break :blk .{ .block = .{ .slice = values } };
        };
        session.threaded = .init(gpa, .{ .environ = environ });
        errdefer session.threaded.deinit();
        const io = session.threaded.io();
        session.compiler = .init(gpa, io, .{ .solc = options.solc, .vyper = options.vyper });
        errdefer session.compiler.deinit();
        session.project = if (options.root) |root| try tevm.Project.open(gpa, io, root, options.layout) else null;
        errdefer if (session.project) |*project| project.deinit();
        if (session.project) |*project| {
            try project.addSearchPaths(options.paths);
            if (options.version) |v| {
                session.init_options.version = try tevm.Solc.releaseVersion(v);
                if (project.solc_version != null) project.solc_version = session.init_options.version;
            } else session.init_options.version = project.solc_version orelse "0.8.30";
            if (options.svm) |dir| {
                session.compiler.options.solc = try tevm.Solc.executable(a, dir, session.init_options.version.?);
                if (options.cache) {
                    session.compiler.options.cache_dir = try std.fs.path.join(a, &.{ project.paths.root, ".tevm/cache/zig-v1" });
                }
            }
            if (options.paths.include.len + options.paths.allow.len + options.paths.libraries.len != 0) {
                session.compiler.options.base_path = project.paths.root;
                session.compiler.options.include_paths = try std.mem.concat(a, String, &.{ project.paths.include_paths, project.paths.libraries });
                session.compiler.options.allow_paths = project.paths.allowed_paths;
            }
        }
        var invoke: Value = undefined;
        try check(napi_create_function(env, "invoke", 6, call, session, &invoke));
        try check(napi_add_finalizer(env, invoke, session, finalize, null, null));
        return invoke;
    }

    fn finalize(_: Env, data: ?*anyopaque, _: ?*anyopaque) callconv(.c) void {
        const session: *Session = @ptrCast(@alignCast(data orelse return));
        if (session.project) |*project| project.deinit();
        session.compiler.deinit();
        session.threaded.deinit();
        session.storage.deinit();
        gpa.destroy(session);
    }
};

const Request = struct {
    op: enum { compile, files, project, contract, paths, defaults, parse, shadow, edges, variables, functions, validate, installed, install, hex },
    language: tevm.Language = .solidity,
    sources: []const tevm.Source = &.{},
    files: []const String = &.{},
    settings: tevm.Settings = .{},
    target: String = "",
    ast: ?String = null,
    @"inline": bool = false,
    override: bool = false,
    no_artifacts: bool = false,
    build_info: bool = false,
    token: ?u32 = null,
    fragment_ast: bool = false,
    name: ?String = null,
    strategy: tevm.Ast.Strategy = .safe,
    before: []const String = &.{},
    after: []const String = &.{},
    svm: String = "",
};

fn encode(a: Allocator, value: anytype) !String {
    return std.json.Stringify.valueAlloc(a, value, .{ .emit_null_optional_fields = false });
}

fn checkDepth(value: std.json.Value, depth: usize) !void {
    if (depth > 192) return error.OutputTooDeep;
    switch (value) {
        .array => |list| for (list.items) |item| try checkDepth(item, depth + 1),
        .object => |obj| for (obj.values()) |item| try checkDepth(item, depth + 1),
        else => {},
    }
}

fn loadFiles(a: Allocator, io: std.Io, req: Request, language: *tevm.Language) ![]const tevm.Source {
    var remaining: usize = (tevm.Config{}).max_input_bytes;
    const sources = try a.alloc(tevm.Source, req.files.len);
    for (sources, req.files, 0..) |*src, path, i| {
        if (std.mem.findScalar(u8, path, 0) != null) return error.InvalidPath;
        const bytes = try std.Io.Dir.cwd().readFileAlloc(io, path, a, .limited(remaining));
        remaining -= bytes.len;
        const trimmed = std.mem.trimStart(u8, bytes, " \r\n\t");
        var lang = tevm.Language.fromPath(path) catch if (std.mem.startsWith(u8, trimmed, "{"))
            tevm.Language.solidity_ast
        else if (req.override) req.language else return error.UnknownLanguage;
        if (lang == .solidity_ast) {
            if (!std.mem.startsWith(u8, trimmed, "{")) return error.InvalidAstSource;
        } else if (req.override) lang = req.language;
        if (i == 0) language.* = lang;
        if (language.* != lang) {
            if (language.* == .solidity_ast or lang == .solidity_ast) return error.MixedInput;
            return error.MixedLanguages;
        }
        src.* = .{ .path = path, .content = bytes };
    }
    return sources;
}

fn publish(io: std.Io, path: String, bytes: String, replace: bool) !void {
    var tmp = try std.Io.Dir.cwd().createFileAtomic(io, path, .{ .make_path = true, .replace = replace });
    defer tmp.deinit(io);
    try tmp.file.writeStreamingAll(io, bytes);
    if (replace) return tmp.replace(io);
    tmp.link(io) catch |err| if (err != error.PathAlreadyExists) return err;
}

// Use an isolated artifact namespace. Never overwrite a Foundry cache file.
fn persist(a: Allocator, io: std.Io, project: tevm.Project, source: String, content: String, raw: std.json.Value) !void {
    const name = try std.fmt.allocPrint(a, "{s}.json", .{std.fs.path.basename(source)});
    const path = try std.fs.path.join(a, &.{ project.paths.artifacts, "tevm-zig", name });
    try publish(io, source, content, true);
    try publish(io, path, try encode(a, raw), true);
    try publish(io, project.paths.cache, "{\"format\":\"tevm-zig-1\",\"artifacts\":\".tevm/out/tevm-zig\"}", false);
}

const Sha256 = std.crypto.hash.sha2.Sha256;

fn writeBuildInfo(a: Allocator, io: std.Io, project: tevm.Project, version: String, out: tevm.Output) !void {
    const input = out.input orelse return error.MissingCompilerInput;
    const raw = try encode(a, out.raw);
    var h = Sha256.init(.{});
    h.update(version);
    h.update(input);
    h.update(raw);
    const id = try std.fmt.allocPrint(a, "{x}", .{&h.finalResult()});
    const filename = try std.fmt.allocPrint(a, "tevm-{s}.json", .{id});
    const path = try std.fs.path.join(a, &.{ project.paths.build_infos, filename });
    const bytes = try std.fmt.allocPrint(a, "{{\"id\":\"{s}\",\"solcVersion\":\"{s}\",\"input\":{s},\"output\":{s}}}", .{ id, version, input, raw });
    try publish(io, path, bytes, true);
}

fn writeArtifacts(a: Allocator, io: std.Io, project: tevm.Project, out: tevm.Output) !void {
    for (out.contracts) |contract| {
        // Compiler output and source path strings never become path components.
        var h = Sha256.init(.{});
        h.update(contract.source_path);
        h.update(&.{0});
        h.update(contract.name);
        const filename = try std.fmt.allocPrint(a, "{x}.json", .{&h.finalResult()});
        const path = try std.fs.path.join(a, &.{ project.paths.artifacts, "tevm-zig", filename });
        const data = try encode(a, .{ .sourcePath = contract.source_path, .contractName = contract.name, .contract = contract.raw });
        try publish(io, path, data, true);
    }
}

fn dispatch(s: *Session, a: Allocator, req: Request) !String {
    const compiler = &s.compiler;
    if (!s.init_options.cache) compiler.clearCache();
    defer if (!s.init_options.cache) compiler.clearCache();
    switch (req.op) {
        .installed => return encode(a, try tevm.Solc.isInstalled(a, compiler.io, req.svm, req.target)),
        .install => {
            try tevm.Solc.install(gpa, compiler.io, req.svm, req.target);
            return "null";
        },
        .hex => return encode(a, try (try tevm.Bytecode.fromHex(a, req.target)).toHex(a)),
        .defaults => return encode(a, .{ .version = s.init_options.version, .settings = (s.project orelse return error.MissingProject).settings }),
        .paths => return encode(a, (s.project orelse return error.MissingProject).paths),
        .compile, .files, .project, .contract => {
            const project = s.project;
            const dir = compiler.options.cache_dir;
            defer compiler.options.cache_dir = dir;
            if (req.no_artifacts) compiler.options.cache_dir = null;
            compiler.options.capture_input = req.build_info and !req.no_artifacts;
            defer compiler.options.capture_input = false;
            var language = req.language;
            var sources = req.sources;
            var virtual: ?String = null;
            const use_virtual = s.init_options.cache and req.@"inline" and req.op == .compile and
                language == .solidity and sources.len == 1 and project != null and project.?.layout == .synthetic;
            if (use_virtual) {
                const content = sources[0].content;
                const path = try std.fmt.allocPrint(a, ".tevm/virtual-sources/virtual-{x:0>16}.sol", .{std.hash.XxHash3.hash(0, content)});
                virtual = try std.fs.path.join(a, &.{ project.?.paths.root, path });
                sources = &.{.{ .path = path, .content = content }};
            }
            if (req.op == .files) sources = try loadFiles(a, compiler.io, req, &language);
            var out = switch (req.op) {
                .compile => (try compiler.compileWithMemo(language, sources, req.settings, if (use_virtual or req.build_info) null else req.token)) orelse return "null",
                .files => try compiler.compileSources(language, sources, req.settings),
                .project => try (s.project orelse return error.MissingProject).compileProject(compiler, req.settings),
                .contract => try (s.project orelse return error.MissingProject).compileContract(compiler, req.target, req.settings),
                else => unreachable,
            };
            defer out.deinit();
            try checkDepth(out.raw, 0);
            if (!req.no_artifacts and !out.hasCompilerErrors()) {
                if (project) |workspace| {
                    if (req.op == .project or req.op == .contract) {
                        if (!out.cache_hit) try writeArtifacts(a, compiler.io, workspace, out);
                    }
                    if (req.build_info and language != .vyper) {
                        try writeBuildInfo(a, compiler.io, workspace, s.init_options.version.?, out);
                    }
                }
            }
            if (virtual) |file| {
                if (!req.no_artifacts and !out.hasCompilerErrors() and !out.cache_hit) {
                    try persist(a, compiler.io, project.?, file, sources[0].content, out.raw);
                }
            }
            return encode(a, .{
                .raw = out.raw,
                .solcVersion = s.init_options.version,
                .token = if (req.op == .compile and !use_virtual and s.init_options.cache) out.memo_token else null,
                .project = use_virtual or req.op == .project or req.op == .contract,
                .virtual = virtual,
                .language = @tagName(language),
                .cacheHit = out.cache_hit,
                .selected = if (req.op == .contract and out.contracts.len == 1) out.contracts[0].source_path else null,
            });
        },
        else => {},
    }
    var ast = if (req.ast) |value| try tevm.Ast.fromJson(gpa, value) else if (req.op == .parse)
        try tevm.Ast.fromSource(compiler, req.target)
    else
        return error.MissingAst;
    defer ast.deinit();
    switch (req.op) {
        .parse => {},
        .shadow => {
            const opts: tevm.Ast.Shadow = .{ .contract = req.name, .strategy = req.strategy };
            if (req.fragment_ast) {
                var fragment = try tevm.Ast.fromJson(gpa, req.target);
                defer fragment.deinit();
                try ast.injectShadowAst(fragment, opts);
            } else try ast.injectShadow(compiler, req.target, opts);
        },
        .edges => try ast.injectShadowAtEdges(compiler, req.target, .{ .contract = req.name, .before = req.before, .after = req.after }),
        .variables => try ast.exposeInternalVariables(req.name),
        .functions => try ast.exposeInternalFunctions(req.name),
        .validate => try ast.validate(compiler),
        else => unreachable,
    }
    return ast.toJson(a);
}

fn invokeRequest(env: Env, info: Info) !Value {
    var scratch: std.heap.ArenaAllocator = .init(gpa);
    defer scratch.deinit();
    const a = scratch.allocator();
    var data: ?*anyopaque = null;
    const bytes = try arg(env, info, a, &data);
    const s: *Session = @ptrCast(@alignCast(data orelse return error.InvalidSession));
    const req = try std.json.parseFromSliceLeaky(Request, a, bytes, .{});
    return string(env, try dispatch(s, a, req));
}

fn call(env: Env, info: Info) callconv(.c) ?Value {
    return invokeRequest(env, info) catch |err| fail(env, err);
}

fn create(env: Env, info: Info) callconv(.c) ?Value {
    return Session.create(env, info) catch |err| fail(env, err);
}

export fn napi_register_module_v1(env: Env, _: Value) ?Value {
    var factory: Value = undefined;
    check(napi_create_function(env, "create", 6, create, null, &factory)) catch |err| return fail(env, err);
    return factory;
}

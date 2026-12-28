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

const Api = struct {
    napi_get_cb_info: *const fn (Env, Info, *usize, [*]?Value, ?*Value, *?*anyopaque) callconv(.c) c_int,
    napi_get_value_string_utf8: *const fn (Env, Value, ?[*]u8, usize, *usize) callconv(.c) c_int,
    napi_create_string_utf8: *const fn (Env, [*]const u8, usize, *Value) callconv(.c) c_int,
    napi_throw_error: *const fn (Env, ?[*:0]const u8, [*:0]const u8) callconv(.c) c_int,
    napi_create_function: *const fn (Env, [*:0]const u8, usize, Callback, ?*anyopaque, *Value) callconv(.c) c_int,
    napi_add_finalizer: *const fn (Env, Value, ?*anyopaque, Finalizer, ?*anyopaque, ?*anyopaque) callconv(.c) c_int,

    // The program that loads the binding provides these functions.
    fn linked() Api {
        var result: Api = undefined;
        inline for (@typeInfo(Api).@"struct".field_names, @typeInfo(Api).@"struct".field_types) |name, T| {
            @field(result, name) = @extern(T, .{ .name = name });
        }
        return result;
    }

    // A Windows import names one executable, but Bun and Electron are not
    // node.exe. Ask the running program instead.
    fn load(result: *Api) !void {
        const kernel32 = struct {
            extern "kernel32" fn GetModuleHandleW(name: ?[*:0]const u16) callconv(.winapi) ?*anyopaque;
            extern "kernel32" fn GetProcAddress(module: *anyopaque, name: [*:0]const u8) callconv(.winapi) ?*const anyopaque;
        };
        const program = kernel32.GetModuleHandleW(null) orelse return error.NodeApiUnavailable;
        inline for (@typeInfo(Api).@"struct".field_names) |name| {
            @field(result, name) = @ptrCast(@alignCast(kernel32.GetProcAddress(program, name) orelse return error.NodeApiUnavailable));
        }
    }
};
var api: Api = if (builtin.os.tag == .windows) undefined else Api.linked();

fn check(status: c_int) !void {
    if (status != 0) return error.NodeApiFailed;
}

fn fail(env: Env, err: anyerror) ?Value {
    _ = api.napi_throw_error(env, @errorName(err), @errorName(err));
    return null;
}

fn string(env: Env, bytes: String) !Value {
    var result: Value = undefined;
    try check(api.napi_create_string_utf8(env, bytes.ptr, bytes.len, &result));
    return result;
}

fn arg(env: Env, info: Info, a: Allocator, data: *?*anyopaque) !String {
    var argc: usize = 1;
    var argv: [1]?Value = .{null};
    try check(api.napi_get_cb_info(env, info, &argc, &argv, null, data));
    const input = argv[0] orelse return error.MissingArgument;
    var len: usize = 0;
    try check(api.napi_get_value_string_utf8(env, input, null, 0, &len));
    if (len > 128 * 1024 * 1024) return error.InputTooLarge;
    const buf = try a.alloc(u8, len + 1);
    try check(api.napi_get_value_string_utf8(env, input, buf.ptr, buf.len, &len));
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
        override_version: bool = false,
        paths: tevm.Project.SearchPaths = .{},
        layout: tevm.Project.Layout = .synthetic,
        path: String = "",
        home: String = "",
        variables: std.json.ArrayHashMap(String) = .{},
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
        if (builtin.os.tag == .linux) {
            session.compiler.options.launcher = .{ .spawn = @import("LinuxSpawn.zig").spawn, .environ = environ };
        }
        session.project = if (options.root) |root| try tevm.Project.openWith(gpa, io, root, options.layout, .{ .home = options.home, .variables = options.variables }) else null;
        errdefer if (session.project) |*project| project.deinit();
        if (session.project) |*project| {
            try project.addSearchPaths(options.paths);
            if (project.solc_version != null and !options.override_version) {
                session.init_options.version = project.solc_version;
            } else if (options.version) |v| {
                session.init_options.version = try tevm.Solc.releaseVersion(v);
                if (project.solc_version != null) project.solc_version = session.init_options.version;
            } else session.init_options.version = project.solc_version orelse "0.8.30";
            if (options.svm != null and options.cache) session.compiler.options.cache_dir = try std.fs.path.join(a, &.{ project.paths.root, ".tevm", "cache", "zig-v1" });
            if (options.paths.include.len + options.paths.allow.len + options.paths.libraries.len != 0) {
                session.compiler.options = try project.resolverOptions(a, session.compiler.options);
            }
        }
        if (session.init_options.version) |release| {
            session.compiler.options.solc_version = try std.SemanticVersion.parse(release);
            if (options.svm) |dir| session.compiler.options.solc = try tevm.Solc.resolveExecutable(a, io, dir, release);
        }
        var invoke: Value = undefined;
        try check(api.napi_create_function(env, "invoke", 6, call, session, &invoke));
        try check(api.napi_add_finalizer(env, invoke, session, finalize, null, null));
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
    op: enum { compile, files, project, contract, paths, defaults, parse, shadow, edges, variables, functions, validate, installed, install, hex, placeholders },
    language: tevm.Language = .solidity,
    sources: []const tevm.Source = &.{},
    files: []const String = &.{},
    settings: tevm.Settings = .{},
    vyper_settings: tevm.Settings = .{},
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
    network: tevm.Solc.Network = .{},
};

fn encode(a: Allocator, value: anytype) !String {
    return std.json.Stringify.valueAlloc(a, value, .{ .emit_null_optional_fields = false });
}

// A leading brace also starts a valid Yul block. Outside .json files
// require an actual serialized SourceUnit before switching input formats.
fn fileLanguage(a: Allocator, canonical: String, bytes: String, req: Request) !tevm.Language {
    const ext = std.fs.path.extension(canonical);
    const json = std.ascii.eqlIgnoreCase(ext, ".json");
    const trimmed = std.mem.trimStart(u8, bytes, " \r\n\t");
    if (std.mem.startsWith(u8, trimmed, "{")) {
        const Header = struct { nodeType: String = "" };
        const header: ?Header = std.json.parseFromSliceLeaky(Header, a, bytes, .{ .ignore_unknown_fields = true }) catch |err| switch (err) {
            error.OutOfMemory => return err,
            else => null,
        };
        if (header) |unit| if (json or std.mem.eql(u8, unit.nodeType, "SourceUnit")) return .solidity_ast;
    }
    if (json) return error.InvalidAstSource;
    if (req.override) return req.language;
    if (ext.len == 0) return .solidity;
    return tevm.Language.fromPath(canonical);
}

fn loadFiles(a: Allocator, io: std.Io, req: Request, language: *tevm.Language, project: ?tevm.Project) ![]const tevm.Source {
    var remaining: usize = (tevm.Config{}).max_input_bytes;
    const sources = try a.alloc(tevm.Source, req.files.len);
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    var count: usize = 0;
    for (req.files) |path| {
        if (std.mem.findScalar(u8, path, 0) != null) return error.InvalidPath;
        const canonical = try std.Io.Dir.cwd().realPathFileAlloc(io, path, a);
        if ((try seen.getOrPut(a, canonical)).found_existing) continue;
        const bytes = try std.Io.Dir.cwd().readFileAlloc(io, canonical, a, .limited(remaining));
        remaining -= bytes.len;
        const lang = try fileLanguage(a, canonical, bytes, req);
        if (count == 0) language.* = lang;
        if (language.* != lang) {
            if (language.* == .solidity_ast or lang == .solidity_ast) return error.MixedInput;
            return error.MixedLanguages;
        }
        sources[count] = .{ .path = canonical, .content = bytes };
        count += 1;
    }
    const inputs = sources[0..count];
    if (project != null and project.?.layout != .synthetic and language.* == .solidity) {
        const paths = try a.alloc(String, count);
        for (inputs, paths) |source, *path| path.* = source.path;
        const names = try project.?.diskNames(a, paths, req.settings);
        for (inputs, names) |*source, name| source.path = name;
    } else if (std.fs.path.sep != '/' and language.* == .solidity) {
        for (inputs) |*source| source.path = try tevm.Project.slashName(a, source.path);
    }
    return inputs;
}

fn compileInputs(s: *Session, a: Allocator, language: tevm.Language, sources: []const tevm.Source, supplied: tevm.Settings, kind: tevm.Project.SourceKind, token: ?u32) !?tevm.Output {
    const compiler = &s.compiler;
    const absolute = sources.len != 0 and std.fs.path.isAbsolute(sources[0].path);
    const settings = if (language == .solidity and s.project != null and s.project.?.layout != .synthetic)
        switch (kind) {
            .files => try s.project.?.resolveDiskImports(a, compiler, sources, absolute, try s.project.?.diskSettings(a, supplied, sources)),
            .inline_source => try s.project.?.fileSettings(a, supplied),
            .virtual => supplied,
        }
    else if (std.fs.path.sep != '/' and language == .solidity and kind == .files)
        try tevm.Project.slashSettings(a, supplied)
    else
        supplied;
    if (language == .solidity and s.project != null and compiler.options.base_path != null)
        return try s.project.?.compileResolved(a, compiler, sources, absolute, supplied, settings, kind);
    var result = (compiler.compileWithMemo(language, sources, settings, token) catch |err| {
        if (err == error.FileNotFound and language == .vyper) return error.VyperNotFound;
        return err;
    }) orelse return null;
    const project = s.project orelse return result;
    if (language != .solidity or project.layout == .synthetic or compiler.options.base_path != null) return result;
    for (result.diagnostics) |diagnostic| {
        if (diagnostic.missingImport() == null) continue;
        result.deinit();
        const options = try project.resolverOptions(a, compiler.options);
        var resolver = tevm.Compiler(.{}).init(gpa, compiler.io, options);
        defer resolver.deinit();
        return try project.compileResolved(a, &resolver, sources, absolute, supplied, settings, kind);
    }
    return result;
}

fn dispatch(s: *Session, a: Allocator, req: Request) !String {
    const compiler = &s.compiler;
    if (!s.init_options.cache) compiler.clearCache();
    defer if (!s.init_options.cache) compiler.clearCache();
    switch (req.op) {
        .installed => return encode(a, try tevm.Solc.isInstalled(a, compiler.io, req.svm, req.target)),
        .install => {
            try tevm.Solc.installThrough(gpa, compiler.io, req.svm, req.target, req.network);
            return "null";
        },
        .placeholders => {
            // solc abbreviates "<source unit>:<library>" to 17 hash bytes.
            const holes = try a.alloc(String, req.files.len);
            for (req.files, holes) |name, *hole| {
                var hash: [32]u8 = undefined;
                std.crypto.hash.sha3.Keccak256.hash(name, &hash, .{});
                hole.* = try std.fmt.allocPrint(a, "__${x}$__", .{hash[0..17]});
            }
            return encode(a, holes);
        },
        .hex => return encode(a, try (try tevm.Bytecode.fromHex(a, req.target)).toHex(a)),
        .defaults => return encode(a, .{ .version = s.init_options.version, .settings = (s.project orelse return error.MissingProject).settings, .standard = s.project.?.standard_settings, .libraries = s.project.?.paths.libraries }),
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
                const path = try tevm.Project.virtualSourcePath(a, content);
                virtual = try std.fs.path.join(a, &.{ project.?.paths.virtual_sources.?, std.fs.path.basename(path) });
                sources = &.{.{ .path = path, .content = content }};
            }
            if (req.op == .files) sources = try loadFiles(a, compiler.io, req, &language, project);
            var out = switch (req.op) {
                .compile, .files => (try compileInputs(s, a, language, sources, if (req.op == .files and language == .vyper) req.vyper_settings else req.settings, if (req.op == .files) .files else if (req.@"inline") .inline_source else .virtual, if (req.op == .files or use_virtual or req.build_info) null else req.token)) orelse return "null",
                .project => try (s.project orelse return error.MissingProject).compileProject(compiler, req.settings),
                .contract => try (s.project orelse return error.MissingProject).compileContract(compiler, req.target, req.settings),
                else => unreachable,
            };
            defer out.deinit();
            if (!req.no_artifacts and !out.hasCompilerErrors()) {
                if (project) |workspace| {
                    if (req.op == .project or req.op == .contract) {
                        try workspace.writeArtifacts(gpa, compiler.io, out);
                    } else if (use_virtual) {
                        try workspace.writeVirtualArtifacts(gpa, compiler.io, sources[0].content, out);
                    }
                    if (req.build_info and language != .vyper and out.input != null) {
                        try workspace.writeBuildInfo(gpa, compiler.io, s.init_options.version.?, out);
                    }
                }
            }
            return encode(a, .{
                .raw = out.raw,
                .solcVersion = s.init_options.version,
                .token = if (req.op == .compile and !use_virtual and s.init_options.cache) out.memo_token else null,
                .project = use_virtual or req.op == .project or req.op == .contract,
                .virtual = virtual,
                .virtualKey = if (use_virtual) sources[0].path else null,
                .projectPaths = if (req.op == .project or req.op == .contract or (req.op == .files and language == .solidity and project != null and project.?.layout != .synthetic)) project.?.paths else null,
                .language = @tagName(language),
                .cacheHit = out.cache_hit,
                .selected = out.selected_source,
            });
        },
        else => {},
    }
    var parser: AstCompiler = .{ .compiler = compiler, .scratch = a, .parse_settings = if (req.op == .parse and req.settings.json != null) req.settings else null };
    return editAst(&parser, a, req) catch |err| {
        if (err == error.InvalidSolidity) {
            if (parser.detail) |detail| return encode(a, .{ .parseError = detail });
        }
        return err;
    };
}

// AST operations consume their temporary compiler output. Keep the source
// diagnostic alive until this request has crossed the Node-API boundary.
const AstCompiler = struct {
    compiler: *tevm.Compiler(.{}),
    allocator: Allocator = gpa,
    scratch: Allocator,
    detail: ?String = null,
    parse_settings: ?tevm.Settings = null,

    pub fn compileSource(self: *AstCompiler, language: tevm.Language, source: String, settings: tevm.Settings) !tevm.Output {
        var output = try self.compiler.compileSource(language, source, self.parse_settings orelse settings);
        errdefer output.deinit();
        var messages: std.ArrayList(String) = .empty;
        for (output.diagnostics) |diagnostic| {
            if (diagnostic.severity == .@"error") try messages.append(self.scratch, diagnostic.formatted_message orelse diagnostic.message);
        }
        if (messages.items.len != 0) self.detail = try std.mem.join(self.scratch, "\n", messages.items);
        return output;
    }
};

fn editAst(compiler: *AstCompiler, a: Allocator, req: Request) !String {
    var ast = if (req.ast) |value| try tevm.Ast.fromJson(gpa, value) else if (req.op == .parse)
        try tevm.Ast.fromSource(compiler, req.target)
    else
        return error.MissingAst;
    defer ast.deinit();
    switch (req.op) {
        .parse => if (req.ast != null and req.name != null) try ast.requireContract(req.name),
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

fn invokeRequest(env: Env, info: Info) !?Value {
    var scratch: std.heap.ArenaAllocator = .init(gpa);
    defer scratch.deinit();
    const a = scratch.allocator();
    var data: ?*anyopaque = null;
    const bytes = try arg(env, info, a, &data);
    const s: *Session = @ptrCast(@alignCast(data orelse return error.InvalidSession));
    const req = try std.json.parseFromSliceLeaky(Request, a, bytes, .{});
    var failure: std.Io.Writer.Allocating = .init(a);
    s.compiler.options.failure_log = &failure.writer;
    defer s.compiler.options.failure_log = null;
    const bytes_out = dispatch(s, a, req) catch |err| {
        if (err == error.VyperNotFound) {
            const message = try std.fmt.allocPrintSentinel(a, "Failed to initialise Vyper compiler at {s}: file not found. Ensure `vyper` is installed and available on your PATH.", .{s.compiler.options.vyper}, 0);
            _ = api.napi_throw_error(env, "FileNotFound", message.ptr);
            return null;
        }
        // File and source maps infer their language independently from
        // the constructor. A Vyper session can still need solc at dispatch.
        if (err == error.FileNotFound and s.init_options.svm != null and s.init_options.version != null) {
            const version = s.init_options.version.?;
            if (!try tevm.Solc.isInstalled(a, s.compiler.io, s.init_options.svm.?, version)) {
                const message = try std.fmt.allocPrintSentinel(a, "Solc {s} is not installed. Call installSolcVersion first.", .{version}, 0);
                _ = api.napi_throw_error(env, "FileNotFound", message.ptr);
                return null;
            }
        }
        const detail = std.mem.trim(u8, failure.written(), " \t\r\n");
        if (err != error.CompilerProcessFailed or detail.len == 0) return err;
        const tool = if (std.mem.startsWith(u8, detail, "vyper")) "Vyper" else "Solc";
        const message = try std.fmt.allocPrintSentinel(a, "{s} compilation failed: {s}", .{ tool, detail[0..@min(4096, detail.len)] }, 0);
        _ = api.napi_throw_error(env, @errorName(err), message.ptr);
        return null;
    };
    return try string(env, bytes_out);
}

fn call(env: Env, info: Info) callconv(.c) ?Value {
    return invokeRequest(env, info) catch |err| fail(env, err);
}

fn create(env: Env, info: Info) callconv(.c) ?Value {
    return Session.create(env, info) catch |err| fail(env, err);
}

export fn napi_register_module_v1(env: Env, _: Value) ?Value {
    if (builtin.os.tag == .windows) api.load() catch return null;
    var factory: Value = undefined;
    check(api.napi_create_function(env, "create", 6, create, null, &factory)) catch |err| return fail(env, err);
    return factory;
}

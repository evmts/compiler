//! Native Tevm compiler. All results own their backing storage independently
//! of the compiler and source buffers. See Compiler and Output for lifetimes.
const compiler = @import("Compiler.zig");
const input = @import("Input.zig");

pub const Compiler = compiler.Compiler;
pub const Config = compiler.Config;
pub const Options = compiler.Options;
pub const Language = input.Language;
pub const Source = input.Source;
pub const Settings = input.Settings;
pub const Output = @import("Output.zig");
pub const Contract = Output.Contract;
pub const Diagnostic = Output.Diagnostic;
pub const Bytecode = @import("Bytecode.zig");
pub const Foundry = @import("Foundry.zig");
pub const Project = @import("Project.zig");
pub const Solc = @import("Solc.zig");
pub const Ast = @import("Ast.zig");

test {
    _ = compiler;
    _ = input;
    _ = Output;
    _ = Bytecode;
    _ = Ast;
    _ = Foundry;
    _ = @import("Imports.zig");
    _ = Project;
    _ = Solc;
}

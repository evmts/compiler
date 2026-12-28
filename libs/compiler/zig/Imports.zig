//! The imports and contract names of a Solidity source, read without a
//! compiler. The scanner answers only when every supported solc release would
//! agree. Otherwise it declines, and the caller asks solc. A build that uses
//! an answer still fails in solc if a unit is missing, so a mistake here can
//! cost time but cannot change a result.
const std = @import("std");
const Allocator = std.mem.Allocator;
const String = []const u8;

pub const Unit = struct {
    /// Path literals in source order, before any resolution. They borrow
    /// from the source text.
    imports: []const String,
    /// Names of the contracts, interfaces and libraries, in source order.
    declarations: []const String,

    pub fn declares(self: Unit, name: String) bool {
        for (self.declarations) |declared| if (std.mem.eql(u8, declared, name)) return true;
        return false;
    }
};

/// Null means that the text is broken or that releases could read it
/// differently. Both slices belong to the arena `a`.
pub fn scan(a: Allocator, text: String) error{OutOfMemory}!?Unit {
    var lexer: Lexer = .{ .text = text };
    var imports: std.ArrayList(String) = .empty;
    var declarations: std.ArrayList(String) = .empty;
    parse(a, &lexer, &imports, &declarations) catch |err| switch (err) {
        error.OutOfMemory => |e| return e,
        error.Unclear => return null,
    };
    return .{ .imports = imports.items, .declarations = declarations.items };
}

fn parse(a: Allocator, lexer: *Lexer, imports: *std.ArrayList(String), declarations: *std.ArrayList(String)) !void {
    var depth: usize = 0;
    while (try lexer.next()) |token| switch (token) {
        .symbol => |c| switch (c) {
            '{' => depth += 1,
            '}' => {
                if (depth == 0) return error.Unclear;
                depth -= 1;
            },
            else => {},
        },
        .word => |word| if (depth == 0) {
            if (std.mem.eql(u8, word, "import")) {
                try imports.append(a, try directive(lexer));
            } else if (std.mem.eql(u8, word, "pragma")) {
                while (!isSymbol(try lexer.expect(), ';')) {}
            } else for ([_]String{ "contract", "interface", "library" }) |keyword| {
                if (std.mem.eql(u8, word, keyword)) try declarations.append(a, try identifier(try lexer.expect()));
            }
        },
        .literal, .other => {},
    };
    if (depth != 0) return error.Unclear;
}

// import "path" [as Name]; import * as Name from "path";
// import {Name [as Name], ...} from "path";
fn directive(lexer: *Lexer) error{Unclear}!String {
    const first = try lexer.expect();
    if (first == .literal) {
        const end = try lexer.expect();
        if (isWord(end, "as")) {
            _ = try identifier(try lexer.expect());
            if (!isSymbol(try lexer.expect(), ';')) return error.Unclear;
        } else if (!isSymbol(end, ';')) return error.Unclear;
        return filename(first);
    }
    if (isSymbol(first, '*')) {
        if (!isWord(try lexer.expect(), "as")) return error.Unclear;
        _ = try identifier(try lexer.expect());
    } else if (isSymbol(first, '{')) {
        while (true) {
            _ = try identifier(try lexer.expect());
            var separator = try lexer.expect();
            if (isWord(separator, "as")) {
                _ = try identifier(try lexer.expect());
                separator = try lexer.expect();
            }
            if (isSymbol(separator, '}')) break;
            if (!isSymbol(separator, ',')) return error.Unclear;
        }
    } else return error.Unclear;
    if (!isWord(try lexer.expect(), "from")) return error.Unclear;
    const file = try lexer.expect();
    if (!isSymbol(try lexer.expect(), ';')) return error.Unclear;
    return filename(file);
}

fn filename(token: Token) error{Unclear}!String {
    // solc unescapes the literal. Real paths have no reason to need that.
    if (token != .literal or token.literal.len == 0 or std.mem.findAny(u8, token.literal, "\\\x00") != null) return error.Unclear;
    return token.literal;
}

fn identifier(token: Token) error{Unclear}!String {
    return if (token == .word) token.word else error.Unclear;
}

fn isWord(token: Token, word: String) bool {
    return token == .word and std.mem.eql(u8, token.word, word);
}

fn isSymbol(token: Token, symbol: u8) bool {
    return token == .symbol and token.symbol == symbol;
}

const Token = union(enum) {
    word: String,
    /// The bytes between the quotes, escapes included.
    literal: String,
    symbol: u8,
    /// A number, including any letters and digits joined to it.
    other,
};

const Lexer = struct {
    text: String,
    at: usize = 0,

    fn expect(self: *Lexer) error{Unclear}!Token {
        return try self.next() orelse error.Unclear;
    }

    fn next(self: *Lexer) error{Unclear}!?Token {
        while (self.at < self.text.len) {
            const c = self.text[self.at];
            switch (c) {
                ' ', '\t', '\r', '\n' => self.at += 1,
                '/' => if (self.follows("//")) try self.line() else if (self.follows("/*")) {
                    const end = std.mem.findPos(u8, self.text, self.at + 2, "*/") orelse return error.Unclear;
                    self.at = end + 2;
                } else return self.single(),
                '"', '\'' => return try self.quoted(c),
                'a'...'z', 'A'...'Z', '_', '$' => return .{ .word = self.run() },
                '0'...'9' => {
                    _ = self.run();
                    return .other;
                },
                '!', '#', '%', '&', '('...'.', ':'...'@', '['...'^', '`', '{'...'~' => return self.single(),
                // Only comments and literals can hold any other byte.
                else => return error.Unclear,
            }
        }
        return null;
    }

    fn follows(self: Lexer, prefix: String) bool {
        return std.mem.startsWith(u8, self.text[self.at..], prefix);
    }

    fn single(self: *Lexer) Token {
        defer self.at += 1;
        return .{ .symbol = self.text[self.at] };
    }

    fn run(self: *Lexer) String {
        const start = self.at;
        while (self.at < self.text.len) : (self.at += 1) switch (self.text[self.at]) {
            'a'...'z', 'A'...'Z', '_', '$', '0'...'9' => {},
            else => break,
        };
        return self.text[start..self.at];
    }

    fn line(self: *Lexer) error{Unclear}!void {
        while (self.at < self.text.len and self.text[self.at] != '\n') : (self.at += 1) try self.checkBreak();
    }

    // Recent releases also end a line at these characters. Older ones do not.
    fn checkBreak(self: Lexer) error{Unclear}!void {
        switch (self.text[self.at]) {
            '\r' => if (!self.follows("\r\n")) return error.Unclear,
            0x0b, 0x0c => return error.Unclear,
            0xe2 => if (self.follows("\u{2028}") or self.follows("\u{2029}")) return error.Unclear,
            else => {},
        }
    }

    fn quoted(self: *Lexer, quote: u8) error{Unclear}!Token {
        const start = self.at + 1;
        self.at = start;
        while (self.at < self.text.len) : (self.at += 1) {
            const c = self.text[self.at];
            if (c == quote) {
                defer self.at += 1;
                return .{ .literal = self.text[start..self.at] };
            }
            if (c == '\n' or c == '\r') return error.Unclear;
            try self.checkBreak();
            // The escaped byte cannot end the literal. A line break still can.
            if (c == '\\' and self.at + 1 < self.text.len and (self.text[self.at + 1] == quote or self.text[self.at + 1] == '\\')) self.at += 1;
        }
        return error.Unclear;
    }
};

fn expectUnit(text: String, imports: []const String, declarations: []const String) !void {
    const t = std.testing;
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    const unit = try scan(arena.allocator(), text) orelse return error.TestUnexpectedResult;
    try t.expectEqualDeep(imports, unit.imports);
    try t.expectEqualDeep(declarations, unit.declarations);
}

test "imports are read in every form and never from comments, literals or bodies" {
    try expectUnit(
        \\// SPDX-License-Identifier: MIT
        \\pragma solidity >=0.4.11 <0.9.0; pragma experimental "v0.5.0"; pragma abicoder v2;
        \\import "./A.sol"; import './B.sol' as B; import * as C from "c/C.sol";
        \\import {D, E as F, G} from "@d/D.sol"; import{/* x */H}from"H.sol";
        \\/* import "no.sol"; contract No {} */ // import "no.sol";
        \\string constant note = "import \"no.sol\"; { \\"; bytes constant raw = hex"00"; string constant u = unicode"é {";
        \\function free(uint a) pure returns (uint) { return a / 2 /* } */; }
        \\struct S { uint x; } using {free} for uint;
        \\abstract contract One is A { string s = '} contract No {'; function f() public { /* } */ assembly { let import_ := 1 } } }
        \\interface Two { function import1() external; }
        \\library $Three_3 { } contract Four layout at 0x1234 is A {}
    , &.{ "./A.sol", "./B.sol", "c/C.sol", "@d/D.sol", "H.sol" }, &.{ "One", "Two", "$Three_3", "Four" });
    try expectUnit("", &.{}, &.{});
    try expectUnit("contract A {}//", &.{}, &.{"A"});
}

test "text that solc rejects, or that releases read differently, is declined" {
    const t = std.testing;
    var arena: std.heap.ArenaAllocator = .init(t.allocator);
    defer arena.deinit();
    for ([_]String{
        "import",                       "import \"a\"",                      "import \"a\" \"b\";",
        "import \"\";",                 "import \"a\\x2esol\";",             "import A from \"a\";",
        "import {} from \"a\";",        "import {A,} from \"a\";",           "import * from \"a\";",
        "import {A} \"a\";",            "import unicode\"a\";",              "contract A {",
        "contract A }",                 "contract {}",                       "/* open",
        "string constant a = \"open",   "string constant a = \"x\ny\";",     "// a\rimport \"b\";\n",
        "// a\u{2028}import \"b\";\n",  "string constant a = \"\u{2029}\";", "contract \u{e9} {}",
        "// a\x0bimport \"b\";\n",      "pragma solidity ^0.8.0",            "library \"L\" {}",
        "string constant a = \"open\\",
    }) |text| {
        if (try scan(arena.allocator(), text) != null) {
            std.debug.print("accepted {s}\n", .{text});
            return error.TestUnexpectedResult;
        }
    }
}

test "every allocation failure in the scanner is reported" {
    try std.testing.checkAllAllocationFailures(std.testing.allocator, struct {
        fn run(gpa: Allocator) !void {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const unit = (try scan(arena.allocator(), "import \"a\"; import \"b\"; contract C {} contract D {}")).?;
            try std.testing.expectEqual(2, unit.imports.len);
        }
    }.run, .{});
}

// Compose sources from pieces whose meaning is known, then compare. The
// decoys put directives and braces where solc never looks for them.
test "fuzz import scanner against composed sources and arbitrary bytes" {
    try std.testing.fuzz({}, struct {
        const decoys = [_]String{
            "// import \"no\"; {\n",         "/* contract No { import 'no'; */",             "string constant s = \"import 'no'; }\";\n",
            "string constant q = '\\'{';\n", "pragma solidity ^0.8.0;\n",                    " \t\r\n",
            "/**/",                          "function f() pure { \"}\"; /* { */ '\\\\'; }", "enum E { import_, contract_ }",
        };
        const real = [_]struct { String, ?String, ?String }{
            .{ "import \"./a.sol\";", "./a.sol", null },
            .{ "import 'b' as B;", "b", null },
            .{ "import*as C from\"c\";", "c", null },
            .{ "import {D, E as F} from \"d/d.sol\";", "d/d.sol", null },
            .{ "contract G { string x = \"}\"; }", null, "G" },
            .{ "library H { function f() internal { { } } }", null, "H" },
            .{ "abstract contract I is G /* { */ { }", null, "I" },
        };
        fn run(_: void, smith: *std.testing.Smith) !void {
            const t = std.testing;
            var arena: std.heap.ArenaAllocator = .init(t.allocator);
            defer arena.deinit();
            const a = arena.allocator();
            var bytes: [48]u8 = undefined;
            const input = bytes[0..smith.sliceWithHash(&bytes, 0x1a907)];
            if (try scan(a, input)) |unit| {
                // Answers are parts of the source, never invented text.
                for (unit.imports) |name| try t.expect(std.mem.find(u8, input, name) != null);
            }
            var text: std.ArrayList(u8) = .empty;
            var imports: std.ArrayList(String) = .empty;
            var declarations: std.ArrayList(String) = .empty;
            for (input) |op| {
                try text.appendSlice(a, decoys[op % decoys.len]);
                const piece = real[(op / decoys.len) % real.len];
                try text.appendSlice(a, piece[0]);
                if (piece[1]) |name| try imports.append(a, name);
                if (piece[2]) |name| try declarations.append(a, name);
            }
            const unit = (try scan(a, text.items)).?;
            try t.expectEqualDeep(@as([]const String, imports.items), unit.imports);
            try t.expectEqualDeep(@as([]const String, declarations.items), unit.declarations);
        }
    }.run, .{ .corpus = &.{ "import \"a\";", "\x00\x09\x12\x1b\x24\x2d\x36", "/*\"*/contract A{}", "'\\'\\\\'" } });
}

/**
 * What an answer says about what it did not bind: a call it could not follow, one it took for a library's, a type
 * that only describes a shape. A list that looks whole and is not makes an agent break the rest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { rippleModel, checkModel } from '../src/viz/model.mjs';
import { toMermaid } from '../src/viz/mermaid.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

const text = (lines) => [].concat(lines).join('\n') + '\n';
async function withRepo(files, fn) {
    const root = makeRepo(Object.fromEntries(Object.entries(files).map(([p, l]) => [p, text(l)])));
    const run = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
    const intel = new CodeIntel({ root });
    await intel.open();
    const write = (p, l) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), text(l)); };
    try { return await fn({ intel, root, run, write, ask: (tool, args) => callTool(intel, tool, args, { cli: true }) }); }
    finally { intel.close(); rmrf(root); }
}

test('Go: a call the index cannot follow, in a file that imports the package, may be one', () => withRepo({
    'go.mod': ['module ex.com/m', '', 'go 1.22'],
    'store/store.go': ['package store', '', 'type DB struct{ n int }', '', 'func (d *DB) Flush() int { return d.n }', '', 'var Any = map[string]any{}'],
    'main.go': ['package main', '', 'import "ex.com/m/store"', '', 'func main() {', '\tx := store.Any["a"]', '\t_ = x.(interface{ Flush() int }).Flush()', '\ty := pick(store.Any)', '\ty.Flush()', '\t(&store.DB{}).Flush()', '}'],
    'far/far.go': ['package far', '', 'func f() { q := g(); q.Flush() }'],
}, async ({ ask }) => {
    const refs = await ask('find_references', { symbol: 'DB.Flush' });
    assert.doesNotMatch(refs, /none is likely/, refs);
    assert.match(refs, /Possibly missed[\s\S]*main\.go:9/, refs);
    const ren = await ask('rename_symbol', { symbol: 'DB.Flush', new_name: 'Sync' });
    assert.match(ren, /not edited[\s\S]*main\.go:9/, ren);
}));

test('calls taken for a library\'s are counted and shown, not hidden under "Complete"', () => withRepo({
    'a.py': ['class Session:', '    def commit(self):', '        pass', '', 'def direct():', '    Session().commit()'],
    'b.py': ['import sqlite3', 'from a import Session', '', 'def one(db: sqlite3.Connection):', '    db.commit()'],
}, async ({ ask }) => {
    const refs = await ask('find_references', { symbol: 'Session.commit' });
    assert.match(refs, /outside the repository \(1: b\.py:5 `db\.commit`\)/, refs);
}));

test('no use bound, and calls taken for a library\'s: they are named', () => withRepo({
    'a.py': ['class Session:', '    def commit(self):', '        pass'],
    'b.py': ['import sqlite3', 'from a import Session', '', 'def one(db: sqlite3.Connection):', '    db.commit()'],
}, async ({ ask }) => {
    const refs = await ask('find_references', { symbol: 'Session.commit' });
    assert.match(refs, /b\.py:5/, refs);
    assert.match(refs, /outside the repository/, refs);
}));

test('a type that only describes a shape: the uses through it are not to be left out', async () => {
    await withRepo({
        'a.py': ['from typing import Protocol', '', 'class Priced(Protocol):', '    def cost(self) -> int: ...', '', 'class Cart:', '    def cost(self) -> int:', '        return 1', '', 'def total(p: Priced):', '    return p.cost()', '', 'total(Cart())'],
    }, async ({ ask }) => {
        const refs = await ask('find_references', { symbol: 'Cart.cost' });
        assert.doesNotMatch(refs, /leave them out/, refs);
        assert.match(refs, /Priced\.cost[\s\S]*a\.py:11/, refs);
        const ren = await ask('rename_symbol', { symbol: 'Cart.cost', new_name: 'price' });
        assert.match(ren, /not edited[\s\S]*Priced/, ren);
    });
    await withRepo({
        'a.ts': ['export interface Plug { start(): void }', 'export interface Big { start(): void; stop(): void }', 'export const p3: Plug = { start() {} };', 'export function run(p: Plug) { p.start(); }', 'export function big(b: Big) { b.start(); }'],
    }, async ({ ask }) => {
        const refs = await ask('find_references', { symbol: 'a.ts:3' });
        const got = await ask('find_references', { symbol: 'p3.start' });
        assert.match(got, /Plug\.start[\s\S]*a\.ts:4/, got + refs);
        assert.match(got, /leave them out:\n\s+1 → Big\.start/, got);
    });
});

test('a field with some uses bound: the reads that were not are said too', () => withRepo({
    'a.ts': ['export class Square { side = 3; }', 'export function f(q: Square) { return q.side; }', 'export function g(m: any) { const q: Square | null = null; return m.pick().side; }'],
    'z.ts': ['export const other = (m: any) => m.pick().side;'],
}, async ({ ask }) => {
    const refs = await ask('find_references', { symbol: 'Square.side' });
    assert.match(refs, /not bound[\s\S]*a\.ts:3/, refs);
    assert.doesNotMatch(refs, /z\.ts/, refs);
}));

test('extension functions are called on what they extend', async () => {
    await withRepo({
        'a.kt': ['package a', 'fun String.slug(): String = this', 'fun List<Int>.total(): Int = 0', 'fun use(name: String, xs: List<Int>) { name.slug(); xs.total() }'],
    }, async ({ ask }) => {
        assert.match(await ask('find_references', { symbol: 'slug' }), /— 1 in 1 file/);
        assert.match(await ask('find_references', { symbol: 'total' }), /— 1 in 1 file/);
    });
    await withRepo({
        'X.cs': ['static class X { public static string Slug(this string s) { return s; } }', 'class U { string M(string name) { return name.Slug(); } }'],
    }, async ({ ask }) => assert.match(await ask('find_references', { symbol: 'X.Slug' }), /— 1 in 1 file/));
});

test('Rust: what a map hands out', () => withRepo({
    'Cargo.toml': ['[package]', 'name = "k"'],
    'src/lib.rs': ['use std::collections::HashMap;', 'pub struct Conn { n: u32 }', 'impl Conn { pub fn touch(&mut self) { self.n += 1; } }',
        'pub struct Pool { conns: HashMap<u32, Conn>, list: Vec<Conn> }', 'impl Pool {', '    pub fn a(&mut self, k: u32) {',
        '        if let Some(c) = self.conns.get_mut(&k) { c.touch(); }', '        self.conns.entry(k).or_insert(Conn { n: 0 }).touch();',
        '        self.conns.entry(k).or_insert_with(|| Conn { n: 0 }).touch();', '        self.list.get_mut(0).unwrap().touch();', '        for c in self.conns.values_mut() { c.touch(); }', '    }', '}'],
}, async ({ ask }) => {
    const refs = await ask('find_references', { symbol: 'Conn.touch' });
    assert.match(refs, /— 5 in 1 file/, refs);
}));

const keep = [...Array(8)].map((_, i) => `export const k${i} = ${i};`);
test('check_changes: a file moved and changed at once', () => withRepo({
    'a.ts': ['export function f(a: number) { return a; }', 'export function g(a: number) { return a; }', 'export function h(a: number) { return a; }', ...keep],
    'b.ts': ["import { f, g, h } from './a';", 'f(1);', 'g(1);', 'h(1);'],
    'd.ts': ["import { h } from './a';", 'h(2);'],
}, async ({ ask, run, write }) => {
    run('mv', 'a.ts', 'c.ts');
    write('c.ts', ['export function f(a: number) { return a; }', 'export function gg(a: number) { return a; }', 'export function h(a: number, b: number) { return a; }', ...keep]);
    write('b.ts', ["import { f, g, h } from './c';", 'f(1);', 'g(1);', 'h(1);']);
    write('d.ts', ["import { h } from './c';", 'h(2);']);
    const r = await ask('check_changes', {});
    assert.match(r, /\bg\b[\s\S]*b\.ts:3/, r);
    assert.match(r, /no longer fit[\s\S]*d\.ts:2/, r);
}));

test('check_changes: a name no longer exported, a default export taken away', () => withRepo({
    'a.ts': ['export function d() { return 1; }', 'export default function e() { return 2; }', 'export const keep = 1;'],
    'b.ts': ["import dd, { d, keep } from './a';", 'd(); dd(); keep;'],
    'k/a.kt': ['package a', 'fun load(): Int = 1', 'fun other(): Int = 1'],
    'k/b.kt': ['package b', 'import a.load', 'fun g() { }'],
}, async ({ ask, write }) => {
    write('a.ts', ['function d() { return 1; }', 'd();', 'export const keep = 1;']);
    write('k/a.kt', ['package a', 'fun other(): Int = 1']);
    const r = await ask('check_changes', {});
    assert.match(r, /\bd\b[^\n]*no longer exported[\s\S]*b\.ts:1/, r);
    assert.match(r, /default[^\n]*\n[\s\S]*b\.ts:1/, r);
    assert.match(r, /load[\s\S]*k\/b\.kt:2/, r);
    assert.doesNotMatch(r, /keep/, r);
}));

test('check_changes: a name the file still brings in is not lost, also when it comes from outside', () => withRepo({
    'Cargo.toml': ['[package]', 'name = "x"', 'version = "0.1.0"'],
    'src/lib.rs': ['mod ser;', 'mod io;'],
    'src/io.rs': ['pub use self::imp::{Bytes, Error, Write};', 'use std::io as imp;'],
    'src/ser.rs': ['use core::fmt::{self, Display};', 'use crate::io::{Bytes, Error};', 'pub fn text(v: u32) -> u32 { v }', 'pub fn put<T: Display>(v: &T) -> Option<Error> {', '    use self::fmt::Write;', '    None', '}'],
}, async ({ ask, write }) => {
    write('src/ser.rs', ['use core::fmt::{self, Display};', 'use crate::io::{Bytes, Error};', 'pub fn text(v: u32) -> u32 { v + 1 }', 'pub fn put<T: Display>(v: &T) -> Option<Error> {', '    use self::fmt::Write;', '    None', '}']);
    write('src/io.rs', ['pub use self::imp::{Error, Write};', 'use std::io as imp;']);
    const r = await ask('check_changes', {});
    assert.doesNotMatch(r, /Write|Error of/, r);
    assert.match(r, /Bytes of src\/io\.rs is no longer exported[\s\S]*src\/ser\.rs:2/, r); // (this one is gone)
}));

for (const [what, before, after] of [
    ['a re-export pointed at a file without the name', { 'x.ts': ['export const load = (a: number) => a;'], 'y.ts': ['export const other = 1;'], 'a.ts': ["export { load } from './x';"], 'u.ts': ["import { load } from './a';", 'export const v = load(1);'] }, { 'a.ts': ["export { load } from './y';"] }],
    ['a re-export pointed at no file', { 'x.ts': ['export const load = (a: number) => a;'], 'a.ts': ["export { load } from './x';"], 'u.ts': ["import { load } from './a';", 'export const v = load(1);'] }, { 'a.ts': ["export { load } from './nope';"] }],
    ['an import from a module without the name', { 'p/__init__.py': [''], 'p/x.py': ['def load(a):', '    return a'], 'p/y.py': ['def other(a):', '    return a'], 'p/a.py': ['from .x import load'], 'p/u.py': ['from .a import load', 'print(load(2))'] }, { 'p/a.py': ['from .y import load'] }],
    ['an import moved into a function', { 'p/__init__.py': [''], 'p/x.py': ['def load(a):', '    return a'], 'p/a.py': ['from .x import load', 'def g():', '    return load(1)'], 'p/u.py': ['from .a import load', 'print(load(2))'] }, { 'p/a.py': ['def g():', '    from .x import load', '    return load(1)'] }],
    ['an outside import moved into a function', { 'p/__init__.py': [''], 'p/a.py': ['from json import load', 'def g():', '    return load(1)'], 'p/u.py': ['from .a import load', 'print(load(2))'] }, { 'p/a.py': ['def g():', '    from json import load', '    return load(1)'] }],
    ['a pub use made private', { 'Cargo.toml': ['[package]', 'name = "x"', 'version = "0.1.0"'], 'src/lib.rs': ['mod b;', 'mod c;'], 'src/b.rs': ['pub use std::fmt::Load;', 'pub fn g() -> u32 { 1 }'], 'src/c.rs': ['use crate::b::Load;', 'pub fn h<T: Load>(t: T) -> u32 { 1 }'] }, { 'src/b.rs': ['use std::fmt::Load;', 'pub fn g() -> u32 { 1 }'] }],
]) test(`check_changes: a name is lost also when an import still carries it: ${what}`, () => withRepo(before, async ({ ask, write }) => {
    for (const [f, lines] of Object.entries(after)) write(f, lines);
    assert.match(await ask('check_changes', {}), /load .*no longer exported/i);
}));

test('check_changes: every signature that changed is looked at', () => {
    const names = [...Array(20)].map((_, i) => `f${i}`);
    return withRepo({ 'a.ts': names.map(n => `export function ${n}(a: number) { return a; }`), ...Object.fromEntries(names.map(n => [`u${n}.ts`, [`import { ${n} } from './a';`, `export const g = () => ${n}(1);`]])) }, async ({ ask, write }) => {
        write('a.ts', names.map(n => `export function ${n}(a: string) { return a; }`));
        const r = await ask('check_changes', {});
        assert.match(r, /so did 16 more/, r);
    });
});

test('change_impact: a definition taken away, module-level uses, a path that is not there', () => withRepo({
    'a.ts': ['export function f() { return 1; }', 'export function g() { return 1; }'],
    'b.ts': ["import { f, g } from './a';", 'f();', 'g();', 'g();'],
}, async ({ ask, write }) => {
    const sites = await ask('change_impact', { symbols: ['g'] });
    assert.doesNotMatch(sites, /\b0 sites|low \(0 direct/, sites);
    assert.match(await ask('change_impact', { files: ['nowhere.ts', 'a.ts'] }), /nowhere\.ts[^\n]*not/);
    write('a.ts', ['export function g() { return 1; }']);
    const r = await ask('change_impact', { diff: true });
    assert.doesNotMatch(r, /Nothing to analyse/, r);
    assert.match(r, /check[\s\S]*\bf \(a\.ts\)[^\n]*b\.ts:2/, r);
}));

test('a count that is not whole says so: the call sites of explore, the fields an outline leaves out', () => withRepo({
    'hot.ts': 'export function hot(n: number) { return n; }\n',
    'use.ts': "import { hot } from './hot';\n" + [...Array(95)].map((_, i) => `export function u${i}() {\n  hot(1);\n  return hot(${i});\n}\n`).join(''),
    'A.java': 'package x;\nclass A { int a; static class B { int c; } }\n',
}, async ({ intel }) => {
    const r = await callTool(intel, 'explore', { query: 'hot' });
    assert.match(r, /called by \(95 callers, at least 1\d\d call sites\)/, r);
    assert.match(await callTool(intel, 'outline', { path: 'A.java' }), /\(1 field of nested types not listed\)/);
}));

test('a name in code the parser gave up on is not answered with a bare "no symbol"', () => withRepo({
    'ok.js': 'export const a = 1;\n',
    'bad.js': 'export function readable() { return 1; }\nclass { ((( function lostName( {{{ [[[ ;\n',
}, async ({ intel }) => {
    assert.match(await callTool(intel, 'find_references', { symbol: 'lostName' }), /could not read, so it may be defined there: bad\.js:\d/);
}));

test('a deleted file with a class does not break the next question', async () => {
    const root = makeRepo({ 'a.js': '// one\n// two\n// three\nexport class Box { open() { return 1; } }\n', 'c.js': 'export function other() { return 1; }\n' });
    const intel = new CodeIntel({ root });
    try {
        await intel.open();
        fs.unlinkSync(path.join(root, 'a.js'));
        assert.match(await callTool(intel, 'find_references', { symbol: 'nothere' }), /No symbol named/);
    } finally { intel.close(); rmrf(root); }
});

test('check_changes: a file too big to read is named, not passed over', () => withRepo({
    'a.ts': 'export function f() {}\n', 'b.ts': "import { f } from './a';\nf();\n",
}, async ({ intel, root }) => {
    fs.writeFileSync(path.join(root, 'a.ts'), 'export function g() {}\n' + '// long\n'.repeat(400_000));
    assert.match(await callTool(intel, 'check_changes', {}), /not checked: a\.ts was not read/);
}));

test('the charts: every definition looked at, all the tests counted, names escaped once', () => withRepo({
    'a.js': [...Array(20)].map((_, i) => `export class C${i} { go${i}() {} }\n`).join(''),
    'other.js': 'export class D { go15() {} }\n',
    'use.js': "import * as a from './a.js';\nexport function run(x) { x.go15(); return a.C15; }\n",
    ...Object.fromEntries([...Array(45)].map((_, i) => [`t${i}.test.js`, "import { C0 } from './a.js';\nnew C0().go0();\n"])),
}, async ({ intel, root }) => {
    const m = await rippleModel(intel, null, 3, { files: ['a.js'] });
    assert.ok(m.blind.some(b => /go15/.test(b.qname)), JSON.stringify(m.blind));
    fs.writeFileSync(path.join(root, 'a.js'), fs.readFileSync(path.join(root, 'a.js'), 'utf8').replace('go0() {}', 'go0() { return 1; }'));
    await intel.ix.syncPaths(['a.js']);
    const c = await checkModel(intel);
    assert.equal(c.testsTotal, 45);
    assert.equal(c.tests.length, 40);
    assert.match(toMermaid(c), /45 test files/);
    assert.doesNotMatch(toMermaid({ ...c, base: 'a#b;c' }), /#35;\d+;|#59;35/);
}));

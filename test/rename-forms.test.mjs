/**
 * rename_symbol in the forms a name is written in: the key and the value of a shorthand, the import lines of every
 * language, constructors, names a file gives an import itself. What it writes has to run as before; what it cannot
 * write, it lists.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

/** Rename in a repository of these files and compare the ones named in `after` (an array of lines each); returns the answer. */
async function renamed(files, symbol, newName, after, { applied = true } = {}) {
    const src = Object.fromEntries(Object.entries(files).map(([p, l]) => [p, [].concat(l).join('\n') + '\n']));
    const root = makeRepo(src);
    const intel = new CodeIntel({ root });
    await intel.open();
    try {
        const text = await callTool(intel, 'rename_symbol', { symbol, new_name: newName, apply: true }, { cli: true });
        assert.equal(/^Renamed /.test(text), applied, text);
        for (const p of Object.keys(src)) {
            assert.equal(fs.readFileSync(path.join(root, p), 'utf8'), after[p] ? [].concat(after[p]).join('\n') + '\n' : src[p], `${p}\n${text}`);
        }
        return text;
    } finally { intel.close(); rmrf(root); }
}

test('a field in a shorthand: the key changes, the local keeps its name', async () => {
    await renamed({
        'a.ts': ['export class Square { side = 3; label = "x"; }',
            'export function area(q: Square) {', '  const { side } = q;', '  return side * side;', '}',
            'export function per({ side = 2, label }: Square) { return side * 4 + label; }',
            'export function build(side: number): Square { return { side, label: "b" }; }',
            'export function other(q: Square) { const { side: s } = q; return s; }'],
        'b.tsx': ['interface Props { title: string }', 'export const T = ({ title }: Props) => <b>{title}</b>;'],
    }, 'Square.side', 'edge', {
        'a.ts': ['export class Square { edge = 3; label = "x"; }',
            'export function area(q: Square) {', '  const { edge: side } = q;', '  return side * side;', '}',
            'export function per({ edge: side = 2, label }: Square) { return side * 4 + label; }',
            'export function build(side: number): Square { return { edge: side, label: "b" }; }',
            'export function other(q: Square) { const { edge: s } = q; return s; }'],
    });
    await renamed({
        'Cargo.toml': ['[package]', 'name = "k"'],
        'src/lib.rs': ['pub struct Sq { pub side: u32, pub n: u32 }',
            'impl Sq { pub fn new(side: u32) -> Self { Sq { side, n: 1 } } }',
            'pub fn a(s: Sq) -> u32 { let Sq { side, n } = s; side + n }',
            'pub fn b(s: &mut Sq) { let Sq { ref mut side, .. } = s; *side = 2; }',
            'pub fn c(s: &Sq) -> u32 { s.side }'],
    }, 'Sq.side', 'edge', {
        'src/lib.rs': ['pub struct Sq { pub edge: u32, pub n: u32 }',
            'impl Sq { pub fn new(side: u32) -> Self { Sq { edge: side, n: 1 } } }',
            'pub fn a(s: Sq) -> u32 { let Sq { edge: side, n } = s; side + n }',
            'pub fn b(s: &mut Sq) { let Sq { edge: ref mut side, .. } = s; *side = 2; }',
            'pub fn c(s: &Sq) -> u32 { s.edge }'],
    });
});

test('a function handed out under a key: the key stays, and so do the uses through it', async () => {
    const text = await renamed({
        'width.ts': ['export const width = (() => {', '  const calculate = (s: string) => s.length;', '  calculate("x");', '  return { calculate };', '})();'],
        'use.ts': ['import { width } from "./width";', 'export const n = width.calculate("a");'],
    }, 'width.calculate', 'calc', {
        'width.ts': ['export const width = (() => {', '  const calc = (s: string) => s.length;', '  calc("x");', '  return { calculate: calc };', '})();'],
    });
    assert.match(text, /use\.ts:2\s+.*key/, text);
});

test('an importer that names the default export itself keeps its name', async () => {
    const text = await renamed({
        'Plain.tsx': ['const Plain = () => <i />;', 'export default Plain;'],
        'app.tsx': ['import Plain from "./Plain";', 'export const App = () => <div><Plain /></div>;'],
        'other.tsx': ['import P from "./Plain";', 'export const O = () => <P />;'],
    }, 'Plain.tsx:Plain', 'Pl', { 'Plain.tsx': ['const Pl = () => <i />;', 'export default Pl;'] });
    assert.doesNotMatch(text, /not edited/, text);
    await renamed({
        'fmt.ts': ['export default function load(p: string) { return p; }'],
        'use.ts': ['import grab from "./fmt";', 'grab("1");'],
    }, 'load', 'fetchIt', { 'fmt.ts': ['export default function fetchIt(p: string) { return p; }'] });
});

test('another name given on the way (a barrel, an __init__) is no use of the old one', async () => {
    await renamed({
        'button.ts': ['export function make(l: string) { return l; }'],
        'index.ts': ['export { make as makeButton } from "./button";'],
        'use.ts': ['import { makeButton } from "./index";', 'makeButton("x");'],
    }, 'make', 'build', { 'button.ts': ['export function build(l: string) { return l; }'], 'index.ts': ['export { build as makeButton } from "./button";'] });
    await renamed({
        'pkg/__init__.py': ['from .core import start as begin'],
        'pkg/core.py': ['def start():', '    pass'],
        'use.py': ['from pkg import begin', 'begin()'],
    }, 'start', 'launch', { 'pkg/__init__.py': ['from .core import launch as begin'], 'pkg/core.py': ['def launch():', '    pass'] });
});

test('CommonJS: the property a function is handed out by changes with it', async () => {
    await renamed({
        'fmt.js': ['function load(p) { return p; }', 'exports.load = load;'],
        'use.js': ['const f = require("./fmt");', 'f.load(1);'],
        'use2.js': ['const { load } = require("./fmt");', 'load(2);'],
    }, 'fmt.js:load', 'fetchIt', {
        'fmt.js': ['function fetchIt(p) { return p; }', 'exports.fetchIt = fetchIt;'],
        'use.js': ['const f = require("./fmt");', 'f.fetchIt(1);'],
        'use2.js': ['const { fetchIt } = require("./fmt");', 'fetchIt(2);'],
    });
    await renamed({
        'fmt.js': ['module.exports = { load() { return 1; } };'],
        'use.js': ['const { load } = require("./fmt");', 'load();'],
    }, 'fmt.js:load', 'fetchIt', { 'fmt.js': ['module.exports = { fetchIt() { return 1; } };'], 'use.js': ['const { fetchIt } = require("./fmt");', 'fetchIt();'] });
    // a local that takes its value from the export keeps its name: the property it reads is what changes
    const text = await renamed({
        'fmt.js': ['function load(p) { return p; }', 'module.exports = { load };'],
        'use.js': ['function g() {', '  const load = require("./fmt").load;', '  return load("z");', '}'],
    }, 'fmt.js:load', 'fetchIt', { 'fmt.js': ['function fetchIt(p) { return p; }', 'module.exports = { fetchIt };'] });
    assert.match(text, /use\.js:2/, text);
});

test('the import lines of PHP, Kotlin, Scala, Java and Rust', async () => {
    await renamed({
        'src/User.php': ['<?php', 'namespace App\\Model;', 'class User { public $go; function go() {} }'],
        'src/Svc.php': ['<?php', 'namespace App;', 'use App\\Model\\User;', 'class Svc { function go(User $u) { return new User(); } }'],
    }, 'User', 'Account', {
        'src/User.php': ['<?php', 'namespace App\\Model;', 'class Account { public $go; function go() {} }'],
        'src/Svc.php': ['<?php', 'namespace App;', 'use App\\Model\\Account;', 'class Svc { function go(Account $u) { return new Account(); } }'],
    });
    await renamed({
        'k/a.kt': ['package a', 'fun load(): Int = 1'],
        'k/b.kt': ['package b', 'import a.load', 'fun g() { load() }'],
        'k/c.kt': ['package c', 'import a.load as ld', 'fun g() { ld() }'],
    }, 'load', 'fetchIt', {
        'k/a.kt': ['package a', 'fun fetchIt(): Int = 1'],
        'k/b.kt': ['package b', 'import a.fetchIt', 'fun g() { fetchIt() }'],
        'k/c.kt': ['package c', 'import a.fetchIt as ld', 'fun g() { ld() }'],
    });
    await renamed({
        's/A.scala': ['package a', 'class Node', 'object Util { def go() = 1 }'],
        's/B.scala': ['package b', 'import a.{Node, Util}', 'class C { def x(n: Node) = Util.go() }'],
    }, 'Node', 'Vertex', {
        's/A.scala': ['package a', 'class Vertex', 'object Util { def go() = 1 }'],
        's/B.scala': ['package b', 'import a.{Vertex, Util}', 'class C { def x(n: Vertex) = Util.go() }'],
    });
    const java = {
        'p/U.java': ['package p;', 'public class U {', '    public static int max(int a) { return a; }', '    public static class In { }', '}'],
        'q/V.java': ['package q;', 'import static p.U.max;', 'import p.U.In;', 'class V { int f() { In i = new In(); return max(2); } }'],
    };
    await renamed(java, 'U.max', 'top', {
        'p/U.java': [...java['p/U.java']].with(2, '    public static int top(int a) { return a; }'),
        'q/V.java': ['package q;', 'import static p.U.top;', 'import p.U.In;', 'class V { int f() { In i = new In(); return top(2); } }'],
    });
    await renamed(java, 'U.In', 'Out', {
        'p/U.java': [...java['p/U.java']].with(3, '    public static class Out { }'),
        'q/V.java': ['package q;', 'import static p.U.max;', 'import p.U.Out;', 'class V { int f() { Out i = new Out(); return max(2); } }'],
    });
    await renamed({
        'Cargo.toml': ['[package]', 'name = "k"'],
        'src/lib.rs': ['pub mod a;', 'pub use self::a::inner::deep;', 'use a::inner::{other};', 'fn f() { deep(); other(); }'],
        'src/a.rs': ['pub mod inner { pub fn deep() {} pub fn other() {} }'],
    }, 'inner.deep', 'far', {
        'src/lib.rs': ['pub mod a;', 'pub use self::a::inner::far;', 'use a::inner::{other};', 'fn f() { far(); other(); }'],
        'src/a.rs': ['pub mod inner { pub fn far() {} pub fn other() {} }'],
    });
});

test('one name imported for two overloads: the import is listed, not changed under the other', async () => {
    const text = await renamed({
        'p/U.java': ['package p;', 'public class U {', '    public static int max(int a) { return a; }', '    public static int max(int a, int b) { return b; }', '}'],
        'q/V.java': ['package q;', 'import static p.U.max;', 'class V { int f() { return max(2) + max(1, 2); } }'],
    }, 'p/U.java:3', 'top', {
        'p/U.java': ['package p;', 'public class U {', '    public static int top(int a) { return a; }', '    public static int max(int a, int b) { return b; }', '}'],
        'q/V.java': ['package q;', 'import static p.U.max;', 'class V { int f() { return top(2) + max(1, 2); } }'],
    });
    assert.match(text, /not edited[\s\S]*q\/V\.java:2/, text);
});

test('an import of the name that leads to a module not found here is listed', async () => {
    const text = await renamed({
        'src/api.ts': ['export function render() { return 1; }'],
        'src/use.ts': ['import { render } from "@acme/ui-kit";', 'import * as api from "./api";', 'render();', 'api.render();'],
    }, 'render', 'paint', {
        'src/api.ts': ['export function paint() { return 1; }'],
        'src/use.ts': ['import { render } from "@acme/ui-kit";', 'import * as api from "./api";', 'render();', 'api.paint();'],
    });
    assert.match(text, /not edited[\s\S]*src\/use\.ts:1/, text);
    // …and in a file that has nothing else of the definition's
    const alone = await renamed({
        'src/api.ts': ['export function render() { return 1; }'],
        'src/use.ts': ['import { render } from "@acme/ui-kit";', 'render();'],
    }, 'render', 'paint', { 'src/api.ts': ['export function paint() { return 1; }'] });
    assert.match(alone, /not edited[\s\S]*src\/use\.ts:1/, alone);
});

test('a class takes its constructors along', async () => {
    await renamed({ 'p/Main.java': ['package p;', 'public class Main { Node n = new Node(1); }', 'class Node {', '  Node(int v) { }', '}'] }, 'p/Main.java:Node', 'Vertex', {
        'p/Main.java': ['package p;', 'public class Main { Vertex n = new Vertex(1); }', 'class Vertex {', '  Vertex(int v) { }', '}'],
    });
    await renamed({ 'N.cs': ['class Node {', '  public Node(int v) { }', '}', 'class M { Node n = new Node(1); }'] }, 'N.cs:Node', 'Vertex', {
        'N.cs': ['class Vertex {', '  public Vertex(int v) { }', '}', 'class M { Vertex n = new Vertex(1); }'],
    });
    const text = await renamed({
        'node.hpp': ['class Node {', 'public:', '  Node(int v);', '  ~Node();', '  void go();', '};'],
        'node.cpp': ['#include "node.hpp"', 'Node::Node(int v) {}', 'Node::~Node() {}', 'void Node::go() { Node* m = new Node(2); }'],
    }, 'node.hpp:Node', 'Vertex', {
        'node.hpp': ['class Vertex {', 'public:', '  Vertex(int v);', '  ~Vertex();', '  void go();', '};'],
        'node.cpp': ['#include "node.hpp"', 'Vertex::Vertex(int v) {}', 'Vertex::~Vertex() {}', 'void Vertex::go() { Node* m = new Node(2); }'],
    });
    assert.match(text, /not edited[\s\S]*node\.cpp:4/, text); // (a name that comes by an #include is bound less surely)
});

test('Go: a function declared once per platform is one function', async () => {
    await renamed({
        'go.mod': ['module m', '', 'go 1.22'],
        'lib/os_linux.go': ['package lib', '', 'func Home() string { return "l" }'],
        'lib/os_darwin.go': ['package lib', '', 'func Home() string { return "d" }'],
        'main.go': ['package main', '', 'import "m/lib"', '', 'func main() { println(lib.Home()) }'],
    }, 'lib/os_linux.go:Home', 'HomeDir', {
        'lib/os_linux.go': ['package lib', '', 'func HomeDir() string { return "l" }'],
        'lib/os_darwin.go': ['package lib', '', 'func HomeDir() string { return "d" }'],
        'main.go': ['package main', '', 'import "m/lib"', '', 'func main() { println(lib.HomeDir()) }'],
    });
});

test('C: the prototype of a function and what includes it are listed', async () => {
    const text = await renamed({
        'calc.h': ['int calc(int x);'],
        'calc.c': ['#include "calc.h"', 'int calc(int x) { return x; }'],
        'main.c': ['#include "calc.h"', 'int main(void) { return calc(1); }'],
    }, 'calc.c:calc', 'compute', {
        'calc.c': ['#include "calc.h"', 'int compute(int x) { return x; }'],
    });
    assert.match(text, /not edited[\s\S]*calc\.h:1/, text);
    assert.match(text, /not edited[\s\S]*main\.c:2/, text);
});

test('a private member of JavaScript', async () => {
    await renamed({ 'c.ts': ['export class C {', '  #count = 0;', '  inc() { return ++this.#count; }', '}'] }, 'C.#count', '#total', {
        'c.ts': ['export class C {', '  #total = 0;', '  inc() { return ++this.#total; }', '}'],
    });
});

test('a method that a type from outside may require says so', async () => {
    const java = await renamed({ 'R.java': ['class R implements AutoCloseable {', '  @Override', '  public void close() { }', '}'] }, 'R.close', 'shut', {
        'R.java': ['class R implements AutoCloseable {', '  @Override', '  public void shut() { }', '}'],
    });
    assert.match(java, /AutoCloseable/, java);
    const rust = await renamed({ 'Cargo.toml': ['[package]', 'name = "k"'], 'src/lib.rs': ['struct A;', 'impl From<u8> for A { fn from(x: u8) -> A { A } }'] }, 'A.from', 'make', {
        'src/lib.rs': ['struct A;', 'impl From<u8> for A { fn make(x: u8) -> A { A } }'],
    });
    assert.match(rust, /\bFrom\b.*outside|outside.*\bFrom\b/, rust);
    const go = await renamed({ 'go.mod': ['module m'], 'e.go': ['package m', '', 'type E struct{}', '', 'func (e E) Error() string { return "" }'] }, 'E.Error', 'Text', {
        'e.go': ['package m', '', 'type E struct{}', '', 'func (e E) Text() string { return "" }'],
    });
    assert.match(go, /standard library/, go);
});

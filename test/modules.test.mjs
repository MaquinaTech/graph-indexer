/**
 * What a module hands out, and under which name: export lists, default exports, `export *`, a package's `exports`, path
 * aliases, Java's nested imports. A name that leads to the wrong file makes `rename` edit code that means something else.
 * The marks (`//= name`) say what each line uses, see checkUses; what a program really runs was checked with node and javac.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUses } from './helpers.mjs';

test('typescript: a default export under another name is the one the module marks, not the only other thing it exports', (t) => checkUses(t, {
    'src/router.ts': `const router = { get() {} };
export function helper() {}
export default router; //= router
`,
    'src/Card.tsx': `function Card() { return null; }
export const cardStyles = {};
export default Card; //= Card
`,
    'src/two.ts': 'export function one() {}\nexport default function make() {}\n',
    'src/wrapped.tsx': 'const Panel = () => null;\nexport const panelStyles = {};\nexport default memo(Panel); //= Panel\n',
    'src/obj.ts': 'export const only = 1;\nexport default new Map();\n',
    'src/barrel.ts': `export { default as Modal } from './Card';
export { default } from './two';
`,
    'src/use.tsx': `import userRoutes from './router';
import CardX, { cardStyles } from './Card';
import whatever from './two';
import Wrapped from './wrapped';
import store from './obj';
import again, { Modal } from './barrel';
userRoutes.get(); //= router router.get
export const a = <CardX style={cardStyles} />; //= Card cardStyles
whatever(); //= make
export const b = <Wrapped />; //= wrapped
store.only();
export const c = <Modal />; //= Card
again(); //= make
`,
}, { unused: ['helper', 'one', 'only', 'panelStyles'] }));

test('typescript: `export *` hands out what the module exports, not what it keeps or imports', (t) => checkUses(t, {
    'lib/driver.ts': 'export class Client { go() {} }\n',
    'lib/a.ts': `import { Client } from './driver';
function parse(s: string) { return s.trim(); }
export const useA = () => new Client().go() ?? parse('a'); //= lib/driver.ts:Client Client.go lib/a.ts:parse
`,
    'lib/b.ts': 'export function parse(s: string) { return JSON.parse(s); }\nexport function Client() {}\n',
    'lib/index.ts': "export * from './a';\nexport * from './b';\n",
    'app.ts': `import { parse, Client } from './lib';
export const v = parse('{}'); //= lib/b.ts:parse
Client(); //= lib/b.ts:Client
`,
}));

test('typescript: export lists: another name, a name of the file that is taken, over an earlier `export *`, twice from one file', (t) => checkUses(t, {
    'src/impl.ts': `class Impl { go() {} }
interface Raw { id: number }
function impl() {}
function api() {}
export { Impl as Service, impl as api, api as legacy }; //= Impl impl api
export type { Raw as Cooked }; //= Raw
`,
    'src/pick-a.ts': 'export function pick() {}\n',
    'src/pick-b.ts': 'export function pick() {}\n',
    'src/x.ts': 'export function y1() {}\nexport function y2() {}\n',
    'src/index.ts': `import { y2 } from './x';
export * from './pick-a';
export { pick } from './pick-b';
export * from './x';
export { y1 as why } from './x';
export { y2 as why2 }; //= y2
`,
    'src/use.ts': `import { Service, api, legacy, Cooked } from './impl';
import { pick, why, y1, why2 } from './index';
new Service().go(); //= Impl Impl.go
api(); //= impl
legacy(); //= api
export const c: Cooked = { id: 1 }; //= Raw Raw.id
pick(); //= src/pick-b.ts:pick
why(); //= y1
y1(); //= y1
why2(); //= y2
`,
}, { unused: ['src/pick-a.ts:pick'] }));

test('javascript: what module.exports and exports hand out', (t) => checkUses(t, {
    'lib/one.js': 'function compute(a) {}\nfunction side() {}\nmodule.exports = compute; //= compute\nmodule.exports.side = side; //= side\n',
    'lib/list.js': "const { deep } = require('./deep');\nfunction load() {}\nfunction save() {}\nmodule.exports = { load, store: save, deep }; //= load save deep\n",
    'lib/deep.js': 'exports.deep = deep; //= deep\nfunction deep() {}\n',
    'use.js': `const other = require('./lib/one');
const { load, store, deep } = require('./lib/list');
const list = require('./lib/list');
other(1); //= compute
other.side(); //= compute side
load(); //= load
store(); //= save
deep(); //= deep
list.store(); //= save
`,
}));

test('typescript: a workspace package is entered where its `exports` says', (t) => checkUses(t, {
    'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}',
    'packages/ui/package.json': JSON.stringify({ name: '@acme/ui', main: './dist/old.js', exports: {
        '.': { types: './dist/api.d.ts', import: './dist/api.js' }, './button': './src/components/button.ts', './icons/*': { import: './src/icons/*.ts' }, './gone': './dist/nowhere.js' } }),
    'packages/ui/src/api.ts': 'export function render() { return 1; }\n',
    'packages/ui/src/index.ts': 'export function render() { return 2; }\nexport function gone() {}\n',
    'packages/ui/src/components/button.ts': 'export function press() {}\n',
    'packages/ui/src/icons/star.ts': 'export function draw() {}\n',
    'packages/plain/package.json': '{"name":"plain","exports":"./src/main.ts"}',
    'packages/plain/src/main.ts': 'export function start() {}\n',
    'packages/plain/src/index.ts': 'export function start() {}\n',
    'packages/io/package.json': '{"name":"io","exports":{"types":"./build/io.d.ts","import":"./wrapper.mjs","require":"./build/io.js"}}',
    'packages/io/wrapper.mjs': "import io from './build/io.js';\nexport const { Server } = io;\n",
    'packages/io/lib/io.ts': 'export class Server { close() {} }\n',
    'packages/app/io.ts': "import { Server } from 'io';\nnew Server().close(); //= packages/io/lib/io.ts:Server Server.close\n",
    'packages/app/use.ts': `import { render } from '@acme/ui';
import { press } from '@acme/ui/button';
import { draw } from '@acme/ui/icons/star';
import { start } from 'plain';
render(); //= packages/ui/src/api.ts:render
press(); //= press
draw(); //= draw
start(); //= packages/plain/src/main.ts:start
`,
}, { unused: ['packages/ui/src/index.ts:render', 'packages/plain/src/index.ts:start'] }));

test('typescript: of the aliases of a tsconfig, the most specific one; `.jsx` for a `.tsx`; a config extended from a package', (t) => checkUses(t, {
    'tsconfig.json': '{"extends":"@acme/config/base.json"}',
    'config/package.json': '{"name":"@acme/config"}',
    'config/base.json': '{"compilerOptions":{"baseUrl":"..","paths":{"@/*":["src/*"],"@/lib/*":["packages/lib/*"],"@/lib/exact":["src/only.ts"]}}}',
    'src/lib/a.ts': 'export function a() {}\n',
    'packages/lib/a.ts': 'export function a() {}\n',
    'src/only.ts': 'export function exact() {}\n',
    'src/view.tsx': 'export function View() { return null; }\n',
    'src/use.ts': `import { a } from '@/lib/a';
import { exact } from '@/lib/exact';
import { View } from './view.jsx';
a(); //= packages/lib/a.ts:a
exact(); //= exact
View(); //= View
`,
}, { unused: ['src/lib/a.ts:a'] }));

test('typescript: `export declare` exports what it declares', (t) => checkUses(t, {
    'typings.ts': `declare class Hidden { go(): void }
export declare class Collection { find(n: number): string }
export declare const VERSION: string;
export { Hidden as Shown }; //= Hidden
`,
    'use.ts': `import { Collection, VERSION, Shown } from './typings';
export function f(c: Collection, h: Shown) { //= Collection Hidden
    c.find(1); //= Collection.find
    h.go(); //= Hidden.go
    return VERSION; //= VERSION
}
`,
}));

test('typescript: a default export written as an object hands out its members', (t) => checkUses(t, {
    'http.ts': 'export const get = () => 1;\n',
    'api.ts': `import { get } from './http';
const list = () => 1;
function del() {}
export default { list, remove: del, get }; //= list del get
`,
    'use.ts': `import api from './api';
api.list(); //= list
api.remove(); //= del
api.get(); //= get
`,
}, { unused: [] }));

test('rust: a library whose root file has a name of its own', (t) => checkUses(t, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'crates/core/Cargo.toml': '[package]\nname = "acme-core"\n[lib]\nname = "corelib"\npath = "src/root.rs"\n',
    'crates/core/src/root.rs': 'pub mod types;\npub use types::*;\n',
    'crates/core/src/types.rs': 'pub struct Tok;\nimpl Tok { pub fn eat(&self) {} } //= crates/core/src/types.rs:Tok\n',
    'crates/app/Cargo.toml': '[package]\nname = "app"\n',
    'crates/app/src/types.rs': 'pub struct Tok;\nimpl Tok { pub fn eat(&self) {} } //= crates/app/src/types.rs:Tok\n',
    'crates/app/src/lib.rs': `mod types;
use corelib::Tok;
fn g(t: &Tok) { t.eat(); } //= crates/core/src/types.rs:Tok crates/core/src/types.rs:Tok.eat
fn i(t: crate::types::Tok) { t.eat(); } //= crates/app/src/types.rs:Tok crates/app/src/types.rs:Tok.eat
`,
}));

test('rust: a crate that hands on others with `extern crate … as …`', (t) => checkUses(t, {
    'Cargo.toml': '[workspace]\nmembers = ["app", "printer", "all"]\n',
    'app/Cargo.toml': '[package]\nname = "app"\n[dependencies]\nall = { path = "../all" }\n',
    'printer/Cargo.toml': '[package]\nname = "all-printer"\n',
    'all/Cargo.toml': '[package]\nname = "all"\n[dependencies]\nall-printer = { path = "../printer" }\n',
    'printer/src/lib.rs': 'pub enum Kind { Quiet }\npub fn show() {}\n',
    'all/src/lib.rs': 'pub extern crate all_printer as printer;\n',
    'app/src/main.rs': `use all::printer::{self, Kind};
fn main() {
    let k: Option<Kind> = None; //= Kind
    let q = Kind::Quiet; //= Kind Kind.Quiet
    printer::show(); //= show
    all::printer::show(); //= show
}
`,
}));

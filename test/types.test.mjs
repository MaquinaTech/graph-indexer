import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { normalizeType } from '../src/parse/extract.mjs';
import { typescript } from '../src/parse/lang/ecma.mjs';
import { python } from '../src/parse/lang/python.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

test('normalizeType: optional unions, wrappers, collections, qualifiers', () => {
    const n = (t, spec = typescript) => normalizeType(t, spec);
    assert.equal(n('Foo | undefined'), 'Foo');
    assert.equal(n('null | ns.Foo'), 'ns.Foo', 'what is written before a name says which Foo it is');
    assert.equal(n('Foo | Bar'), '|Foo|Bar', 'one of them');
    assert.equal(n('string | Foo'), 'Foo', 'the one that has members of the repository');
    assert.equal(n('Foo | Foo[]'), 'Foo');
    assert.equal(n(`'auto' | 'none' | Foo`), 'Foo', 'a value is no type');
    assert.equal(n(`'auto' | 'none'`), null);
    assert.equal(n('Promise<Foo>'), 'Foo');
    assert.equal(n('Promise<Foo[]>'), 'Foo[]');
    assert.equal(n('ReadonlyArray<Foo>'), 'Foo[]');
    assert.equal(n('Foo[]'), 'Foo[]');
    assert.equal(n('Map<string, Foo>'), 'Foo{}');
    assert.equal(n('Record<string, Foo[]>'), 'Foo[]{}');
    assert.equal(n('Record<string, Foo[][]>'), null, 'two levels at most');
    assert.equal(n('dict[str, Foo]', python), 'Foo{}');
    assert.equal(n('(a: Foo) => Bar'), null);
    assert.equal(n('Optional[Foo]', python), 'Foo');
    assert.equal(n('list[Foo]', python), 'Foo[]');
    assert.equal(n('"Foo"', python), 'Foo');
});

const FILES = {
    'src/logger.ts': `export class Logger {\n  error(msg: string) {}\n  static create(): Logger { return new Logger(); }\n}\n`,
    'src/item.ts': `export class Item {\n  price = 0;\n  total(): number { return this.price; }\n}\n`,
    'src/repo.ts': `import { Item } from './item';\nexport class Repo {\n  items: Item[] = [];\n  async findAll(): Promise<Item[]> { return this.items; }\n  first(): Item | undefined { return this.items[0]; }\n}\n`,
    'src/registry.ts': [
        `import { Item } from './item';`,
        `export class Registry extends Map<string, Item> {}`,
        `export class Store {`,
        `  private readonly items = new Registry();`,
        `  private readonly byId: Map<string, Item> = new Map();`,
        `  run(key: string) {`,
        `    const it = this.items.get(key);`,
        `    it.total();`,                                   // 8: class extending Map<K, V>
        `    this.byId.get(key).total();`,                   // 9: Map<K, V>.get
        `    for (const v of this.byId.values()) v.total();`, // 10: values()
        `  }`,
        `}`,
        ``,
    ].join('\n'),
    'src/service.ts': [
        `import { Logger } from './logger';`,
        `import { Repo } from './repo';`,
        `import { Item } from './item';`,
        `export class Service {`,
        `  private static readonly logger = new Logger();`,
        `  private local?: Logger;`,
        `  constructor(private readonly repo: Repo) {}`,
        `  async run(x: unknown) {`,
        `    Service.logger.error('a');`,             // 9: static field chain
        `    this.local?.error('b');`,                // 10: optional field
        `    (x as Logger).error('c');`,              // 11: cast
        `    const all = await this.repo.findAll();`, // 12
        `    all[0].total();`,                        // 13: element of awaited Promise<Item[]>
        `    for (const it of all) it.total();`,      // 14: for-of
        `    all.forEach(i => i.total());`,           // 15: callback element
        `    this.repo.first()?.total();`,            // 16: call chain with optional result
        `    all.map(v => v);`,                       // 17: array method — never a repo member
        `    const n = 'x'; n.includes('y');`,        // 18: primitive receiver
        `  }`,
        `}`,
        `export function map() {}`,
        `export function includes() {}`,
        ``,
    ].join('\n'),
    // a builder whose methods return a new builder, without a declared return type
    'src/builder.ts': [
        `export class Builder<A = unknown> {`,
        `  constructor(private readonly options: object, parent?: Builder) {}`,
        `  setName(key: string) {`,
        `    const builder = new Builder<A>(this.options, this as any);`,
        `    return builder;`,
        `  }`,
        `  setExtras<E>(extras: E, transform: (d: object, e: E) => object = d => d) {`,
        `    const builder = new Builder<A>(this.options, this as any);`,
        `    return builder;`,
        `  }`,
        `  build(): { ok: boolean } { return { ok: true }; }`,
        `}`,
        `export class PipeBuilder {`,
        `  build() { return 1; }`,
        `}`,
        ``,
    ].join('\n'),
    // `(await x.compile()).createApp()`: a parenthesised await at the head of a chain
    'src/testing.ts': [
        `export class App { init() {} }`,
        `export class TestModule { createApp(): App { return new App(); } }`,
        `export class ModuleBuilder { async compile(): Promise<TestModule> { return new TestModule(); } }`,
        `export class Test { static create(meta: object): ModuleBuilder { return new ModuleBuilder(); } }`,
        `export class Other { init() {} createApp() {} }`,
        `export async function boot(before?: (app: App) => void) {`,
        `  const app = (`,
        `    await Test.create({ imports: [] }).compile()`,
        `  ).createApp();`,
        `  app.init();`,                                           // 10: \`app\` of the type's parameter is no local
        `  (await Test.create({}).compile()).createApp().init();`, // 11
        `}`,
        ``,
    ].join('\n'),
    // callbacks whose parameters are typed only by the callee's signature
    'src/sockets.ts': [
        `export class TcpSocket { sendMessage(m: object) { return m; } }`,
        `export class JsonSocket extends TcpSocket {}`,
        `export class KafkaServer { sendMessage(m: object) { return m; } }`,
        ``,
    ].join('\n'),
    'src/socket-helpers.ts': [
        `import { JsonSocket } from './sockets';`,
        `export function createServerAndClient(`,
        `  callback: (`,
        `    err?: any,`,
        `    server?: object,`,
        `    clientSocket?: JsonSocket,`,
        `  ) => void,`,
        `) {}`,
        `export class Emitter {`,
        `  on(event: string, cb: (s: JsonSocket) => void) {}`,
        `  listen() { this.on('x', s => s.sendMessage({})); }`, // 11: callee on \`this\`
        `}`,
        ``,
    ].join('\n'),
    'src/connection.ts': [
        `import * as helpers from './socket-helpers';`,
        `import { createServerAndClient, Emitter } from './socket-helpers';`,
        `helpers.createServerAndClient((err, server, client) => {`,
        `  client.sendMessage({ type: 'ping' });`,                          // 4: through a namespace
        `});`,
        `createServerAndClient((err, server, client) => client.sendMessage({}));`, // 6: imported function
        `const em = new Emitter();`,
        `em.on('x', s => s.sendMessage({}));`,                              // 8: typed receiver
        `em.on('y', function (s) { s.sendMessage({}); });`,                  // 9: function expression
        `[1, 2].forEach(n => n.toFixed());`,                                // element-wise: typed by the array
        ``,
    ].join('\n'),
    'src/module.ts': [
        `import { Builder } from './builder';`,
        `export function suite(describe: (n: string, f: () => void) => void) {`,
        `  describe('Builder', () => {`,
        `    describe('build', () => {`,
        `      type Extra = { isGlobal?: boolean; providers: string[] };`,
        `      const {`,
        `        ok,`,
        `      } = new Builder({`,
        `        moduleName: 'SomeModuleWithALongName',`,
        `        alwaysTransient: true,`,
        `      })`,
        `        .setName('createOptionsForTheFactory')`,
        `        .setName('forFeatureWithAnotherLongName')`,
        `        .setExtras<Extra>(`,
        `          { isGlobal: false, providers: [] },`,
        `          (definition, extras) => ({`,
        `            ...definition,`,
        `            global: extras.isGlobal,`,
        `            providers: (definition as any).providers?.concat(extras.providers),`,
        `          }),`,
        `        )`,
        `        .build();`,                                  // 22: a fluent chain over 15 indented lines
        `    });`,
        `  });`,
        `}`,
        ``,
    ].join('\n'),
};

let root, intel;
test.before(async () => {
    root = makeRepo(FILES);
    intel = new CodeIntel({ root });
    await intel.open();
});
test.after(() => { intel?.close(); rmrf(root); });

const lines = (target, file) => {
    const s = intel.findSymbols(target).matches[0];
    assert.ok(s, `symbol ${target} not found`);
    return [...intel.references(s.id).groups.values()].flat().filter(r => !file || r.path === file).map(r => r.line).sort((a, b) => a - b);
};

test('types receivers through static fields, optional fields and casts', () => {
    assert.deepEqual(lines('Logger.error', 'src/service.ts'), [9, 10, 11]);
});

test('types elements of awaited collections, loop variables and callback parameters', () => {
    assert.deepEqual(lines('Item.total', 'src/service.ts'), [13, 14, 15, 16]);
});

test('types values of maps and of classes that extend a map', () => {
    assert.deepEqual(lines('Item.total', 'src/registry.ts'), [8, 9, 10]);
});

test('types callback parameters by the signature of the function they are passed to', () => {
    assert.deepEqual(lines('TcpSocket.sendMessage', 'src/connection.ts'), [4, 6, 8, 9]);
    assert.deepEqual(lines('TcpSocket.sendMessage', 'src/socket-helpers.ts'), [11]);
    assert.deepEqual(lines('KafkaServer.sendMessage', 'src/connection.ts'), []);
});

test('follows a chain that starts with a parenthesised await', () => {
    assert.deepEqual(lines('App.init', 'src/testing.ts'), [10, 11]);
});

test('follows a fluent chain formatted one call per line', () => {
    assert.deepEqual(lines('Builder.build', 'src/module.ts'), [22]);
});

test('members of arrays and primitives never bind to same-named repository functions', () => {
    assert.deepEqual(lines('map', 'src/service.ts'), []);
    assert.deepEqual(lines('includes', 'src/service.ts'), []);
});

// ── other languages ─────────────────────────────────────────────────────────
const POLY = {
    // Python: Optional/list annotations, for-loops, comprehensions, inferred return types
    'py/models.py': `class Item:\n    def total(self):\n        return 0\n\n\nclass Repo:\n    def all(self) -> list[Item]:\n        return []\n\n    def first(self):\n        return Item()\n`,
    'py/svc.py': [
        'from typing import Optional',
        'from py.models import Item, Repo',
        '',
        '',
        'def run(repo: Repo, maybe: Optional[Item]):',
        '    for x in repo.all():',
        '        x.total()',            // 7
        '    repo.first().total()',      // 8 (inferred return type)
        '    maybe.total()',             // 9
        '    [y.total() for y in repo.all()]', // 10
        '',
    ].join('\n'),
    // Go: slices, range loops, (T, error) results
    'go.mod': 'module example.com/m\n\ngo 1.21\n',
    'eng/route.go': 'package eng\n\ntype Route struct{}\n\nfunc (r *Route) Handle() {}\n',
    'eng/engine.go': [
        'package eng',
        '',
        'type Engine struct{ routes []*Route }',
        '',
        'func (e *Engine) Find(n string) (*Route, error) { return nil, nil }',
        '',
        'func (e *Engine) Run() {',
        '\tfor _, r := range e.routes {',
        '\t\tr.Handle()',              // 9
        '\t}',
        '\te.routes[0].Handle()',     // 11
        '\trt, _ := e.Find("x")',
        '\trt.Handle()',              // 13
        '}',
        '',
    ].join('\n'),
    // Rust: Vec<T>, iter(), Option/Arc/Mutex unwrapping, Self
    'rs/lib.rs': [
        'pub struct Item;',
        'impl Item { pub fn total(&self) -> u32 { 0 } }',
        'pub struct Inner;',
        'impl Inner { pub fn flush(&self) {} }',
        'pub struct Store { items: Vec<Item>, inner: Arc<Mutex<Inner>> }',
        'impl Store {',
        '    pub fn new() -> Self { Store { items: vec![], inner: todo!() } }',
        '    pub fn first(&self) -> Option<&Item> { self.items.first() }',
        '    pub fn run(&self) {',
        '        for it in self.items.iter() { it.total(); }', // 10
        '        self.inner.lock().unwrap().flush();',        // 11
        '        self.first().unwrap().total();',             // 12
        '        Store::new().run();',                        // 13
        '    }',
        '}',
        '',
    ].join('\n'),
    // Java: List<T>, var, enhanced for, list.get(i)
    'jv/Item.java': 'package jv;\n\npublic class Item {\n  public int total() { return 0; }\n}\n',
    'jv/Cart.java': [
        'package jv;',
        '',
        'import java.util.List;',
        '',
        'public class Cart {',
        '  private List<Item> items;',
        '  void run() {',
        '    for (var it : items) { it.total(); }', // 8
        '    items.get(0).total();',                // 9
        '    var c = new Cart();',
        '    c.run();',                             // 11
        '  }',
        '}',
        '',
    ].join('\n'),
};

let polyRoot, poly;
test('multi-language receiver typing', async (t) => {
    polyRoot = makeRepo(POLY);
    poly = new CodeIntel({ root: polyRoot });
    await poly.open();
    t.after(() => { poly.close(); rmrf(polyRoot); });
    const at = (target, file) => {
        const s = poly.findSymbols(target).matches[0];
        assert.ok(s, `symbol ${target} not found`);
        return [...poly.references(s.id).groups.values()].flat().filter(r => r.path === file).map(r => r.line).sort((a, b) => a - b);
    };
    assert.deepEqual(at('py/models.py:Item.total', 'py/svc.py'), [7, 8, 9, 10], 'python');
    assert.deepEqual(at('eng/route.go:Route.Handle', 'eng/engine.go'), [9, 11, 13], 'go');
    assert.deepEqual(at('rs/lib.rs:Item.total', 'rs/lib.rs'), [10, 12], 'rust Item.total');
    assert.deepEqual(at('rs/lib.rs:Inner.flush', 'rs/lib.rs'), [11], 'rust Arc<Mutex<Inner>>');
    assert.deepEqual(at('rs/lib.rs:Store.run', 'rs/lib.rs'), [13], 'rust Self');
    assert.deepEqual(at('jv/Item.java:Item.total', 'jv/Cart.java'), [8, 9], 'java');
    assert.deepEqual(at('jv/Cart.java:Cart.run', 'jv/Cart.java'), [11], 'java var');
});

test('rust: macro arguments, workspace crates by name, module paths and 2018 modules', async (t) => {
    const root = makeRepo({
        'Cargo.toml': '[workspace]\nmembers = ["core"]\n',
        'core/Cargo.toml': '[package]\nname = "my-core"\nversion = "0.1.0"\n',
        'core/src/lib.rs': [
            'pub mod util;',                                          // 1
            'pub mod chan;',                                          // 2
            'pub struct Parser { n: u32 }',                           // 3
            'impl Parser {',                                          // 4
            '    pub fn new() -> Parser { Parser { n: 0 } }',         // 5
            '    pub fn step(&self) -> Result<u32, ()> { Ok(self.n) }', // 6
            '    pub fn run(&self) -> Result<u32, ()> {',             // 7
            '        let v = tri!(self.step());',                     // 8
            '        assert_eq!(self.step(), Ok(v));',                // 9
            '        Ok(v)',                                          // 10
            '    }',                                                  // 11
            '}',                                                      // 12
            'pub enum Mode { Fast, Slow }',                           // 13
            'pub fn pick() -> Mode { Mode::Fast }',                   // 14
            'pub fn channel() -> u32 { chan::channel() }',            // 15
            'macro_rules! tri { ($e:expr) => { $e? } }',              // 16
            'use tri;',                                               // 17
            '',
        ].join('\n'),
        'core/src/chan.rs': 'pub fn channel() -> u32 { 1 }\n',
        'core/src/util.rs': 'pub mod seed;\npub struct Seed(u64);\n',
        'core/src/util/seed.rs': [
            'use super::Seed;',                                       // 1
            'pub fn make(s: Seed) -> Seed { s }',                     // 2
            'pub fn parser() -> crate::Parser { crate::Parser::new() }', // 3
            '',
        ].join('\n'),
        'core/tests/it.rs': [
            'use my_core::Parser;',                                   // 1
            'fn main() {',                                            // 2
            '    let p = Parser::new();',                             // 3
            '    let _ = my_core::channel();',                        // 4
            '    let _ = p.run();',                                   // 5
            '}',                                                      // 6
            '',
        ].join('\n'),
    });
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    const at = (target, file) => {
        const s = intel.findSymbols(target).matches.find(m => m.path === target.split(':')[0]);
        assert.ok(s, `symbol ${target} not found`);
        return [...intel.references(s.id).groups.values()].flat().filter(r => r.path === file && r.kind !== 'import').map(r => r.line).sort((a, b) => a - b);
    };
    assert.deepEqual(at('core/src/lib.rs:Parser.step', 'core/src/lib.rs'), [8, 9], 'calls inside macro arguments');
    assert.deepEqual(at('core/src/lib.rs:Mode', 'core/src/lib.rs'), [14, 14], 'the return type and the type in Enum::Variant');
    assert.deepEqual(at('core/src/chan.rs:channel', 'core/src/lib.rs'), [15], 'a module-qualified call');
    assert.deepEqual(at('core/src/lib.rs:channel', 'core/src/lib.rs'), [], 'not the same-named function of another module');
    assert.deepEqual(at('core/src/util.rs:Seed', 'core/src/util/seed.rs'), [2, 2], 'use super:: from a 2018-layout module');
    assert.deepEqual(at('core/src/lib.rs:Parser.new', 'core/src/util/seed.rs'), [3], 'crate:: paths');
    assert.deepEqual(at('core/src/lib.rs:Parser.new', 'core/tests/it.rs'), [3], 'the crate by its name from its tests');
    assert.deepEqual(at('core/src/lib.rs:channel', 'core/tests/it.rs'), [4], 'a crate-qualified call');
    assert.deepEqual(at('core/src/lib.rs:Parser.run', 'core/tests/it.rs'), [5], 'a method on a value typed through the crate');
});

test('python: import roots, packages bound by dotted imports, names inside qualified generics', async (t) => {
    const root = makeRepo({
        'src/pkg/__init__.py': 'from .core import Command as Command\nfrom .utils import open_file as open_file\n',
        'src/pkg/core.py': [
            'import typing as t',                                           // 1
            'class Command:',                                               // 2
            '    pass',                                                     // 3
            'def find(name) -> t.Optional[Command]:',                       // 4
            '    return None',                                              // 5
            'def make(f: t.Callable[[str], "Command"]) -> None:',           // 6
            '    pass',                                                     // 7
            '',
        ].join('\n'),
        'src/pkg/utils.py': 'def open_file(name):\n    return name\n',
        'src/pkg/json/__init__.py': [
            'import json as _json',                                         // 1
            'def dumps(obj):',                                              // 2
            '    return _json.dumps(obj)',                                  // 3
            '',
        ].join('\n'),
        'tests/test_utils.py': [
            'import pkg.utils',                                             // 1
            'def test_open():',                                             // 2
            '    pkg.open_file("x")',                                       // 3
            '',
        ].join('\n'),
    });
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    const at = (target, file) => {
        const s = intel.findSymbols(target).matches.find(m => m.path === target.split(':')[0]);
        assert.ok(s, `symbol ${target} not found`);
        return [...intel.references(s.id).groups.values()].flat().filter(r => r.path === file && r.kind !== 'import').map(r => r.line).sort((a, b) => a - b);
    };
    assert.deepEqual(at('src/pkg/core.py:Command', 'src/pkg/core.py'), [4, 6], 'names inside t.Optional[...] and t.Callable[[...], "..."]');
    assert.deepEqual(at('src/pkg/json/__init__.py:dumps', 'src/pkg/json/__init__.py'), [], 'import json is the standard library');
    assert.deepEqual(at('src/pkg/utils.py:open_file', 'tests/test_utils.py'), [3], 'import pkg.utils binds pkg');
});

test('a field assigned an element of itself (`self.impl = self.impl[0]`) does not loop the resolver', async () => {
    const r = makeRepo({
        'bench.py': [
            'class Case:',
            '    def __init__(self, impl):',
            '        self.impl = impl',
            '    def setup(self):',
            '        self.impl = self.impl[0]',
            '    def run(self, obj):',
            '        return self.impl(obj).key',
            '',
        ].join('\n'),
    });
    const ci = new CodeIntel({ root: r });
    try {
        await ci.open();
        const s = ci.store.get("SELECT s.id FROM symbols s WHERE s.qname = 'Case.run'");
        assert.ok(s, 'indexed');
    } finally { ci.close(); rmrf(r); }
});

test('python: a call or value no import brings is not bound across modules; names in tuples are uses', async (t) => {
    const root = makeRepo({
        'pkg/__init__.py': '',
        'pkg/errors.py': 'class InvalidSchema(Exception):\n    pass\ndef helper():\n    return 1\n',
        'pkg/other.py': [
            'from .errors import InvalidSchema',                 // 1
            'CASES = ((InvalidSchema, "x"), {InvalidSchema})',   // 2
            'def run():',                                        // 3
            '    return helper()',                               // 4  NameError at run time: not errors.helper
            '',
        ].join('\n'),
        'pkg/star.py': 'from somelib import *\ndef go():\n    return helper()\n', // a star import from outside may define it
    });
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    const refs = (q, file) => {
        const s = intel.findSymbols(q).matches[0];
        return [...intel.references(s.id).groups.values()].flat().filter(r => r.path === file && r.kind !== 'import').map(r => r.line);
    };
    assert.deepEqual(refs('InvalidSchema', 'pkg/other.py'), [2, 2]);
    assert.deepEqual(refs('helper', 'pkg/other.py'), []);
    assert.deepEqual(refs('helper', 'pkg/star.py'), [3]);
});

test('go: constants and variables declared with a type carry it', async (t) => {
    const root = makeRepo({
        'go.mod': 'module example.com/m\n\ngo 1.22\n',
        'sort.go': [
            'package m',                                         // 1
            'type SortOpt string',                               // 2
            'const (',                                           // 3
            '    ByCid SortOpt = "cid"',                         // 4
            ')',                                                 // 5
            'func (s SortOpt) IsValid() bool { return true }',   // 6
            'type Other struct{}',                               // 7
            'func (o Other) IsValid() bool { return false }',    // 8
            'func f() bool {',                                   // 9
            '    s := ByCid',                                    // 10
            '    return s.IsValid()',                            // 11
            '}',
            '',
        ].join('\n'),
    });
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    const s = intel.findSymbols('SortOpt.IsValid').matches[0];
    assert.deepEqual([...intel.references(s.id).groups.values()].flat().filter(r => r.kind === 'call').map(r => r.line), [11]);
});

test('TypeScript: the keys of an object literal are uses of the members of the type it is written against', async (t) => {
    const root = makeRepo({
        'src/options.ts': [
            `export interface Retry { times: number; delay?: number }`,
            `export interface Options { url: string; retry?: Retry; hooks?: Hook[]; verbose?: boolean }`,
            `export interface Hook { name: string; run(): void }`,
            `export interface Extra { tag: string }`,
            `export class Client {`,
            `  constructor(options: Partial<Options> & Extra) {}`,
            `  configure(options: Options) {}`,
            `  current: Options;`,
            `}`,
            `export function create(options: Options, ...hooks: Hook[]) { return new Client({ ...options, tag: 'a' }); }`,
            `export function Configured(options: Options) { return (target: unknown) => {}; }`,
        ].join('\n') + '\n',
        'src/use.ts': [
            `import { Options, Client, Hook, create, Configured } from './options';`,
            `const typed: Options = { url: 'a', retry: { times: 1 } };`,
            `const client = new Client({ url: 'b', tag: 'x' });`,
            `client.configure({ url: 'c', hooks: [{ name: 'h', run() {} }] });`,
            `create({ url: 'd' }, { name: 'rest', run() {} });`,
            `export function build(verbose: boolean): Options {`,
            `  return { url: 'e', verbose };`,
            `}`,
            `export const arrow = (): Promise<Options> => Promise.resolve({ url: 'not typed by the syntax' });`,
            `export const cast = { url: 'f' } as Options;`,
            `client.current = { url: 'g' };`,
            `@Configured({ url: 'h' })`,
            `export class Service {}`,
            `const loose = { url: 'no type', times: 2 };`,
            `const spread = [typed];`,
            `create(...spread, { url: 'after a spread: not counted', name: 'x' });`,
        ].join('\n') + '\n',
    });
    const ix = new CodeIntel({ root });
    await ix.open();
    t.after(() => { ix.close(); rmrf(root); });
    const at = (target) => {
        const s = ix.findSymbols(target).matches[0];
        assert.ok(s, `symbol ${target} not found`);
        return [...ix.references(s.id).groups.values()].flat().filter(r => r.path === 'src/use.ts' && r.kind === 'read').map(r => r.line).sort((a, b) => a - b);
    };
    // an annotation, a constructor's parameter (through Partial<> and an intersection), a method's,
    // a function's, a declared return type, a cast, an assignment to a typed field, a decorator's
    assert.deepEqual(at('Options.url'), [2, 3, 4, 5, 7, 10, 11, 12]);
    assert.deepEqual(at('Extra.tag'), [3]);
    // a literal inside a literal, an element of an array, an argument of a rest parameter
    assert.deepEqual(at('Retry.times'), [2]);
    assert.deepEqual(at('Options.hooks'), [4]);
    assert.deepEqual(at('Hook.name'), [4, 5]);
    // `{ verbose }` sets the member and reads the value of that name
    assert.deepEqual(at('Options.verbose'), [7]);
});

test('TypeScript: a union alias gives a member to the alternative that declares it, and a literal to the one its keys name', async (t) => {
    const root = makeRepo({
        'src/provider.ts': [
            `export interface ClassProvider { provide: string; useClass: Function; scope?: number }`,
            `export interface ValueProvider { provide: string; useValue: unknown }`,
            `export type Provider = ClassProvider | ValueProvider;`,
            `export interface Meta { providers?: Provider[]; limit?: number }`,
            `export function register(meta: Meta) {}`,
            `export function read(p: Provider) { return p.provide; }`,
        ].join('\n') + '\n',
        'src/use.ts': [
            `import { register, Provider, Meta } from './provider';`,
            `register({ providers: [{ provide: 'a', useValue: 1 }, { provide: 'b', useClass: Object }] });`,
            `const list: Provider[] = [];`,
            `list.push({ provide: 'c', useValue: 2 });`,
            `const one: Provider = { provide: 'd' } as any;`,
            `export function limitOf(meta: Meta) {`,
            `  const { limit, providers: all } = meta;`,
            `  return limit;`,
            `}`,
            `export const pick = ({ limit }: Meta) => limit;`,
            `declare const expect: any;`,
            `expect(list).to.have.limit(2);`,
        ].join('\n') + '\n',
    });
    const ix = new CodeIntel({ root });
    await ix.open();
    t.after(() => { ix.close(); rmrf(root); });
    const at = (target) => {
        const s = ix.findSymbols(target).matches[0];
        assert.ok(s, `symbol ${target} not found`);
        return [...ix.references(s.id).groups.values()].flat().filter(r => r.path === 'src/use.ts').map(r => r.line).sort((a, b) => a - b);
    };
    // a member one alternative declares; `provide`, which both do, goes with the literal's other keys
    assert.deepEqual(at('ValueProvider.useValue'), [2, 4]);
    assert.deepEqual(at('ClassProvider.useClass'), [2]);
    assert.deepEqual(at('ValueProvider.provide'), [2, 4]);
    assert.deepEqual(at('ClassProvider.provide'), [2]);
    // …and is nobody's where nothing tells (`{ provide: 'd' }`, `p.provide`)
    assert.equal(ix.store.get(`SELECT COUNT(*) AS n FROM refs r JOIN files f ON f.id = r.file_id WHERE f.path = 'src/provider.ts' AND r.name = 'provide' AND r.dst_id IS NOT NULL`).n, 0);
    // destructuring reads the members; a call is not a use of a field declared as a number
    assert.deepEqual(at('Meta.limit'), [7, 10]);
    assert.deepEqual(at('Meta.providers'), [2, 7]);
});

test('TypeScript: the fields of a type written in place are found at the calls and in the destructuring', async (t) => {
    const root = makeRepo({
        'src/a.ts': [
            `export const expr = ({ field, name }: { field: string; name: string }) => field + name;`,
            `export function plain({ size }: { size: number }) { return size; }`,
            `export class Svc {`,
            `  run({ userId }: { userId: string }) { return userId; }`,
            `  go(params: { workspaceId: string }) { return params; }`,
            `}`,
            `export interface Args { context: { settings: number; label: string } }`,
            `export function make(args: Args) {}`,
        ].join('\n') + '\n',
        'src/b.ts': [
            `import { expr, plain, Svc, make } from './a';`,
            `expr({ field: 'a', name: 'b' });`,
            `plain({ size: 1 });`,
            `const s = new Svc();`,
            `s.run({ userId: 'u' });`,
            `s.go({ workspaceId: 'w' });`,
            `make({ context: { settings: 1, label: 'x' } });`,
        ].join('\n') + '\n',
    });
    const ix = new CodeIntel({ root });
    await ix.open();
    t.after(() => { ix.close(); rmrf(root); });
    const at = (target) => {
        const s = ix.findSymbols(target).matches[0];
        assert.ok(s, `symbol ${target} not found`);
        return [...ix.references(s.id).groups.values()].flat().map(r => `${r.path.slice(4)}:${r.line}`).sort();
    };
    assert.deepEqual(at('expr.field'), ['a.ts:1', 'b.ts:2']);
    assert.deepEqual(at('plain.size'), ['a.ts:2', 'b.ts:3']);
    assert.deepEqual(at('Svc.run.userId'), ['a.ts:4', 'b.ts:5']);
    assert.deepEqual(at('Svc.go.workspaceId'), ['b.ts:6']);
    assert.deepEqual(at('Args.context.settings'), ['b.ts:7']);
});

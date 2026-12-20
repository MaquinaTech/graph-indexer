/**
 * TypeScript references counted the way the compiler counts them (bench/eval-graph.mjs, "find all
 * references" of the language service): intersections, type parameters, doc comments, members
 * named by a string, constructor parameters that declare fields, and packages of a workspace.
 * Each case is a reference the oracle counted and the index missed or misplaced.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

async function repo(t, files) {
    const root = makeRepo(files);
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    /** Lines in `file` that reference the definition `target` (`path:Qual.name`). */
    return (target, file) => {
        const [p, q] = target.split(':');
        const s = intel.findSymbols(q).matches.find(m => m.path === p && m.qname === q) ?? intel.findSymbols(q).matches.find(m => m.path === p);
        assert.ok(s, `symbol ${target} not found`);
        return [...intel.references(s.id).groups.values()].flat().filter(r => r.path === file && r.kind !== 'import').map(r => r.line).sort((a, b) => a - b);
    };
}

const OPTS = [
    'export interface ManagerOptions { forceNew: boolean; multiplex: boolean }',   // 1
    'export interface SocketOptions { path: string; upgrade: boolean }',           // 2
    'export class Manager {',                                                      // 3
    '  opts!: Partial<ManagerOptions & SocketOptions>;',
    '  constructor(opts?: ManagerOptions & SocketOptions) {}',                     // 5
    '  open(): void {}',
    '  static count = 0;',
    '}',
].join('\n');

test('typescript: an intersection has the members of each of its types', async (t) => {
    const at = await repo(t, {
        'src/opts.ts': OPTS,
        'src/use.ts': [
            "import { Manager, ManagerOptions, SocketOptions } from './opts';",     // 1
            'export function lookup(opts: ManagerOptions & SocketOptions, m: Manager) {',
            '  if (opts.forceNew || opts.upgrade) return m.opts.path;',            // 3
            "  return new Manager({ forceNew: true, multiplex: false, path: '/', upgrade: true });",
            '}',
            'export function either(o: ManagerOptions | SocketOptions | undefined) {}',
            "either({ path: '/x' });",                                             // 7
        ].join('\n'),
    });
    assert.deepEqual(at('src/opts.ts:ManagerOptions.forceNew', 'src/use.ts'), [3, 4]);
    assert.deepEqual(at('src/opts.ts:SocketOptions.upgrade', 'src/use.ts'), [3, 4]);
    // …and a literal passed where a union is expected names the alternative that has the key
    assert.deepEqual(at('src/opts.ts:SocketOptions.path', 'src/use.ts'), [3, 4, 7]);
});

test('typescript: fields written in place in an intersection stand before those of the types beside them', async (t) => {
    const at = await repo(t, {
        'src/inst.ts': [
            'export interface Defaults { headers: string; baseURL: string }',       // 1
            'export interface HeaderMap { common: string }',
            'export interface Instance {',                                         // 3
            "  defaults: Omit<Defaults, 'headers'> & {",
            '    headers: HeaderMap & { [key: string]: string };',                 // 5
            '  };',
            '}',
            'export function set(i: Instance) {',                                  // 8
            "  i.defaults.baseURL = '/';",
            "  i.defaults.headers.common = 'x';",                                  // 10
            '}',
        ].join('\n'),
    });
    assert.deepEqual(at('src/inst.ts:Defaults.baseURL', 'src/inst.ts'), [9]);
    assert.deepEqual(at('src/inst.ts:Defaults.headers', 'src/inst.ts'), []);
    assert.deepEqual(at('src/inst.ts:Instance.defaults.headers', 'src/inst.ts'), [10]);
    assert.deepEqual(at('src/inst.ts:HeaderMap.common', 'src/inst.ts'), [10]);
});

test('typescript: members named by a string, by an indexed type, and through the prototype', async (t) => {
    const at = await repo(t, {
        'src/opts.ts': OPTS,
        'src/use.ts': [
            "import { Manager, ManagerOptions } from './opts';",                    // 1
            'export function patch(m: Manager, o: ManagerOptions, h: Record<string, string>) {',
            '  const { open } = Manager.prototype;',                               // 3
            '  Manager.prototype.open = open;',
            "  const a = o['multiplex'], b = m['opts'], c = h['multiplex'];",      // 5
            "  return Manager['opts'] ?? Manager['count'];",
            '}',
            "export type Flag = ManagerOptions['multiplex'] | Manager['opts'];",    // 8
        ].join('\n'),
    });
    assert.deepEqual(at('src/opts.ts:Manager.open', 'src/use.ts'), [3, 4]);
    assert.deepEqual(at('src/opts.ts:ManagerOptions.multiplex', 'src/use.ts'), [5, 8]);
    // the class itself has its static members, not the fields of its instances
    assert.deepEqual(at('src/opts.ts:Manager.opts', 'src/use.ts'), [5, 8]);
    assert.deepEqual(at('src/opts.ts:Manager.count', 'src/use.ts'), [6]);
});

test('typescript: a member typed by a type parameter of its class', async (t) => {
    const at = await repo(t, {
        'src/ctx.ts': [
            'export interface BaseOptions { preview: boolean }',                    // 1
            'export interface AppOptions extends BaseOptions { cors: boolean }',
            'export class Context<TOptions extends BaseOptions = BaseOptions> {',  // 3
            '  constructor(protected readonly appOptions: TOptions) {}',
            '  isPreview() { return this.appOptions.preview; }',                   // 5
            '}',
            'export class App extends Context<AppOptions> {',
            '  enable() { return this.appOptions.cors && this.appOptions.preview; }',   // 8
            '}',
            'export class Bare extends Context {',                                 // 10
            '  on() { return this.appOptions.preview; }',
            '}',
            'export function pick<T extends AppOptions>(o: T) { return o.cors; }', // 13
            'export const app = new App({ cors: true, preview: false });',
        ].join('\n'),
    });
    assert.deepEqual(at('src/ctx.ts:BaseOptions.preview', 'src/ctx.ts'), [5, 8, 11, 14]);
    assert.deepEqual(at('src/ctx.ts:AppOptions.cors', 'src/ctx.ts'), [8, 13, 14]);
});

test('typescript: what a doc comment names is a reference, when the file can name it', async (t) => {
    const at = await repo(t, {
        'src/opts.ts': OPTS,
        'src/other.ts': 'export class Elsewhere { open(): void {} }\nexport function reset(): void {}\n',
        'src/doc.ts': [
            "import { Manager, ManagerOptions } from './opts';",                    // 1
            '/**',
            ' * Builds one. See {@link Manager} and {@link Manager#open}, or {@linkcode helper}.',   // 3
            ' * Not here: {@link Elsewhere}, {@link reset}.',
            ' * @param {ManagerOptions} a first',                                   // 5
            ' * @param {(string | Manager)[]} b second',
            ' * @returns {Promise<Manager>} the thing',                            // 7
            ' * @see Manager.opts',
            ' */',
            'export function build(a: any, b: any): any { return helper(); }',     // 10
            'export function helper() {}',
            'export class Channel {',
            '  /** Alias of {@link send}. */',                                     // 13
            '  emit() {}',
            '  send() {}',                                                         // 15
            '}',
        ].join('\n'),
    });
    assert.deepEqual(at('src/opts.ts:Manager', 'src/doc.ts'), [3, 3, 6, 7, 8]);
    assert.deepEqual(at('src/opts.ts:Manager.open', 'src/doc.ts'), [3]);
    assert.deepEqual(at('src/opts.ts:Manager.opts', 'src/doc.ts'), [8]);
    assert.deepEqual(at('src/opts.ts:ManagerOptions', 'src/doc.ts'), [5]);
    assert.deepEqual(at('src/doc.ts:helper', 'src/doc.ts'), [3, 10]);
    assert.deepEqual(at('src/doc.ts:Channel.send', 'src/doc.ts'), [13]);
    // a name the file neither declares nor imports is prose
    assert.deepEqual(at('src/other.ts:Elsewhere', 'src/doc.ts'), []);
    assert.deepEqual(at('src/other.ts:reset', 'src/doc.ts'), []);
});

test('typescript: a constructor parameter that declares a field is the field', async (t) => {
    const at = await repo(t, {
        'src/opts.ts': OPTS,
        'src/thing.ts': [
            "import { Manager, ManagerOptions } from './opts';",                    // 1
            'export class Thing {',
            '  private n = 0;',                                                    // 3
            '  /**',
            '   * @param nsp the manager',                                          // 5
            '   * @param plain not a field',
            '   */',
            '  constructor(readonly nsp: Manager, private opts: ManagerOptions, plain: Manager, private cb: () => void) {',   // 8
            '    opts = opts || {};',
            '    if (opts.multiplex) nsp.open();',                                 // 10
            '    const local = { nsp, plain };',
            '    cb();',                                                           // 12
            '    [1].forEach((cb) => cb);',
            '  }',
            '  later() { const nsp = 1; return nsp + this.n; }',                   // 15
            '  static Proxy = class {',
            '    private items: Manager[] = [];',                                  // 17
            '    size() { return this.items.length; }',
            '  };',
            '}',
        ].join('\n'),
    });
    assert.deepEqual(at('src/thing.ts:Thing.nsp', 'src/thing.ts'), [5, 10, 11]);
    assert.deepEqual(at('src/thing.ts:Thing.opts', 'src/thing.ts'), [9, 9, 10]);
    assert.deepEqual(at('src/opts.ts:ManagerOptions.multiplex', 'src/thing.ts'), [10]);
    assert.deepEqual(at('src/opts.ts:Manager.open', 'src/thing.ts'), [10]);
    // a name the constructor declares again is left alone
    assert.deepEqual(at('src/thing.ts:Thing.cb', 'src/thing.ts'), []);
    // `this` in a class written as a value is that class
    assert.deepEqual(at('src/thing.ts:Thing.Proxy.items', 'src/thing.ts'), [18]);
});

test('typescript: a workspace package is read from its source, whatever its entry and the name of the root', async (t) => {
    const at = await repo(t, {
        'package.json': '{ "name": "engine", "private": true, "workspaces": ["packages/*"] }',
        'packages/engine/package.json': '{ "name": "engine", "main": "./build/engine.js", "types": "./build/engine.d.ts" }',
        'packages/engine/lib/engine.ts': "export { Server } from './server';\n",
        'packages/engine/lib/server.ts': 'export class Server {\n  attach(port: number): void {}\n}\n',
        'packages/app/package.json': '{ "name": "app", "main": "dist/index.js" }',
        'packages/app/src/index.ts': [
            "import { Server } from 'engine';",              // 1
            'export function start(s: Server) {',
            '  s.attach(3000);',                             // 3
            '  return new Server();',
            '}',
        ].join('\n'),
    });
    assert.deepEqual(at('packages/engine/lib/server.ts:Server.attach', 'packages/app/src/index.ts'), [3]);
    assert.deepEqual(at('packages/engine/lib/server.ts:Server', 'packages/app/src/index.ts'), [2, 4]);
});

// ── found by the independent review of the rules above ───────────────────────────────

test('typescript: fields written in place are a member\'s, never a method\'s parameters\'; they stand alone beside a type of another package', async (t) => {
    const at = await repo(t, {
        'src/first.ts': [
            "import { IncomingMessage } from 'http';",                                   // 1
            'export interface Result { total: number; label: string }',
            'export interface Flags { timeout: number }',                                // 3
            'export type Entry<T> = { kind: string; metadata: { key: string } & T };',
            'export class Maker {',                                                      // 5
            '  private req!: IncomingMessage & { cleanup: () => void };',
            '  constructor(private readonly flags: Flags & { single?: boolean } = {} as any) {}',   // 7
            '  make(opts: { label: string }): Result { return null as any; }',
            '  run(e: Entry<Flags>) { this.req.cleanup(); return this.flags.single || this.flags.timeout || e.metadata.key; }',   // 9
            '}',
            'export function use(m: Maker) {',                                           // 11
            "  m.make({ label: 'a' }).label;",
            "  const r = m.make({ label: 'b' });",                                       // 13
            '  return r.label;',
            '}',
        ].join('\n'),
    });
    const F = 'src/first.ts';
    assert.deepEqual(at(F + ':Result.label', F), [12, 14]);
    assert.deepEqual(at(F + ':Maker.make.label', F), [12, 13]);
    assert.deepEqual(at(F + ':Maker.req.cleanup', F), [9]);
    assert.deepEqual(at(F + ':Maker.flags.single', F), [9]);
    assert.deepEqual(at(F + ':Flags.timeout', F), [9]);
    assert.deepEqual(at(F + ':Entry.metadata.key', F), [9]);
});

test('typescript: a type parameter is the class\'s only where the class\'s is meant', async (t) => {
    const at = await repo(t, {
        'src/tp.ts': [
            'export interface Gamma { gamma: number }',                                  // 1
            'export class Entity { id = 0; }',
            'export interface User { userName: string }',                                // 3
            'export class Box<T extends Gamma> {',
            '  static of<T>(v: T) { return v; }',                                        // 5
            '  put<T>(o: T): void {}',
            '  add(o: T): void {}',                                                      // 7
            '}',
            'export class Base<T> { items!: T; }',                                       // 9
            'export class Repo<Entity> extends Base<Entity[]> {}',
            'export class UserRepo extends Repo<User> { go() { return this.items[0].id; } }',   // 11
            'export function run(x: Box<Gamma>) {',
            '  Box.of({ gamma: 1 });',                                                   // 13
            '  x.put({ gamma: 3 });',
            '}',
        ].join('\n'),
    });
    // a method that declares `T` itself, and a static one, do not mean the class's
    assert.deepEqual(at('src/tp.ts:Gamma.gamma', 'src/tp.ts'), []);
    // `Base<Entity[]>` passes the parameter named Entity, not the class of that name
    assert.deepEqual(at('src/tp.ts:Entity.id', 'src/tp.ts'), []);
});

test('typescript: `this` in an arrow function, a union of types written in place, names a constructor declares again', async (t) => {
    const at = await repo(t, {
        'src/panel.ts': [
            'export class Panel {',                                                      // 1
            '  state = 0;',
            "  handlers: { state: string; click: () => number; press(): string } = { state: 'x', click: () => this.state, press() { return this.state; } };",   // 3
            '}',
            'export function conf(opts: { alpha: number; beta: string } | { gamma: boolean }) {}',   // 5
            "conf({ alpha: 1, beta: 'x' });",
            'conf({ gamma: true });',                                                    // 7
            'export class Gen {',
            '  constructor(private nsp: string, private other: string) {',               // 9
            '    function* nsp() { yield other; }',
            '    nsp();',                                                                // 11
            '    const f = function other() { return 1; };',
            '  }',
            '}',
        ].join('\n'),
    });
    const F = 'src/panel.ts';
    assert.deepEqual(at(F + ':Panel.state', F), [3]);
    assert.deepEqual(at(F + ':Panel.handlers.state', F), [3]); // (the method written in the literal: its `this` is the literal)
    assert.deepEqual(at(F + ':conf.alpha', F), [6]);
    assert.deepEqual(at(F + ':conf.gamma', F), [7]);
    assert.deepEqual(at(F + ':Gen.nsp', F), []);
    assert.deepEqual(at(F + ':Gen.other', F), []);
});

test('typescript: a doc comment names what the file declares under that name, whatever another file calls the same', async (t) => {
    const at = await repo(t, {
        'src/other.ts': 'export class Widget { size = 1 }\nexport class Gadget {}\n',
        'src/bundle.js': [
            'var Widget = /*#__PURE__*/function () { function Widget(opts) { this.size = opts; } return Widget; }();',   // 1
            'const Gadget = function () {};',
            '/**',                                                                       // 3
            ' * @see Widget',
            ' * @param {Widget} w',                                                      // 5
            ' * @param {Gadget} g',
            ' */',                                                                       // 7
            'function make(w, g) { return new Widget(1); }',
        ].join('\n'),
        'src/k.ts': [
            'export const MAX_SIZE = 10;',                                               // 1
            'export function Helper() {}',
            '/** See {@link MAX_SIZE} and {@link Helper}. */',                           // 3
            'export function f() {}',
        ].join('\n'),
    });
    assert.deepEqual(at('src/other.ts:Widget', 'src/bundle.js'), []);
    assert.deepEqual(at('src/other.ts:Gadget', 'src/bundle.js'), []);
    assert.deepEqual(at('src/k.ts:MAX_SIZE', 'src/k.ts'), [3]);
    assert.deepEqual(at('src/k.ts:Helper', 'src/k.ts'), [3]);
});

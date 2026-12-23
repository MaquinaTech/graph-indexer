/**
 * TypeScript and JavaScript: which definition each use reaches, for the ways of writing one that the language service counts and
 * an index of names misses: a value named without a call, what a callback receives, the parts of a longer expression, a name that
 * hides another. The expected uses are written in the sources (see checkUses): each definition is used on its marked lines and
 * nowhere else, and classes with members of the same names stand by to catch a guess.
 */
import test from 'node:test';
import { checkUses } from './helpers.mjs';

const LIB = `
export class Runner { commit() {} name = ''; }
export class Decoy { commit() {} name = ''; module = ''; path = ''; alias = ''; save() {} }
export class Conn { createRunner(): Runner { return new Runner(); } runner?: Runner; }
export interface Route { module: string; path: string; }
export type Routes = Route[];
export class Manager { save(x: unknown) {} }
export class Db {
  transaction<T>(run: (m: Manager) => Promise<T>): Promise<T>;
  transaction<T>(level: string, run: (m: Manager) => Promise<T>): Promise<T>;
  transaction<T>(a: any, b?: any): Promise<T> { return a; }
}
export class Holder {
  runner?: Runner;
  conn = new Conn();
  items: { alias: string; q: Runner }[] = [];
  byName: Map<string, Route[]> = new Map();
  obtain() { return this.runner ?? this.conn.createRunner(); }
  hook?: (e: Route) => void;
}
`;

test('typescript: a value that is one of several, and what a call or a cast wraps', (t) => checkUses(t, {
    'src/lib.ts': LIB,
    'src/use.ts': `
import { Runner, Route, Holder } from './lib';
export function either(h: Holder) { const r = h.runner || h.conn.createRunner(); r.commit(); } //= Runner.commit
export function chosen(h: Holder) { const r = h.runner ? h.runner : h.conn.createRunner(); r.commit(); } //= Runner.commit
export function wrapped(h: Holder) { (h.runner ?? h.conn.createRunner()).commit(); } //= Runner.commit
export function returned(h: Holder) { const r = h.obtain(); r.commit(); } //= Runner.commit
export function cast(x: unknown) { (x as Runner).commit(); return (<Route>x).module; } //= Runner.commit Route.module
export function sure(h: Holder) { h.runner!.commit(); } //= Runner.commit
export function or(rs: Runner[]) { const r = rs.find(x => x.name === 'a') || new Runner(); r.commit(); } //= Runner.commit Runner.name
export function union(o?: string | string[] | Route) { return typeof o === 'string' || Array.isArray(o) ? o : o!.path; } //= Route.path
`,
}, { unused: ['Decoy.commit', 'Decoy.module', 'Decoy.path', 'Decoy.name'] }));

test('typescript: what a callback receives', (t) => checkUses(t, {
    'src/lib.ts': LIB + `
export class Saver { constructor(run: (m: Manager) => void) {} }
export function each(run: (r: Route) => void) {}
`,
    'src/use.ts': `
import { Runner, Route, Routes, Db, Holder, Saver, each } from './lib';
export function overload(db: Db) { return db.transaction(async (m) => { m.save(1); }); } //= Manager.save
export function second(db: Db) { return db.transaction('x', async (m) => { m.save(1); }); } //= Manager.save
export const made = new Saver((m) => m.save(1)); //= Manager.save
each(({ module, path: p }) => module + p); //= Route.module Route.path
export function array(rs: Runner[]) { rs.filter(Boolean).map((r) => r.commit()); } //= Runner.commit
export function chain(rs: Runner[]) { rs.filter((r) => r.name).slice(1).forEach((r) => r.commit()); } //= Runner.commit Runner.name
export function parts(rs: Route[]) { rs.map(({ module, path }) => module + path); } //= Route.module Route.path
export function fold(rs: Runner[]) { return rs.reduce((n, r) => { r.commit(); return n; }, 0); } //= Runner.commit
export function sorted(rs: Runner[]) { rs.sort((a, b) => a.name < b.name ? 1 : -1); } //= Runner.name
export function promised(p: Promise<Runner>) { p.then(r => r.commit()); } //= Runner.commit
export function field(h: Holder) { h.hook!({ module: 'a', path: 'b' }); } //= Route.module Route.path
export function annotated(xs: any) { xs.go((r: Runner) => r.commit()); } //= Runner.commit
export function named(routes: Routes) { routes.map(r => r.path); } //= Route.path
`,
}, { unused: ['Decoy.commit', 'Decoy.save', 'Decoy.module', 'Decoy.path', 'Decoy.name'] }));

test('typescript: the elements of a collection, looped over, copied, nested or by key', (t) => checkUses(t, {
    'src/lib.ts': LIB,
    'src/use.ts': `
import { Runner, Route, Routes, Holder } from './lib';
export function place(h: Holder) { for (const i of h.items) { i.alias; i.q.commit(); } } //= Holder.items.alias Runner.commit
export function some(h: Holder) { h.items.find(i => i.alias === 'a')?.q.commit(); } //= Holder.items.alias Runner.commit
export function alias(routes: Routes) { for (const r of routes) r.module; } //= Route.module
export const list: Routes = [{ module: 'a', path: 'b' }]; //= Route.module Route.path
export function taken(rs: Route[]) { for (const { module } of rs) module; } //= Route.module
export function nested(h: Holder) { const l = h.byName.get('x'); return l?.find(i => i.module === 'a'); } //= Route.module
export function entries(m: Map<string, Route>) { for (const [k, { module }] of m) module; m.forEach(({ path }) => path); } //= Route.module Route.path
export function spread(rs: Runner[]) { const a = [...rs]; a.forEach(r => r.commit()); } //= Runner.commit
export function joined(rs: Runner[]) { const b = rs.concat([]); b.forEach(r => r.commit()); } //= Runner.commit
`,
}, { unused: ['Decoy.commit', 'Decoy.alias', 'Decoy.module', 'Decoy.path'] }));

test('typescript: types written in place, and an interface made from another', (t) => checkUses(t, {
    'src/lib.ts': `
export interface Args { target: string; opts: Opts; }
export interface Opts { size: number; }
export interface Col { name: string; }
export interface Big { stop: boolean; other: number; }
export interface Small extends Omit<Big, 'other'> { mine: string; }
export interface Part extends Partial<Big> { yours: string; }
export interface ClassP { provide: string; useClass: string; }
export interface FactP { provide: string; inject: string[]; }
export type Prov = ClassP | FactP;
export class Decoy { target = ''; size = 0; name = ''; stop = false; useClass = ''; inject = ''; }
`,
    'src/use.ts': `
import { Args, Col, Small, Part, Prov } from './lib';
export class Holder {
  constructor(options: { args: Args; more?: number }) {
    const t = options.args.target; //= Args.target
    const n = options.args.opts.size; //= Opts.size
  }
  cols(changed: { neu: Col; old: Col }[]) {
    for (const { old, neu } of changed) { old.name; neu.name; } //= Col.name
    changed.forEach(c => c.old.name); //= Col.name
    const rows: { schema: string; table: Col }[] = [];
    rows.map(({ schema, table }) => schema + table.name); //= Col.name
  }
  prov(p: Prov, s: Small, q: Part) {
    if (p) return p.inject || p.useClass; //= FactP.inject ClassP.useClass
    return s.stop && q.stop; //= Big.stop
  }
}
`,
}, { unused: ['Decoy.target', 'Decoy.size', 'Decoy.name', 'Decoy.stop', 'Decoy.useClass', 'Decoy.inject'] }));

test('typescript: a constant, a function or a class named as a value', (t) => checkUses(t, {
    'src/lib.ts': `
export const LIMIT = 3;
export const NAMES = ['a'];
export function parse(s: string) { return s; }
export function show(s: string) { return s; }
export class Kind {}
export class Table { static kind = Kind; run = parse; } //= Kind parse
`,
    'src/use.ts': `
import * as lib from './lib';
import { LIMIT, NAMES, parse, show, Kind, Table } from './lib';
export const table = { parse: lib.parse, show, max: LIMIT }; //= parse show LIMIT
export function cond(x: boolean) { return x ? parse : lib.show; } //= parse show
export default [parse, NAMES.length, Kind]; //= parse NAMES Kind
export const more = LIMIT + 1, text = \`\${LIMIT}\`; //= LIMIT
export const again = Table.kind, ran = new Table().run('x'); //= Table.kind Table.run Table
`,
}));

test('typescript: a parameter or a local hides what the file imports or declares under its name', (t) => checkUses(t, {
    'src/lib.ts': `
export const log = { info() {} };
export function route() {}
export const limit = 3;
`,
    'src/use.ts': `
import { log, route, limit } from './lib';
export function hidden(log: any, xs: any[]) { log.info(); return xs.map(route => route + 1); }
export function block() {
  if (limit) { const limit = 4; return limit; } //= limit
  { let route = 1; route++; }
  return route; //= route
}
export function hoisted() { { var limit = 1; } return limit; }
export function caught() { try { } catch (log) { return log; } }
export const used = log.info(); //= log
`,
}));

test('typescript: aliases and packages a project declares in its manifests', async (t) => {
    // what create-next-app writes: globs in \`include\` hold \`/*\` and \`*/\`, which are no comments
    await checkUses(t, {
        'tsconfig.json': `{
  // the default of a new project
  "compilerOptions": { "strict": true, "paths": { "@/*": ["./src/*"] }, },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"], /* and */
  "exclude": ["node_modules"],
}`,
        'src/lib/db.ts': 'export function connect() {}\nexport const LIMIT = 1;\n',
        'src/app/page.tsx': "import { connect, LIMIT } from '@/lib/db';\nexport default function Page() { connect(); return LIMIT; } //= connect LIMIT\n",
    });
    // a JavaScript project says the same in jsconfig.json
    await checkUses(t, {
        'jsconfig.json': '\uFEFF{ "compilerOptions": { "baseUrl": ".", "paths": { "~/*": ["app/*"] } } }',
        'app/util.js': 'export function trim() {}\n',
        'app/main.js': "import { trim } from '~/util';\ntrim(); //= trim\n",
    });
    // a workspace whose manifests hold globs
    await checkUses(t, {
        'package.json': '{ "name": "root", "workspaces": ["packages/*"], "files": ["dist/**/*.js", "src/*/x"] }',
        'packages/core/package.json': '{ "name": "@app/core", "main": "src/index.ts", "files": ["dist/**/*.js", "*/y"] }',
        'packages/core/src/index.ts': 'export function boot() {}\n',
        'packages/web/package.json': '{ "name": "@app/web" }',
        'packages/web/src/main.ts': "import { boot } from '@app/core';\nboot(); //= boot\n",
        // a directory written with its slash
        'packages/web/test/main.ts': "import { boot } from '../../core/src/';\nboot(); //= boot\n",
    });
});

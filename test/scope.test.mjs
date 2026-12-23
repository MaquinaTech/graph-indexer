/**
 * What a bare name, or `this`, means where it stands: the import of the function around it, the
 * variable of the loop, the function of the same block, a type parameter, an HTML tag. Every line
 * that uses a definition carries its name in a trailing comment (see checkUses).
 */
import { test } from 'node:test';
import { checkUses } from './helpers.mjs';

test('python: an import inside a function comes before the module\'s, and the last of two before the first', (t) => checkUses(t, {
    'm.py': 'def x():\n    pass\n\ndef load():\n    pass\n\ndef b():\n    pass\n\ndef dup():\n    pass\n',
    'n.py': 'def x():\n    pass\n\ndef b():\n    pass\n\ndef dup():\n    pass\n',
    'use.py': `from m import x, load
from m import dup
from n import dup

def local():
    from n import x
    x()  #= n.py:x

def outer():
    x()  #= m.py:x
    dup()  #= n.py:dup

def load_here():
    from n import b as own
    own()  #= n.py:b

def own():
    pass

own()  #= own
`,
    'stars.py': `from m import *
from n import *
b()  #= n.py:b
load()  #= load
`,
}, { unused: ['m.py:b', 'm.py:dup'] }));

test('python: the variable of a loop or a comprehension is no import of that name', (t) => checkUses(t, {
    'm.py': 'def load():\n    pass\n\ndef save():\n    pass\n\ndef pick():\n    pass\n',
    'use.py': `from m import load, save, pick

def loops(xs):
    for load in xs:
        load()

def lists(xs):
    done = [save() for save in xs]
    save()  #= save
    return done, {k: pick(v) for k, pick in xs}

def calls():
    load()  #= load
    pick()  #= pick
`,
}));

test('rust: a use inside a function comes before the module\'s', (t) => checkUses(t, {
    'Cargo.toml': '[package]\nname = "k"\n',
    'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\n',
    'src/a.rs': 'pub fn go() {}\n',
    'src/b.rs': 'pub fn go() {}\n',
    'src/c.rs': `use crate::b::go;
fn h() {
    use crate::a::go;
    go(); //= src/a.rs:go
}
fn i() {
    go(); //= src/b.rs:go
}
fn j() { use crate::a::go; go(); } //= src/a.rs:go
`,
}));

test('tsx: a lowercase tag is HTML, whatever function has its name', (t) => checkUses(t, {
    'dom.ts': 'export function input() {}\nexport function p() {}\n',
    'form.tsx': `import { input } from './dom';
const label = (s: string) => s.toUpperCase();
const Row = () => null;
export function Form() {
  input(); //= input
  return <form>
    <label>{label('a')}</label> {/* //= label
    */}
    <input />
    <Row /> {/* //= Row
    */}
    <p>x</p>
  </form>;
}
`,
}, { unused: ['p'] }));

test('typescript: a function given to a property takes no bare name', (t) => checkUses(t, {
    'util.ts': 'export function extend(a: any, b: any) { return { ...a, ...b }; }\n',
    'init.ts': `import { extend } from './util';
export function initExtend(Vue: any) {
  Vue.extend = function (opts: any) {
    return extend({}, opts); //= util.ts:extend
  };
}
declare const app: any;
app.extend = function (x: any) { return extend(x, x); }; //= util.ts:extend
`,
}, { unused: ['initExtend.Vue.extend', 'app.extend'] }));

test('typescript: `this` in a method of an object literal is that object', (t) => checkUses(t, {
    'job.ts': `export class Job {
  tick() {}
  start() {
    const timer = {
      tick() { return 1; },
      run() { return this.tick(); },
      go: function () { this.tick(); },
      later: () => this.tick(), //= Job.tick
      deep() { return [1].map(() => this.tick()); },
    };
    timer.run();
    this.tick(); //= Job.tick
  }
}
`,
}));

test('typescript: functions of one name in sibling callbacks and blocks are different ones', (t) => checkUses(t, {
    'a.test.ts': `import { open } from './open';
describe('a', () => {
  function setup() { return 1; }
  it('x', () => { setup(); }); //= a.test.ts:setup
});
describe('b', () => {
  it('y', () => { open(); }); //= open.ts:open
});
describe('c', () => {
  const open = () => 3;
  open(); //= a.test.ts:open
});
declare function describe(s: string, f: () => void): void;
declare function it(s: string, f: () => void): void;
`,
    'open.ts': 'export function open() {}\n',
    'b.ts': `export function real(on: boolean) {
  if (on) {
    const fmt = (s: string) => s; return fmt('a');
  }
  return other(1);
  function other(n: string): string;
  function other(n: number): string;
  function other(n: any) { return String(n); }
}
`,
}));

test('typescript: two functions of one name: each call goes to the one of its block', async (t) => {
    const { intel } = await checkUses(t, {
        'b.ts': `export function real(on: boolean) {
  if (on) {
    const fmt = (s: string) => s;
    return fmt('a');
  } else {
    const fmt = (s: string) => s + '!';
    return fmt('b');
  }
}
describe('a', () => { const setup = () => 1; it('x', () => { setup(); }); });
describe('b', () => { const setup = () => 2; it('y', () => { setup(); }); });
declare function describe(s: string, f: () => void): void;
declare function it(s: string, f: () => void): void;
`,
    });
    const bound = intel.store.all("SELECT r.line, s.start_line AS def FROM refs r JOIN symbols s ON s.id = r.dst_id WHERE r.name IN ('fmt', 'setup') ORDER BY r.line");
    t.assert.deepEqual(bound.map(r => [r.line, r.def]), [[4, 3], [7, 6], [10, 10], [11, 11]]);
});

test('typescript: the members of a named class expression are its holder\'s', (t) => checkUses(t, {
    'cls.ts': `class Base { ping() {} }
export const Named = class Named extends Base { //= Base
  hi() { this.ping(); } //= Base.ping
};
export const Held = class Inner extends Base { //= Base
  hm() { return new Inner(); } //= Held
};
export function use() {
  new Named().hi(); //= Named Named.hi
  new Named().ping(); //= Named Base.ping
  new Held().hm(); //= Held Held.hm
}
`,
}));

test('typescript: a type parameter is no type of that name', (t) => checkUses(t, {
    'item.ts': 'export interface Item { id: number }\nexport interface Point { x: number }\n',
    'use.ts': `import { Item } from './item';
export function first<Item>(xs: Item[]): Item { return xs[0]; }
export function id(x: Item): number { return x.id; } //= Item Item.id
export class Box<Point> { at?: Point; }
export type Get<T> = T extends Array<infer Item> ? Item : never;
`,
}, { unused: ['Point'] }));

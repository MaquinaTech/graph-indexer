/**
 * Forms of each language that were not read, or read as something else: a Rust method named like a
 * field, Java records and enum bodies, private fields and enum members of TypeScript, names a Python
 * module binds in nested blocks. Every line that uses a definition carries its name in a trailing
 * comment (see checkUses).
 */
import { test } from 'node:test';
import { checkUses, makeRepo, rmrf } from './helpers.mjs';
import { renameSymbol } from '../src/query/rename.mjs';

test('rust: a call names the method, a read the field of the same name', async (t) => {
    const { intel } = await checkUses(t, {
        'Cargo.toml': '[package]\nname = "k"\n',
        'src/main.rs': `struct User { name: String, age: u32, run: fn(u32) }
impl User {
    fn new(name: String, age: u32, run: fn(u32)) -> Self { User { name, age, run } }
    fn name(&self) -> &str { &self.name }
    fn age(&self) -> u32 { self.age }
}
fn greet(u: &User) -> usize { u.name().len() }
fn main() {
    let u = User::new("a".into(), 3, |_| {});
    println!("{} {}", greet(&u), u.age());
    (u.run)(u.age);
    let s = u.name.clone();
}
`,
    });
    const at = (kind) => intel.store.all('SELECT r.line, r.name FROM refs r JOIN symbols s ON s.id = r.dst_id WHERE s.kind = ? ORDER BY r.line, r.col', kind).map(r => r.line + ' ' + r.name);
    t.assert.deepEqual(at('method').filter(x => !/new$/.test(x)), ['7 name', '10 age']);
    t.assert.deepEqual(at('field').filter(x => !x.startsWith('3 ')), ['4 name', '5 age', '11 run', '11 age', '12 name']);
});

test('java: records, constants of interfaces, elements of annotations', (t) => checkUses(t, {
    'a/Point.java': `package a;
record Point(int x, int y) {
    Point { if (x < 0) throw new IllegalArgumentException(); } //= Point.x
    int sum() { return x + y; } //= Point.x Point.y
}
`,
    'a/Limits.java': 'package a;\ninterface Limits { int MAX_ROWS = 10; }\n',
    'a/Named.java': 'package a;\n@interface Named { String label() default ""; }\n',
    'a/Use.java': `package a;
class Use implements Limits { //= Limits
    static final int SIDE = 4;
    @Named(label = "f") //= Named Named.label
    int f(Point p) { //= Point
        int n = MAX_ROWS + Limits.MAX_ROWS; //= Limits Limits.MAX_ROWS
        return p.x() + n; //= Point.x
    }
}
`,
}));

test('java: a method of an enum and what its constants override are one family', async (t) => {
    const { intel } = await checkUses(t, {
        'a/Op.java': `package a;
public enum Op {
    ADD { int apply(int x) { return x + 1; } },
    NOP;
    int apply(int x) { return x; }
    static int go(Op o) { return o.apply(1); } //= Op Op.apply
}
`,
    });
    const id = intel.store.get("SELECT id FROM symbols WHERE qname = 'Op.ADD.apply'").id;
    const all = [...intel.references(id, {}).groups.values()].flat();
    t.assert.ok(all.some(r => r.line === 6), 'a call through the enum may run what the constant overrides');
    const plan = await renameSymbol(intel, { symbol: 'Op.apply', newName: 'run' });
    t.assert.deepEqual(plan.edits?.map(e => e.line ?? e).sort(), [3, 5, 6], JSON.stringify(plan).slice(0, 600));
});

test('java: a name of another class is not the one asked for', async (t) => {
    const { CodeIntel } = await import('../src/query/intel.mjs');
    const root = makeRepo({ 'a/Use.java': 'package a;\nclass Sq { int len; }\nclass Use { static final int SIDE = 4; }\n' });
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    t.assert.deepEqual(intel.findSymbols('Sq.side').matches, []);
    t.assert.equal(intel.findSymbols('side').matches[0]?.qname, 'Use.SIDE');
});

test('typescript: private fields, members of an enum, nested patterns, names beyond ASCII', async (t) => {
    const { intel } = await checkUses(t, {
        'p.ts': `export class P {
  #n = 1;
  get() { return this.#n; } //= P.#n
  #inc() { this.#n++; this.#inc(); } //= P.#n P.#inc
}
export enum Color { Red, Green = 2, 'x-y' = 3 }
const cfg: any = {};
export const { deep: { inner1, more: [first1] }, list: [a1, ...rest1] } = cfg; //= cfg
export const ñame = 1;
export function use() {
  return [inner1, first1, a1, rest1, ñame + 1]; //= inner1 first1 a1 rest1 ñame
}
`,
        'q.ts': `import { Color } from './p';
export const c = Color.Red; //= Color Color.Red
export function pick(k: Color) { return k === Color.Green; } //= Color Color.Green
`,
    });
    t.assert.equal(intel.findSymbols('P.#n').matches[0]?.qname, 'P.#n');
    t.assert.equal(intel.findSymbols('P#get').matches[0]?.qname, 'P.get');
});

test('python: names a module binds in nested blocks', (t) => checkUses(t, {
    'consts.py': `import sys
xs = [1, 2, 3]
if sys.platform:
    if sys.version_info:
        DEEP = 1
for i in xs:  #= xs
    EACH = i
[L1, L2] = xs  #= xs
head, *REST = xs  #= xs
A = B = C = 1
while not xs:  #= xs
    LOOPED = 1
def f():
    inner = 1
    return DEEP + EACH + L1 + L2 + len(REST) + C + LOOPED  #= DEEP EACH L1 L2 REST C LOOPED
`,
}));

test('kotlin: `Box::area` names the member of Box', (t) => checkUses(t, {
    'A.kt': `class Box { fun area() = 1 }
fun area(b: Box) = 2 //= Box
fun f(b: Box) { //= Box
    listOf(b).map(Box::area) //= Box.area
    listOf(b).map(::area) //= area
}
`,
}));

test('c#: a call through `?.`', (t) => checkUses(t, {
    'B.cs': `class Box {
    public int Calc() { return 1; }
    public Box Next; //= Box
    static void M(Box b) { //= Box
        b?.Calc(); //= Box.Calc
        b.Next?.Calc(); //= Box.Calc
    }
}
`,
}));

test('scala: a method called without parentheses', (t) => checkUses(t, {
    'B.scala': `class Box {
  def bump: Int = 1
  def size(): Int = 2
}
object Main {
  def go(b: Box): Int = b.bump + b.size() //= Box.bump Box.size
}
`,
}));

test('a file with one long literal is no minified file', async (t) => {
    const { looksMinified } = await import('../src/index/discover.mjs');
    const code = 'def helper():\n    return DATA\n\ndef other():\n    return helper()\n';
    t.assert.equal(looksMinified(`DATA = "${'QUJD'.repeat(1800)}"\n` + code), false);
    t.assert.equal(looksMinified('/* v1 */\n' + 'var a=1;function b(){return a}'.repeat(400)), true);
    t.assert.equal(looksMinified('/* v1 */\n' + 'var a="x";function b(){return "y"+a}'.repeat(400)), true);
});

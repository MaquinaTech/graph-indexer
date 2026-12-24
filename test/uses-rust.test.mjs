/**
 * Rust: which definition each use reaches, for the ways of writing one that rust-analyzer counts and an index of names misses:
 * the fields a value, a literal or a pattern names, the variants of an enum, what a closure, a tuple or a slice hands out. The
 * expected uses are written in the sources (see checkUses): each definition is used on its marked lines and nowhere else, and
 * types with members of the same names stand by to catch a guess.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUses } from './helpers.mjs';

const CARGO = { 'Cargo.toml': '[package]\nname = "m"\nversion = "0.1.0"\n' };

test('rust: fields read, given in a literal or taken by a pattern, and a getter of the same name', (t) => checkUses(t, {
    ...CARGO,
    'src/conf.rs': `pub const LIMIT: usize = 1;
pub const MAX_LEN: usize = LIMIT * 2; //= LIMIT
pub struct Config { pub pretty: bool, pub depth: usize }
pub struct Other { pub pretty: bool }
impl Config { pub fn make() -> Config { Config { pretty: false, depth: LIMIT } } } //= Config Config.pretty Config.depth LIMIT
`,
    'src/lib.rs': `pub mod conf;
use conf::{Config, Other, MAX_LEN};
pub struct Core { config: Config, len: usize, all: Vec<Config> } //= Config
impl Core { //= Core
    const SIZE: usize = 3;
    pub fn len(&self) -> usize { self.len } //= Core.len
    pub fn go(&mut self, other: Other) -> bool { //= Other
        self.len = 4; //= Core.len
        let n = self.len() + self.len + Self::SIZE; //= Core.len Core.SIZE
        if self.config.pretty && n > conf::LIMIT { return true; } //= Core.config Config.pretty LIMIT
        let Config { pretty, depth: d } = &self.config; //= Config Config.pretty Config.depth Core.config
        let c = Config { pretty: *pretty, depth: MAX_LEN + d }; //= Config Config.pretty Config.depth MAX_LEN
        println!("{} {}", c.depth, self.all[0].depth); //= Config.depth Core.all
        for x in &self.all { drop(x.pretty); } //= Core.all Config.pretty
        let ys: Vec<_> = self.all.iter().map(|x| x.depth).collect(); //= Core.all Config.depth
        let f = Config::make; //= Config Config.make
        other.pretty //= Other.pretty
    }
}
`,
}));

test('rust: a field and the method that reads it, under one name', async (t) => {
    const { intel } = await checkUses(t, {
        ...CARGO,
        'src/lib.rs': `pub struct Core { len: usize }
impl Core {
    pub fn len(&self) -> usize { self.len }
    pub fn go(&mut self) -> usize { self.len = 4; self.len() }
    pub fn both(&self) -> usize { self.len }
}
`,
    });
    const lines = (kind) => {
        const { id } = intel.store.get('SELECT id FROM symbols WHERE qname = ? AND kind = ?', 'Core.len', kind);
        return [...intel.references(id).groups.values()].flat().map(r => `${r.line}:${r.kind}`).sort();
    };
    assert.deepEqual(lines('field'), ['3:read', '4:read', '5:read']);
    assert.deepEqual(lines('method'), ['4:call']);
});

test('rust: variants by their enum, by a glob and with fields', (t) => checkUses(t, {
    ...CARGO,
    'src/kinds.rs': `pub enum Shape { Empty, Round(i32), Square { side: i32 } }
pub enum Tone { Empty, Round(i32) }
impl Shape { pub fn sides(&self) -> i32 { 1 } } //= Shape
impl Tone { pub fn sides(&self) -> i32 { 2 } } //= Tone
`,
    'src/lib.rs': `pub mod kinds;
use kinds::Shape::{self, *};
use kinds::Tone;
fn area(s: &Shape) -> i32 { //= Shape
    match s {
        Empty => 0, //= Shape.Empty
        Round(r) => *r, //= Shape.Round
        Square { side } => side * side, //= Shape.Square Shape.Square.side
    }
}
fn other(s: Shape, t: Tone) -> i32 { //= Shape Tone
    if let Shape::Square { side: n } = s { return n; } //= Shape Shape.Square Shape.Square.side
    let made = Shape::Square { side: 2 }; //= Shape Shape.Square Shape.Square.side
    let v: Vec<Shape> = [1, 2].iter().map(|n| Shape::Round(*n)).collect(); //= Shape Shape.Round
    match t { Tone::Empty => 1, Tone::Round(x) => x + made.sides() + v[0].sides() } //= Tone Tone.Empty Tone.Round Shape.sides
}
fn direct() -> i32 { Shape::Empty.sides() + Shape::Round(1).sides() } //= Shape Shape.Empty Shape.Round Shape.sides
`,
}, { unused: ['Tone.sides'] }));

const ITEMS = `pub struct Item { pub name: String, pub kids: Vec<Item> }
pub struct Other { pub name: String, pub kids: Vec<Other> }
impl Item { pub fn run(&self) {} pub fn all(&self) -> &[Item] { &self.kids[1..] } }
impl Other { pub fn run(&self) {} }
`;

test('rust: slices, iterators and what an Option holds', (t) => checkUses(t, {
    ...CARGO, 'src/items.rs': ITEMS,
    'src/lib.rs': `pub mod items;
use items::{Item, Other};
pub fn go(xs: &[Item], ys: Vec<Other>, i: usize) {
    for x in &xs[1..] { x.run(); } //= Item.run
    let rest = &xs[1..];
    rest[0].run(); //= Item.run
    for y in ys[..i].iter().rev() { y.run(); } //= Other.run
    for (n, x) in xs.iter().enumerate() { x.run(); } //= Item.run
    if let Some(x) = xs.first() { x.run(); } //= Item.run
    let v: Vec<&Item> = xs.iter().filter(|x| x.name.len() > 1).collect(); //= Item.name
    v[0].run(); //= Item.run
    let picked = xs.iter().find(|x| x.name == "a").unwrap(); //= Item.name
    picked.run(); //= Item.run
    xs[0].all()[1..][0].run(); //= Item.all Item.run
    let Some(first) = ys.first() else { return };
    first.run(); //= Other.run
    match xs.first() { Some(x) if x.name == "b" => x.run(), Some(_) => {}, None => {} } //= Item.name Item.run
    while let Some(y) = ys.iter().next() { y.run(); } //= Other.run
}
`,
}, { unused: ['Other.name', 'Other.kids'] }));

test('rust: pairs, taken apart by a pattern or by the parameters of a closure', (t) => checkUses(t, {
    ...CARGO, 'src/items.rs': ITEMS,
    'src/lib.rs': `pub mod items;
use items::{Item, Other};
use std::collections::HashMap;
pub struct Store { by_name: HashMap<String, Item>, pairs: Vec<(Other, Item)> }
fn both() -> (Other, Item) { todo!() }
fn maybe() -> Option<(Item, Other)> { None }
impl Store {
    fn go(&self, xs: &[Item], ys: &[Other]) {
        for (_, x) in &self.by_name { x.run(); } //= Store.by_name Item.run
        for (o, _) in &self.pairs { o.run(); } //= Store.pairs Other.run
        let (_, z) = both(); //= both
        z.run(); //= Item.run
        self.pairs.iter().for_each(|(o, _)| { o.run(); }); //= Store.pairs Other.run
        self.by_name.iter().filter(|(_, x)| x.name.is_empty()).for_each(|(_, x)| x.run()); //= Store.by_name Item.name Item.run
        xs.iter().zip(ys).map(|(_, y)| { y.run() }); //= Other.run
        xs.iter().zip(ys.iter()).enumerate().for_each(|(i, (x, _))| { x.run(); }); //= Item.run
        if let Some((x, _)) = maybe() { x.run(); } //= maybe Item.run
    }
}
`,
}, { unused: ['Other.name'] }));

test('rust: an associated type does not stand for the type that declares it', (t) => checkUses(t, {
    ...CARGO,
    'src/lib.rs': `pub trait Serializer { type Map; fn map(self) -> Self::Map; }
pub struct Plain;
pub struct Compound { next: i32 }
pub struct Holder { next: i32 }
impl Serializer for Plain { //= Serializer Plain
    type Map = Compound; //= Compound
    fn map(self) -> Self::Map { Compound { next: 1 } } //= Compound Compound.next
}
impl Compound { fn end(&self) -> i32 { self.next } } //= Compound Compound.next
impl Holder { fn end(&self) -> i32 { self.next } } //= Holder Holder.next
fn use_it(p: Plain) -> i32 { p.map().end() } //= Plain Serializer.map Plain.map Compound.end
`,
}, { unused: ['Holder.end'] }));

/**
 * Rust values that carry the arguments their type is written with (`w: Wrapper<Item>`: `w.get()`
 * is an Item), what a type dereferences to or is another name of, modules written in place and
 * `super::` paths. Each case is a reference rust-analyzer counted (bench/eval-graph-rust.mjs) and
 * the index missed or misplaced in tokio, ripgrep or bytes.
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
    /** Lines in `file` that reference the definition at `path:line` (exact references, no family). */
    return (target, file) => {
        const [p, l] = target.split(':');
        const s = intel.store.get('SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.name_line = ?', p, Number(l));
        assert.ok(s, `no symbol at ${target}`);
        return [...intel.references(s.id, { family: false }).groups.values()].flat().filter(r => r.path === file && r.kind !== 'import').map(r => r.line).sort((a, b) => a - b);
    };
}

const CARGO = '[package]\nname = "app"\n';

test('rust: a value has the type arguments its field, its result, its parameter or its local is declared with', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'pub struct Wrapper<T> { pub inner: T, items: Vec<T> }',                         // 1
            'impl<T> Wrapper<T> {',                                                          // 2
            '    pub fn get(&self) -> &T { &self.inner }',                                   // 3
            '    pub fn first(&self) -> Option<&T> { self.items.first() }',                  // 4
            '    pub fn all(&self) -> &[T] { &self.items }',                                 // 5
            '    pub fn run(&self) {}',                                                      // 6
            '}',                                                                             // 7
            'pub struct Item;',                                                              // 8
            'impl Item { pub fn run(&self) {} }',                                            // 9
            'pub struct Other;',                                                             // 10
            'impl Other { pub fn run(&self) {} }',                                           // 11
            'pub struct Pair<K, V> { pub key: K, pub value: V }',                            // 12
            'impl<K, V> Pair<K, V> { pub fn val(&self) -> &V { &self.value } }',             // 13
            'pub struct Holder { w: Wrapper<Item>, p: Pair<Other, Item>, deep: Wrapper<Wrapper<Other>> }', // 14
            'impl Holder {',                                                                 // 15
            '    pub fn make() -> Wrapper<Other> { todo!() }',                               // 16
            '    pub fn go(&self) {',                                                        // 17
            '        self.w.get().run();',                                                   // 18 Item
            '        self.w.inner.run();',                                                   // 19 Item
            '        self.w.run();',                                                         // 20 Wrapper
            '        self.p.val().run();',                                                   // 21 Item
            '        self.p.key.run();',                                                     // 22 Other
            '        self.deep.get().get().run();',                                          // 23 Other
            '        self.deep.inner.run();',                                                // 24 Wrapper
            '        Holder::make().get().run();',                                           // 25 Other
            '        if let Some(i) = self.w.first() { i.run(); }',                          // 26 Item
            '        for i in self.w.all() { i.run(); }',                                    // 27 Item
            '    }',                                                                         // 28
            '}',                                                                             // 29
            'pub fn free(w: &Wrapper<Item>, p: Pair<Item, Other>) {',                        // 30
            '    w.get().run();',                                                            // 31 Item
            '    p.key.run();',                                                              // 32 Item
            '    p.val().run();',                                                            // 33 Other
            '    let x: Wrapper<Other> = Holder::make();',                                   // 34
            '    x.inner.run();',                                                            // 35 Other
            '}',                                                                             // 36
            '',
        ].join('\n'),
    });
    assert.deepEqual(at('src/lib.rs:9', 'src/lib.rs'), [18, 19, 21, 26, 27, 31, 32]);
    assert.deepEqual(at('src/lib.rs:11', 'src/lib.rs'), [22, 23, 25, 33, 35]);
    assert.deepEqual(at('src/lib.rs:6', 'src/lib.rs'), [20, 24]);
});

test('rust: a value has the members of what its type dereferences to, and of what its type is another name of', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'use std::ops::Deref;',                                                          // 1
            'pub struct Lock<T> { value: T }',                                               // 2
            'impl<T> Lock<T> { pub fn lock(&self) -> Guard<\'_, T> { Guard { r: &self.value } } }', // 3
            'pub struct Guard<\'a, T> { r: &\'a T }',                                        // 4
            'impl<\'a, T> Deref for Guard<\'a, T> {',                                        // 5
            '    type Target = T;',                                                          // 6
            '    fn deref(&self) -> &T { self.r }',                                          // 7
            '}',                                                                             // 8
            'impl<\'a, T> Guard<\'a, T> { pub fn unlock(self) {} }',                         // 9
            'pub struct List<A, B> { a: A, b: B }',                                          // 10
            'impl<A, B> List<A, B> {',                                                       // 11
            '    pub fn remove(&mut self) {}',                                               // 12
            '    pub fn unlock(&self) {}',                                                   // 13
            '}',                                                                             // 14
            'pub struct Other;',                                                             // 15
            'impl Other { pub fn remove(&mut self) {} }',                                    // 16
            'type Waiters = List<u8, Other>;',                                               // 17
            'pub struct State { queue: Waiters, spare: Other }',                             // 18
            'pub struct Shared { state: Lock<State>, list: Lock<List<u8, u8>> }',            // 19
            'impl Shared {',                                                                 // 20
            '    fn shard(&self) -> Guard<\'_, List<u8, u8>> { self.list.lock() }',          // 21
            '    pub fn go(&self) {',                                                        // 22
            '        let mut state = self.state.lock();',                                    // 23
            '        state.queue.remove();',                                                 // 24 List (through the guard, then the alias)
            '        state.spare.remove();',                                                 // 25 Other
            '        self.state.lock().unlock();',                                           // 26 Guard (its own, before what it dereferences to)
            '        let mut list = self.shard();',                                          // 27
            '        list.remove();',                                                        // 28 List
            '        self.shard().unlock();',                                                // 29 Guard
            '    }',                                                                         // 30
            '}',                                                                             // 31
            '',
        ].join('\n'),
    });
    assert.deepEqual(at('src/lib.rs:12', 'src/lib.rs'), [24, 28]);
    assert.deepEqual(at('src/lib.rs:16', 'src/lib.rs'), [25]);
    assert.deepEqual(at('src/lib.rs:9', 'src/lib.rs'), [26, 29]);
    assert.deepEqual(at('src/lib.rs:13', 'src/lib.rs'), []);
});

test('rust: a type parameter of the place where a type is written is not an argument: its bound stands', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'pub trait Semaphore {',                                                         // 1
            '    fn close(&self);',                                                          // 2
            '}',                                                                             // 3
            'pub struct Chan<T, S> { value: T, semaphore: S }',                              // 4
            'pub struct Tx<T, S: Semaphore> { inner: Chan<T, S> }',                          // 5
            'impl<T, S: Semaphore> Tx<T, S> {',                                              // 6
            '    pub fn go(&self) { self.inner.semaphore.close(); }',                        // 7
            '}',                                                                             // 8
            'pub struct Unbounded;',                                                         // 9
            'impl Semaphore for Unbounded {',                                                // 10
            '    fn close(&self) {}',                                                        // 11
            '}',                                                                             // 12
            'pub struct S;',                                                                 // 13
            'impl S {',                                                                      // 14
            '    pub fn close(&self) {}',                                                    // 15
            '}',                                                                             // 16
            'pub fn free<S: Semaphore>(c: &Chan<u8, S>, d: &Chan<u8, Unbounded>) {',         // 17
            '    c.semaphore.close();',                                                      // 18 the trait's
            '    d.semaphore.close();',                                                      // 19 Unbounded's
            '}',                                                                             // 20
            '',
        ].join('\n'),
    });
    // (a call of an implementation is a reference of the method the trait declares, as rust-analyzer counts it)
    assert.deepEqual(at('src/lib.rs:2', 'src/lib.rs'), [7, 18, 19]);
    assert.deepEqual(at('src/lib.rs:11', 'src/lib.rs'), [19]);
    assert.deepEqual(at('src/lib.rs:15', 'src/lib.rs'), []);
});

test('rust: an argument named by a path of another crate is not the type of that name here', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'use std::ops::Deref;',                                                          // 1
            'pub struct Evented<E> { io: E }',                                               // 2
            'impl<E> Deref for Evented<E> {',                                                // 3
            '    type Target = E;',                                                          // 4
            '    fn deref(&self) -> &E { &self.io }',                                        // 5
            '}',                                                                             // 6
            'impl<E> Evented<E> { pub fn get(&self) -> &E { &self.io } }',                   // 7
            'pub struct Receiver { io: Evented<mio_pipe::Receiver>, own: Evented<Sender> }', // 8
            'pub struct Sender;',                                                            // 9
            'impl Sender { pub fn as_raw_fd(&self) -> i32 { 0 } }',                          // 10
            'impl Receiver {',                                                               // 11
            '    pub fn as_raw_fd(&self) -> i32 { self.io.get().as_raw_fd() }',              // 12 mio's
            '    pub fn other(&self) -> i32 { self.own.get().as_raw_fd() }',                 // 13 Sender's
            '}',                                                                             // 14
            '',
        ].join('\n'),
    });
    assert.deepEqual(at('src/lib.rs:12', 'src/lib.rs'), []);
    assert.deepEqual(at('src/lib.rs:10', 'src/lib.rs'), [13]);
});

test('rust: a module written in place has its own items first, and `super::` names what is around it', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'mod child;',                                                                    // 1
            'pub fn check(n: u8) -> bool { n > 0 }',                                         // 2
            'fn hidden() {}',                                                                // 3
            'pub struct Top;',                                                               // 4
            'impl Top { pub fn new() -> Top { Top } }',                                      // 5
            'mod tests {',                                                                   // 6
            '    fn check(s: &str) -> bool { super::check(s.len() as u8) }',                 // 7
            '    fn various() {',                                                            // 8
            '        assert!(check("a"));',                                                  // 9
            '        let _ = super::Top::new();',                                            // 10
            '    }',                                                                         // 11
            '    mod inner {',                                                               // 12
            '        fn go() { super::check("b"); super::super::check(1); }',                // 13
            '    }',                                                                         // 14
            '}',                                                                             // 15
            '',
        ].join('\n'),
        'src/child.rs': [
            'pub struct Buf;',                                                               // 1
            'impl Buf {',                                                                    // 2
            '    pub fn advance(&mut self) { super::hidden(); }',                            // 3
            '    pub fn put<T: super::Marker>(&mut self, _t: T) {}',                         // 4
            '}',                                                                             // 5
            '',
        ].join('\n'),
        'src/marker.rs': 'pub trait Marker {}\n',
    });
    assert.deepEqual(at('src/lib.rs:2', 'src/lib.rs'), [7, 13]);
    assert.deepEqual(at('src/lib.rs:7', 'src/lib.rs'), [9, 13]);
    assert.deepEqual(at('src/lib.rs:5', 'src/lib.rs'), [10]);
    assert.deepEqual(at('src/lib.rs:3', 'src/child.rs'), [3]);
});

test('rust: what an iterator is declared to yield is what a loop over it holds', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'pub struct Haystack;',                                                          // 1
            'impl Haystack { pub fn path(&self) -> u8 { 0 } }',                              // 2
            'pub struct Other;',                                                             // 3
            'impl Other { pub fn path(&self) -> u8 { 1 } }',                                 // 4
            'pub struct Args;',                                                              // 5
            'impl Args {',                                                                   // 6
            '    pub fn sort<\'a>(&self) -> Box<dyn Iterator<Item = Haystack> + \'a> { todo!() }', // 7
            '    pub fn walk(&self) -> impl Iterator<Item = Other> { std::iter::empty() }',  // 8
            '}',                                                                             // 9
            'pub fn run(args: &Args) {',                                                     // 10
            '    for h in args.sort() { h.path(); }',                                        // 11
            '    for o in args.walk() { o.path(); }',                                        // 12
            '}',                                                                             // 13
            '',
        ].join('\n'),
    });
    assert.deepEqual(at('src/lib.rs:2', 'src/lib.rs'), [11]);
    assert.deepEqual(at('src/lib.rs:4', 'src/lib.rs'), [12]);
});

// —— found by the independent review of this round ——

test('rust: `super::name` is an item of the module above, never a method of an `impl` written there', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'mod child;',                                                                    // 1
            'mod util;',                                                                     // 2
            'use crate::util::load;',                                                        // 3
            'pub struct Parser;',                                                            // 4
            'impl Parser {',                                                                 // 5
            '    pub fn parse(&self) {}',                                                    // 6
            '    pub fn load(&self) {}',                                                     // 7
            '    pub fn only(&self) {}',                                                     // 8
            '}',                                                                             // 9
            'fn parse() {}',                                                                 // 10
            'mod tests {',                                                                   // 11
            '    fn go() { super::parse(); super::load(); super::only(); }',                 // 12
            '}',                                                                             // 13
            '',
        ].join('\n'),
        'src/util.rs': 'pub fn load() {}\n',
        'src/child.rs': 'fn go() { super::only(); super::parse(); }\n',
    });
    assert.deepEqual(at('src/lib.rs:10', 'src/lib.rs'), [12]);
    assert.deepEqual(at('src/lib.rs:10', 'src/child.rs'), [1]);
    assert.deepEqual(at('src/util.rs:1', 'src/lib.rs'), [12]);
    assert.deepEqual(at('src/lib.rs:6', 'src/lib.rs'), []);
    assert.deepEqual(at('src/lib.rs:7', 'src/lib.rs'), []);
    assert.deepEqual(at('src/lib.rs:8', 'src/lib.rs'), []);
    assert.deepEqual(at('src/lib.rs:8', 'src/child.rs'), []);
});

test('rust: an `impl` names the type parameters itself: renamed, in another order, or for some arguments only', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'pub struct Item;',                                                              // 1
            'impl Item { pub fn m(&self) {} }',                                              // 2
            'pub struct Other;',                                                             // 3
            'impl Other { pub fn m(&self) {} }',                                             // 4
            'pub struct Pair<A, B> { a: A, b: B }',                                          // 5
            'impl<B, A> Pair<B, A> {',                                                       // 6
            '    pub fn first(&self) -> &B { &self.a }',                                     // 7
            '    pub fn second(&self) -> &A { &self.b }',                                    // 8
            '}',                                                                             // 9
            'pub struct Wrapper<T> { pub inner: T }',                                        // 10
            'impl<U> Wrapper<U> { pub fn get(&self) -> &U { &self.inner } }',                // 11
            'impl<T> Wrapper<T> { pub fn m(&self) {} }',                                     // 12
            'impl<T> Wrapper<Wrapper<T>> { pub fn flat(&self) -> Wrapper<T> { todo!() } }',  // 13
            'pub fn go(p: &Pair<Item, Other>, w: &Wrapper<Other>, b: &Wrapper<Wrapper<Other>>) {', // 14
            '    p.first().m();',                                                            // 15 Item
            '    p.second().m();',                                                           // 16 Other
            '    w.get().m();',                                                              // 17 Other
            '    b.flat().inner.m();',                                                       // 18 Other, not read: never Wrapper
            '}',                                                                             // 19
            '',
        ].join('\n'),
    });
    assert.deepEqual(at('src/lib.rs:2', 'src/lib.rs'), [15]);
    assert.deepEqual(at('src/lib.rs:4', 'src/lib.rs').filter(l => l !== 18), [16, 17]);
    assert.deepEqual(at('src/lib.rs:12', 'src/lib.rs'), []);
});

test('rust: the methods of an iterator are the standard library\'s, and only the `Target` of `Deref` is dereferenced to', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/lib.rs': [
            'pub trait Storage { fn for_each(&self); }',                                     // 1
            'pub struct Event;',                                                             // 2
            'impl Storage for Vec<Event> {',                                                 // 3
            '    fn for_each(&self) {}',                                                     // 4
            '}',                                                                             // 5
            'pub struct Item;',                                                              // 6
            'impl Item { pub fn m(&self) {} }',                                              // 7
            'pub fn items() -> impl Iterator<Item = Item> { std::iter::empty() }',           // 8
            'pub fn all<I: Iterator<Item = Item>>(iter: I) {',                               // 9
            '    iter.for_each(|i| i.m());',                                                 // 10
            '    items().for_each(|i| i.m());',                                              // 11
            '    for i in items() { i.m(); }',                                               // 12
            '}',                                                                             // 13
            'pub trait Tr { type Target; }',                                                 // 14
            'pub struct Two;',                                                               // 15
            'impl Tr for Two { type Target = Item; }',                                       // 16
            'pub fn two(t: &Two) { t.m(); }',                                                // 17
            '',
        ].join('\n'),
    });
    assert.deepEqual(at('src/lib.rs:4', 'src/lib.rs'), []);
    assert.deepEqual(at('src/lib.rs:7', 'src/lib.rs').filter(l => l === 12 || l === 17), [12]);
});

test('rust: a module written in place sees its own items and what its `use` lines name, not the items around it', async (t) => {
    const at = await repo(t, {
        'Cargo.toml': CARGO,
        'src/other.rs': 'pub fn check() {}\npub fn second() {}\n',
        'src/lib.rs': [
            'pub mod other;',
            'pub fn check() {}',                                                         // 2
            'pub fn swap() {}',
            'pub enum Kind { Up, Down }',                                                // 4
            'mod a {',
            '    pub fn check() {}',                                                     // 6
            '    pub fn only() {}',                                                      // 7
            '}',
            'mod b {',
            '    pub fn check() {}',                                                     // 10
            '    pub mod deep {',
            '        use crate::a::check;',
            '        pub fn t() { check() }',                                            // 13
            '    }',
            '    pub mod up {',
            '        use super::check;',
            '        pub fn t() { check() }',                                            // 17
            '    }',
            '}',
            'mod c {',
            '    use helpers::check;',
            '    pub fn t() { check() }',                                                // 22
            '    mod helpers {',
            '        pub fn check() {}',                                                 // 24
            '    }',
            '}',
            'mod d {',
            '    use std::mem::swap;',
            '    pub fn t() { swap() }',                                                 // 29
            '}',
            'mod e {',
            '    use super::*;',
            '    pub fn t() { check() }',                                                // 33
            '}',
            'mod f {',
            '    use super::a::*;',
            '    pub fn t() { check(); only() }',                                        // 37
            '}',
            'mod g {',
            '    use crate::other::{check, second as other_one};',
            '    pub fn t() { check(); other_one() }',                                   // 41
            '}',
            'mod h {',
            '    use super::other::*;',
            '    use super::Kind::*;',
            '    pub fn t() { check(); second(); Up; }',                                 // 46
            '}',
            '',
        ].join('\n'),
    });
    const L = 'src/lib.rs', O = 'src/other.rs';
    assert.deepEqual(at(L + ':2', L), [33]);
    assert.deepEqual(at(L + ':3', L), []);
    assert.deepEqual(at(L + ':6', L), [13, 37]);
    assert.deepEqual(at(L + ':7', L), [37]);
    assert.deepEqual(at(L + ':10', L), [17]);
    assert.deepEqual(at(L + ':24', L), [22]);
    assert.deepEqual(at(O + ':1', L), [41, 46]);
    assert.deepEqual(at(O + ':2', L), [41, 46]);
});

/**
 * Go: which definition each use reaches, for the ways of writing one that go/types counts and an index of names misses: slices,
 * literals that leave their type out, types written in place, a function named through its package, an interface that takes its
 * methods from the standard library. The expected uses are written in the sources (see checkUses): each definition is used on
 * its marked lines and nowhere else, and types with members of the same names stand by to catch a guess.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkUses, writeFile } from './helpers.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { renameSymbol } from '../src/query/rename.mjs';

const MOD = { 'go.mod': 'module example.com/m\n\ngo 1.21\n' };
const ITEM = `package m

type Item struct {
	Name string
	Kids []*Item //= Item
}
type Decoy struct {
	Name string
	Kids []*Decoy
}

func (i *Item) Run()  {} //= Item
func (i *Decoy) Run() {}

func (i *Item) All() []*Item { return i.Kids[1:] } //= Item Item.Kids
`;

test('go: slices of a slice, append, and an index into either', (t) => checkUses(t, {
    ...MOD, 'item.go': ITEM,
    'use.go': `package m

func use(xs []*Item, m map[string][]*Item, arr [3]Item) { //= Item
	for _, x := range xs[1:] {
		x.Run() //= Item.Run
	}
	rest := xs[1:]
	rest[0].Run() //= Item.Run
	for _, y := range m["a"][:2] {
		y.Run() //= Item.Run
	}
	for _, x := range append(xs, xs[0]) {
		x.Run() //= Item.Run
	}
	for _, x := range xs[0].All()[1:] { //= Item.All
		x.Run() //= Item.Run
	}
	last := xs[len(xs)-1]
	last.Run() //= Item.Run
	arr[1].Run() //= Item.Run
}
`,
}, { unused: ['Decoy.Run', 'Decoy.Kids'] }));

test('go: the fields of a literal whose elements leave their type out', (t) => checkUses(t, {
    ...MOD,
    'entry.go': `package m

type entry struct {
	Level int
	Msg   string
}
type decoy struct {
	Level int
	Msg   string
}
type entries []*entry //= entry
type byName map[string]entry //= entry
`,
    'use.go': `package m

func use() {
	_ = []entry{{Level: 1, Msg: "x"}, {Level: 2}} //= entry entry.Level entry.Msg
	_ = map[string]*entry{"a": {Msg: "z"}} //= entry entry.Msg
	_ = [2]entry{{Level: 6}} //= entry entry.Level
	_ = [...]entry{{Level: 7}} //= entry entry.Level
	a := entries{{Level: 1}} //= entries entry.Level
	b := byName{"a": {Msg: "q"}} //= byName entry.Msg
	println(a[0].Msg, b["a"].Level) //= entry.Msg entry.Level
}
`,
}, { unused: ['decoy.Level', 'decoy.Msg'] }));

test('go: a type written in place has the fields written there', (t) => checkUses(t, {
    ...MOD,
    'use.go': `package m

type Decoy struct{ want, Level int }

func use() {
	tests := []struct {
		name string
		want int
	}{
		{name: "a", want: 1}, //= use.name use.want
	}
	for _, tt := range tests {
		println(tt.name, tt.want) //= use.name use.want
	}
	var pld struct {
		Level *int
	}
	println(pld.Level) //= use.Level
	cfg := struct{ Msg string }{Msg: "a"} //= use.Msg
	println(cfg.Msg) //= use.Msg
}
`,
}, { unused: ['Decoy.want', 'Decoy.Level'] }));

test('go: a function or a value of another package, named without a call', (t) => checkUses(t, {
    ...MOD,
    'enc/enc.go': `package enc

const Limit = 3

var Default = 4

func Short(n int) string { return "s" }
func Long(n int) string  { return "l" }
`,
    'main.go': `package main

import "example.com/m/enc"

type Config struct{ Encode func(int) string }

var table = []func(int) string{enc.Short, enc.Long} //= Short Long

func config(b bool) Config {
	c := Config{Encode: enc.Short} //= Short Config.Encode
	c.Encode = enc.Long //= Long Config.Encode
	if b && enc.Limit > enc.Default { //= Limit Default
		return Config{enc.Short} //= Short
	}
	return c
}
`,
}));

test('go: a call through an interface of the standard library, or through one that embeds it, may run the method', async (t) => {
    const { intel, root } = await checkUses(t, {
        ...MOD,
        'w.go': `package m

import (
	"io"
	"net/http"
)

type Writer interface {
	http.ResponseWriter
	http.Flusher
	Size() int
}

type writer struct {
	http.ResponseWriter
	size int
}

func (w *writer) Write(b []byte) (int, error) { w.size += len(b); return 0, nil }
func (w *writer) Flush()                      {}
func (w *writer) Size() int                   { return w.size }

type Decoy struct{}

func (d Decoy) Write(n int) {}
func (d Decoy) Flush() error { return nil }

func use(w Writer, out io.Writer, rw http.ResponseWriter) {
	w.Write(nil) //= writer.Write
	out.Write(nil) //= writer.Write
	rw.Write(nil) //= writer.Write
	w.Flush() //= writer.Flush
	rw.(http.Flusher).Flush() //= writer.Flush
	w.Size() //= writer.Size
	Decoy{}.Write(1) //= Decoy.Write
}
`,
    }, { unused: ['Decoy.Flush'], family: true });
    const text = await callTool(intel, 'find_references', { symbol: 'writer.Write' }, {});
    assert.match(text, /3 of these are calls on Writer \(1\), io\.Writer \(1\), http\.ResponseWriter \(1\), whose Write is declared outside the repository and which writer satisfies: they run writer\.Write only when the value is a writer\./, text);
    // …and what is asked about the method itself says so too: nothing calls it by its own type
    const own = intel.findSymbols('writer.Write').matches[0];
    assert.equal(intel.references(own.id, { family: false }).total, 0);

    // an update of the file that declares the method, and of the one that calls it, leaves what a fresh index would say
    const calls = (name) => { const m = intel.findSymbols(name).matches[0]; return m ? intel.references(m.id).total : null; };
    const text0 = fs.readFileSync(path.join(root, 'w.go'), 'utf8');
    writeFile(root, 'w.go', text0.replace('Flush()                      {}', 'Flush(n int)                 {}').replace('out.Write(nil)', 'out.Read(nil)'));
    await intel.ix.sync();
    // (Flush(int) satisfies neither http.Flusher nor the Writer that embeds it: only rw.Write is left)
    assert.deepEqual([calls('writer.Write'), calls('writer.Flush')], [1, 0]);
    writeFile(root, 'w.go', text0);
    await intel.ix.sync();
    assert.deepEqual([calls('writer.Write'), calls('writer.Flush')], [3, 2]);
});

test('a bare name is its package\'s, whichever file of the package has it; the tests that see it from outside are another package', async (t) => {
    const { intel } = await checkUses(t, {
        'go.mod': 'module example.com/fb\n\ngo 1.22\n',
        'store/store.go': 'package store\n\nconst Fallback = "x"\n\nfunc Pick(n string) string {\n\tif n == "" {\n\t\treturn Fallback //= Fallback\n\t}\n\treturn n\n}\n',
        'store/store_test.go': 'package store\n\nimport "testing"\n\nfunc TestPick(t *testing.T) {\n\tif Pick("") != Fallback { //= store/store.go:Pick Fallback\n\t\tt.Fatal()\n\t}\n}\n',
        'store/out_test.go': 'package store_test\n\nimport (\n\t"testing"\n\n\t"example.com/fb/store"\n)\n\nfunc Pick() int { return 1 }\n\nfunc TestOut(t *testing.T) {\n\t_ = Pick() //= store/out_test.go:Pick\n\t_ = store.Pick("") //= store/store.go:Pick\n}\n',
    });
    // certain, so a rename edits them
    const r = await renameSymbol(intel, { symbol: 'Fallback', newName: 'Backup' });
    assert.deepEqual(r.edits.map(e => `${e.path}:${e.line}`).sort(), ['store/store.go:3', 'store/store.go:7', 'store/store_test.go:6']);
    assert.deepEqual(r.skipped, []);
});

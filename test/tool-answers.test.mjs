/**
 * What the tools say, where an agent session went wrong on it: a same-name use counted without its
 * line, a caller listed without its second call, an argument under another name dropped in silence,
 * code shown with other indentation than the file's.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool, normalizeArgs } from '../src/mcp/tools.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

const FILES = {
    'go.mod': 'module example.com/app\n\ngo 1.21\n',
    'tls/policy.go': `package tls

type Provisioner interface {
	Provision(app string) error
}

type Policy struct{}

func (p *Policy) Provision(app string) error {
	return nil
}

type Loader struct{}

func (l *Loader) Provision(app string) error {
	return nil
}

func (l *Loader) Reset() {}

func testOnly() {}
`,
    'tls/app.go': `package tls

type App struct {
	base  *Policy
	extra []*Policy
}

func (a *App) Start() error {
	if err := a.base.Provision("a"); err != nil {
		return err
	}
	for _, p := range a.extra {
		if err := p.Provision("b"); err != nil {
			return err
		}
	}
	return nil
}

func provisionAll(ps []Provisioner) {
	for _, p := range ps {
		_ = p.Provision("c")
	}
}

func load(l *Loader) error {
	return l.Provision("d")
}
`,
    'tls/policy_test.go': `package tls

import "testing"

func TestReset(t *testing.T) {
	l := &Loader{}
	l.Reset()
	testOnly()
}

func TestTable(t *testing.T) {
	tests := []struct {
		name string
		pol  *Policy
	}{}
	for _, tc := range tests {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			_ = tc.pol.Provision("e")
		})
	}
	for i := range tests {
		_ = tests[i].pol.Provision("f")
	}
}
`,
    'tls/funcs.go': `package tls

type Maker func(name string) (*Policy, error)

type Info struct {
	New func() *Loader
}

func lookup() Info { return Info{} }

func build(mk Maker, next func(k string) (*Policy, error)) {
	get := func() *Loader {
		return &Loader{}
	}
	l := get()
	l.Reset()
	p, _ := next("a")
	_ = p.Provision("g")
	q, _ := mk("b")
	_ = q.Provision("h")
	lookup().New().Reset()
}
`,
    'tls/fixture_test.go': `package tls

import (
	"path/filepath"
	"testing"
)

const program = \`
package main

func main() {
	p := &Policy{}
	p.Provision("in a string")
}
\`

func TestProgram(t *testing.T) {
	if ok, _ := filepath.Match("*.go", program); ok {
		t.Fatal(program)
	}
}
`,
    'tls/routes.go': `package tls

type Route struct{}

func (r Route) Prepare() {}

type RouteList []Route

func (routes RouteList) PrepareAll() {
	for i := range routes {
		routes[i].Prepare()
	}
}
`,
};

let root, intel;
test.before(async () => {
    root = makeRepo(FILES);
    intel = new CodeIntel({ root });
    await intel.open();
});
test.after(() => { intel?.close(); rmrf(root); });

const refs = (args) => callTool(intel, 'find_references', args);

test('each use names the definition it is in with the line that declares it', async () => {
    const text = await refs({ symbol: 'Policy.Provision' });
    assert.match(text, / 9  call      in App\.Start:8 /, text);
    assert.match(text, / 13  call      in App\.Start:8 /, text);
});

test('a struct written in place: its fields are typed through a per-iteration copy and through an index', async () => {
    const text = await refs({ symbol: 'Policy.Provision' });
    assert.match(text, /tls\/policy_test\.go  \(test\)\n\s+19  call[^\n]*\n\s+23  call/, text);
});

test('an element of a named slice type, indexed, is of its element type', async () => {
    const text = await refs({ symbol: 'Route.Prepare' });
    assert.match(text, / 11  call      in RouteList\.PrepareAll:9 /, text);
});

test('a function value, called: a local closure, a parameter of a function type, a named function type, a field', async () => {
    const pol = await refs({ symbol: 'Policy.Provision' });
    assert.match(pol, /tls\/funcs\.go\n\s+18  call      in build:11  │[^\n]*\n\s+20  call      in build:11  │/, pol);
    const reset = await refs({ symbol: 'Loader.Reset' });
    assert.match(reset, /tls\/funcs\.go\n\s+16  call      in build:11  │[^\n]*\n\s+21  call      in build:11  │/, reset);
    assert.doesNotMatch(pol + reset, /likely|possible|Unbound|Possibly missed/, pol + reset);
});

test('the same-name uses that are another definition\'s are listed with their lines, as ones to leave out', async () => {
    const text = await refs({ symbol: 'Policy.Provision' });
    assert.match(text, /Other uses of the name "Provision" are bound to other definitions — not uses of Policy\.Provision, leave them out:\n  1 → Loader\.Provision \(tls\/policy\.go:15\): tls\/app\.go:27/, text);
});

test('a call on the interface is said to be one: it reaches every implementation', async () => {
    const text = await refs({ symbol: 'Policy.Provision' });
    assert.match(text, / 22  call      in provisionAll:20 via Provisioner \[high\]/, text);
    assert.match(text, /1 of these is a call on Provisioner \(`via Provisioner`\), which Policy implements: it runs Policy\.Provision only when the value is a Policy — 1 other type declares Provision for Provisioner and is reached by the same call\. 6 calls are on a Policy itself\./, text);
});

test('the completeness line says whether tests were searched', async () => {
    assert.match(await refs({ symbol: 'Loader.Reset' }), /Complete: every "Reset\(…\)" call in the indexed files, tests included, is bound to this definition/);
    assert.match(await refs({ symbol: 'Policy.Provision', include_tests: false }), /Complete: every "Provision\(…\)" call in the indexed files outside tests \(include_tests is false\) is bound/);
});

test('a path that filters every use out says so, and where the uses are', async () => {
    const text = await refs({ symbol: 'Policy.Provision', path: 'tls/policy.go' });
    assert.match(text, /0 in 0 files under tls\/policy\.go \(of 7\)/, text);
    assert.match(text, /None of the 7 references is in a file under "tls\/policy\.go" \(the file that declares it\): path keeps the files that USE the symbol\. They are in tls\/app\.go, tls\/funcs\.go, tls\/policy_test\.go — call again without path\./, text);
    assert.doesNotMatch(text, /No references of kind|No bound references|Other uses of the name/, text);
});

test('explore: every call line of a caller, and callers that are tests are said to exist', async () => {
    const text = await callTool(intel, 'explore', { symbols: ['Policy.Provision'] });
    assert.match(text, /called by \(3 callers, 5 call sites; 1 more in tests, below\): App\.Start tls\/app\.go:9, :13; provisionAll tls\/app\.go:22; build tls\/funcs\.go:18, :20/, text);
    const reset = await callTool(intel, 'explore', { symbols: ['Loader.Reset'] });
    assert.match(reset, /called by \(1 caller, 2 call sites; 1 more in tests, below\): build tls\/funcs\.go:16, :21/, reset);
    const prep = await callTool(intel, 'explore', { symbols: ['testOnly'] });
    assert.match(prep, /called by: tests only \(1, below\)/, prep);
    assert.doesNotMatch(prep, /no bound callers/, prep);
});

test('code is shown with the indentation of the file', async () => {
    const text = await callTool(intel, 'read_code', { targets: ['Loader.Provision'] });
    assert.match(text, /\n16  \treturn nil\n/, JSON.stringify(text.slice(0, 300)));
    assert.match(text, /\(code lines above are indented with tabs, as in the files\)$/);
    const ex = await callTool(intel, 'explore', { symbols: ['Loader.Provision'] });
    assert.match(ex, /\n16  \treturn nil\n/);
});

test('an argument under another name is read as the one meant, and the answer says so', async () => {
    const text = await callTool(intel, 'search_text', { query: 'func load', maxResults: 5 });
    assert.match(text, /^note: "query" read as pattern\.\nnote: "maxResults" read as limit\.\n1 match in 1 file/, text);
    const read = await callTool(intel, 'read_code', { symbol: 'Loader.Reset' });
    assert.match(read, /^note: "symbol" read as targets\.\nLoader\.Reset — method/, read);
});

test('an argument the tool does not have is named, with the ones it takes', async () => {
    const text = await refs({ symbol: 'Loader.Reset', depth: 3 });
    assert.match(text, /^note: find_references has no argument "depth" \(ignored\); it takes symbol, kind, /, text);
    assert.match(text, /\nReferences to Loader\.Reset/);
});

test('a declared argument is never replaced by an alias', () => {
    const { args, notes } = normalizeArgs('explore', { query: 'q', symbols: ['A'], targets: ['B'], includeTests: true });
    assert.deepEqual(args, { query: 'q', symbols: ['A'] });
    assert.equal(notes.length, 2);
    assert.deepEqual(normalizeArgs('find_references', { symbol: 'A', include_tests: false }), { args: { symbol: 'A', include_tests: false }, notes: [] });
});

test('several symbols in one call: one answer after another', async () => {
    const text = await refs({ symbols: ['Loader.Reset', 'Route.Prepare'] });
    assert.match(text, /References to Loader\.Reset[\s\S]*────────[\s\S]*References to Route\.Prepare/, text);
    const cg = await callTool(intel, 'call_graph', { symbol: ['Loader.Reset', 'Route.Prepare'], direction: 'callers' });
    assert.match(cg, /Call graph of Loader\.Reset[\s\S]*────────[\s\S]*Call graph of Route\.Prepare/, cg);
});

test('read_code: a file named without its directory is found when one file ends so', async () => {
    const text = await callTool(intel, 'read_code', { targets: ['routes.go'] });
    assert.match(text, /^\(routes\.go is tls\/routes\.go\)\ntls\/routes\.go — 13 lines/, text);
    const range = await callTool(intel, 'read_code', { targets: ['routes.go:3-5'] });
    assert.match(range, /^tls\/routes\.go:3-5/, range);
});

test('the name written as a call inside a string is said to be text, and a call into a library is not', async () => {
    const text = await refs({ symbol: 'Policy.Provision' });
    assert.match(text, /Not calls: "Provision\(" is also written inside a string or comment at tls\/fixture_test\.go:13 — text/, text);
    const grep = await callTool(intel, 'search_text', { pattern: '\\.Provision\\(' });
    assert.match(grep, /\n\s+13 in a string\/comment \(program\) │ p\.Provision\("in a string"\)/, grep);
    const lib = await callTool(intel, 'search_text', { pattern: '\\.Match\\(' });
    assert.doesNotMatch(lib, /in a string\/comment/, lib);
});

/* What an independent review of these answers found to be false or wrong. */

const withRepo = async (files, fn) => {
    const dir = makeRepo(files);
    const ci = new CodeIntel({ root: dir });
    try { await ci.open(); return await fn(ci); } finally { ci.close(); rmrf(dir); }
};

const DISPATCH = {
    'go.mod': 'module example.com/app\n\ngo 1.21\n',
    'a/iface.go': 'package a\n\ntype Runner interface {\n\tRun() error\n}\n',
    'b/impl.go': 'package b\n\nimport "example.com/app/a"\n\ntype RunCloser interface {\n\ta.Runner\n\tClose()\n}\n\ntype Job struct{}\n\nfunc (j *Job) Run() error { return nil }\nfunc (j *Job) Close()     {}\n\nfunc direct(j *Job) { j.Run() }\n',
    'c/use.go': 'package c\n\nimport "example.com/app/a"\n\nfunc runAll(rs []a.Runner) {\n\tfor _, r := range rs {\n\t\t_ = r.Run()\n\t}\n}\n',
};

test('a path filter does not change what is said of the calls outside it', async () => {
    await withRepo(DISPATCH, async (ci) => {
        const text = await callTool(ci, 'find_references', { symbol: 'Job.Run', path: 'c' });
        assert.match(text, /1 call is on a Job itself/, text);
        assert.doesNotMatch(text, /No call is on a value typed Job/, text);
    });
});

test('a call on a type that declares the method itself is not said to inherit it', async () => {
    await withRepo(DISPATCH, async (ci) => {
        const text = await callTool(ci, 'find_references', { symbol: 'Runner.Run' });
        assert.match(text, /a call on Job \(`via Job`\), which declares its own Run: it runs Job\.Run/, text);
        assert.doesNotMatch(text, /inherits Run/, text);
    });
    await withRepo({
        'src/shape.ts': 'export interface Shape { area(): number }\nexport class Square implements Shape {\n  area() { return 1; }\n}\n',
        'src/use.ts': "import { Shape, Square } from './shape';\nexport function f(s: Square) { return s.area(); }\nexport function g(s: Shape) { return s.area(); }\n",
    }, async (ci) => {
        const text = await callTool(ci, 'find_references', { symbol: 'Shape.area' });
        assert.match(text, /which declares its own area: it runs Square\.area/, text);
    });
});

test('a type that embeds an interface of another module still implements the one of that name declared here', async () => {
    await withRepo({
        'go.mod': 'module example.com/web\n\ngo 1.21\n',
        'w/w.go': 'package w\n\nimport "net/http"\n\ntype ResponseWriter interface {\n\thttp.ResponseWriter\n\tSize() int\n}\n\ntype responseWriter struct {\n\thttp.ResponseWriter\n\tsize int\n}\n\nfunc (w *responseWriter) Size() int { return w.size }\n\nfunc use(w ResponseWriter) int { return w.Size() }\n',
    }, async (ci) => {
        const text = await callTool(ci, 'find_references', { symbol: 'responseWriter.Size' });
        assert.match(text, /17  call      in use via ResponseWriter/, text);
    });
});

test('an interface embedded with its package name is one base, not two', async () => {
    await withRepo({
        ...DISPATCH,
        'b/wrap.go': 'package b\n\nimport "example.com/app/a"\n\ntype Wrap struct{ a.Runner }\n\nfunc (w *Wrap) Run() error { return w.Runner.Run() }\n',
    }, async (ci) => {
        const wrapRun = ci.store.get("SELECT * FROM symbols WHERE qname = 'Wrap.Run'");
        const up = ci.methodFamily(wrapRun).up.map(m => m.qname);
        assert.deepEqual(up, ['Runner.Run'], JSON.stringify(up));
    });
});

test('code inside a template string is code: only the text of a string is said not to be a call', async () => {
    await withRepo({
        'src/fmt.js': 'export function stringify(v) { return String(v); }\n',
        'src/use.js': "import { stringify } from './fmt.js';\nexport function a(x) { return stringify(x); }\nexport function b(x) {\n  return `body: ${JSON.stringify(x)}`;\n}\nexport function c() {\n  const s = \"stringify(x) is a call in a string\";\n  return s;\n}\nexport function d(x) { return 'stringify' + JSON.stringify(x); }\n",
    }, async (ci) => {
        const text = await callTool(ci, 'find_references', { symbol: 'stringify' });
        assert.match(text, /Not calls: "stringify\(" is also written inside a string or comment at src\/use\.js:7 — text/, text);
        const grep = await callTool(ci, 'search_text', { pattern: 'stringify\\(' });
        assert.doesNotMatch(grep, /\n\s+4 in a string\/comment/, grep);
        // the name in a string and, after it, a real call on the same line: the line is code
        assert.doesNotMatch(grep, /\n\s+10 in a string\/comment/, grep);
        assert.match(grep, /\n\s+7 in a string\/comment/, grep);
    });
});

test('read_code: a Type.Method that reads like a file name is the method, and file names keep their case', async () => {
    await withRepo({
        'go.mod': 'module example.com/app\n\ngo 1.21\n',
        'conc/waitgroup.go': 'package conc\n\ntype WaitGroup struct{}\n\n// Go runs f.\nfunc (h *WaitGroup) Go(f func()) {\n\tf()\n}\n',
    }, async (ci) => {
        const text = await callTool(ci, 'read_code', { targets: ['WaitGroup.Go'] });
        assert.match(text, /^WaitGroup\.Go — method/, text);
        assert.doesNotMatch(text, /is conc\/waitgroup\.go/, text);
        const file = await callTool(ci, 'read_code', { targets: ['waitgroup.go'] });
        assert.match(file, /^\(waitgroup\.go is conc\/waitgroup\.go\)/, file);
    });
});

test('an alias keeps the meaning the declared argument would have', async () => {
    // several names in one string are several targets, as under the declared name
    assert.deepEqual(normalizeArgs('read_code', { files: 'src/b.ts, src/c.ts' }).args, { targets: ['src/b.ts', 'src/c.ts'] });
    // one more of a list already given is added to it, not dropped
    const more = normalizeArgs('read_code', { targets: ['a.go'], target: 'b.go' });
    assert.deepEqual(more.args, { targets: ['b.go', 'a.go'] });
    assert.match(more.notes[0], /"target" added to targets/);
    // `file` is not `path`: path keeps the files that use the symbol, not the one that declares it
    const f = normalizeArgs('find_references', { symbol: 'helper', file: 'src/b.ts' });
    assert.deepEqual(f.args, { symbol: 'helper' });
    assert.match(f.notes[0], /has no argument "file" \(ignored\)/);
    // names every object has are not arguments
    assert.deepEqual(normalizeArgs('find_references', { symbol: 'A', constructor: 'x' }).args, { symbol: 'A' });
    await withRepo({ 'src/a.js': 'export function helper(x) { return x; }\n' }, async (ci) => {
        assert.match(await callTool(ci, 'find_references', { symbol: [] }), /find_references needs a symbol/);
    });
});

test('the repository root given to a tool that has no path is not worth a note', async () => {
    const text = await callTool(intel, 'call_graph', { symbol: 'Route.Prepare', path: root, direction: 'callers' });
    assert.doesNotMatch(text, /note:/, text);
    assert.match(text, /^Call graph of Route\.Prepare/, text);
    const sub = await callTool(intel, 'call_graph', { symbol: 'Route.Prepare', path: 'tls', direction: 'callers' });
    assert.match(sub, /^note: call_graph has no argument "path" \(ignored\)/, sub);
});

test('nothing bound to a definition: where its name is written, or that it is written nowhere', async () => {
    const files = {
        'a.cs': 'class A {\n    int limit;\n    int spare;\n    int Go() { return limit; }\n}\n', // (a plain field is not read in C#)
        'b.py': 'def handler(): pass\ndef alone(): pass\nTABLE = {"on_event": "handler"}\n# alone: see the docs\n',
    };
    await withRepo(files, async (ci) => {
        const of = (symbol) => callTool(ci, 'find_references', { symbol });
        const limit = await of('A.limit');
        assert.match(limit, /No bound references, but the name is written in code the index does not read as a use of it[^\n]*Look here before concluding that it is unused:\n  a\.cs:4  │ int Go\(\) \{ return limit; \}/, limit);
        assert.match(await of('A.spare'), /"spare" is written nowhere else in the indexed csharp code/);
        const quoted = await of('handler');
        assert.match(quoted, /The name is written only inside strings or comments: b\.py:3/, quoted);
        const alone = await of('alone');
        assert.match(alone, /"alone" is written nowhere else in the indexed python code, strings and comments aside/, alone);
    });
});

test('path:line:Name is the one of that name among those declared on a line', async () => {
    await withRepo({ 'src/pipe.ts': `import { Users } from './users';\nexport class Pipe {\n  constructor(private readonly users: Users) {}\n  run() { return this.users.find(); }\n}\n`, 'src/users.ts': 'export class Users { find() { return 1; } }\n' }, async (intel) => {
        for (const [named, found] of [['src/pipe.ts:3', 'Pipe.constructor'], ['src/pipe.ts:3:users', 'Pipe.users'], ['src/pipe.ts:3:Pipe.users', 'Pipe.users'], ['src/users.ts:1:Users.find', 'Users.find'], ['src/users.ts:1:Users::find', 'Users.find']]) assert.equal(intel.findSymbols(named).matches[0]?.qname, found, named);
        assert.equal(intel.findSymbols('src/pipe.ts:3:nothing').matches.length, 0);
        assert.match(await callTool(intel, 'find_references', { symbol: 'src/pipe.ts:3:users' }), /^ +4 .*this\.users\.find/m);
    });
});

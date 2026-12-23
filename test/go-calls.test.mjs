/**
 * Go call sites measured against the Go type checker, call by call (bench/eval-calls-go.mjs): for
 * each call written `x.name(…)` the index either binds it to the declaration the checker names,
 * holds it as leaving the repository, or leaves it undecided. Each case here is one it used to
 * leave undecided, or decide wrongly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

const CORE = [
    'package core',                                                             // 1
    '',
    'import (',
    '\t"context"',
    '\t"sync"',                                                                 // 5
    '\t"sync/atomic"',
    '',
    '\t"example.com/app/helper"',
    '\t"example.com/app/queries"',
    '\t"example.com/app/tree"',                                                 // 10
    '\tnats "github.com/nats-io/nats.go"',
    ')',
    '',
    'type Account struct{}',
    '',                                                                         // 15
    'func (a *Account) Name() string  { return "" }',
    'func (a *Account) Done()         {}',
    'func (a *Account) Close()        {}',
    'func (a *Account) Lock()         {}',
    'func (a *Account) AddStream()    {}',                                      // 20
    'func (a *Account) Error() string { return "" }',
    '',
    'type Ctx struct {',
    '\tcontext.Context',
    '\tacc *Account',                                                           // 25
    '}',
    '',
    'type Pool struct {',
    '\tsync.RWMutex',
    '\tcur atomic.Pointer[Account]',                                            // 30
    '}',
    '',
    'type Server struct{ pool *Pool }',
    '',
    'func (s *Server) lookup(name string) (acc *Account, err error) { return nil, nil }', // 35
    '',
    'func connect() (*nats.Conn, nats.JetStreamContext) { return nil, nil }',
    '',
    'func pair() (a, b *Account) { return nil, nil }',
    '',                                                                         // 40
    'type Header map[string]string',
    '',
    'func (h Header) Get(k string) string { return h[k] }',
    '',
    'type DummyLogger = helper.DummyLogger',                                    // 45
    '',
    'func run(s *Server, c Ctx, p *Pool, m map[string]*Account, l *DummyLogger) {',
    '\tc.Done()',
    '\tp.Lock()',
    '\tp.cur.Load().Name()',                                                    // 50
    '\tnc, js := connect()',
    '\tnc.Close()',
    '\tjs.AddStream()',
    '\tacc, err := s.lookup("x")',
    '\tacc.Name()',                                                             // 55
    '\t_ = err.Error()',
    '\t_, second := pair()',
    '\tsecond.Name()',
    '\ta := new(Account)',
    '\ta.Name()',                                                               // 60
    '\thdr := make(Header)',
    '\thdr.Get("k")',
    '\tnats.NewInbox().Close()',
    '\tt := tree.New[Account]()',
    '\tt.Insert(nil)',                                                          // 65
    '\tv, ok := m["k"]',
    '\tv.Name()',
    '\t_ = ok',
    '\tl.CheckContent()',
    '\tl.Lock()',                                                               // 70
    '\tqueries.NewClient()',
    '}',
    '',
].join('\n');

const FILES = {
    'go.mod': 'module example.com/app\n\ngo 1.22\n',
    'core/core.go': CORE,
    'tree/tree.go': [
        'package tree',
        '',
        'type Tree[T any] struct{}',
        '',
        'func New[T any]() *Tree[T] { return &Tree[T]{} }',
        '',
        'func (t *Tree[T]) Insert(v *T) {}',
        '',
    ].join('\n'),
    'helper/helper.go': [
        'package helper',
        '',
        'import "sync"',
        '',
        'type DummyLogger struct {',
        '\tsync.Mutex',
        '\tMsg string',
        '}',
        '',
        'func (l *DummyLogger) CheckContent() {}',
        '',
    ].join('\n'),
    'queries/queries.go': 'package queries\n\nfunc NewClient() int { return 0 }\n',
    // a package-level value named like the package another file imports, in a package of its own
    'engine/engine.go': 'package engine\n\nimport "regexp"\n\nvar queries = regexp.MustCompile("x")\n\nfunc first() string { return queries.String() }\n',
    // a second module that declares the path of the first (a fixture standing in for it)
    'tools/fake/go.mod': 'module example.com/app\n\ngo 1.22\n',
    'tools/fake/queries/queries.go': 'package queries\n\nfunc NewClient() int { return 1 }\n',
    'shadow/shadow.go': [
        'package shadow',                                                       // 1
        '',
        'import "io/fs"',
        '',
        'type store struct{}',                                                  // 5
        '',
        'func (s *store) Remove() {}',
        '',
        'type holder struct{ fs *store }',
        '',                                                                     // 10
        'var _ fs.FileInfo',
        '',
        'func drop(h holder) {',
        '\tx, fs := 1, h.fs',
        '\tfs.Remove()',                                                        // 15
        '\t_ = x',
        '}',
        '',
        'func encodings() []string { return nil }',
        '',                                                                     // 20
        'func allow(encodings ...string) int { return len(encodings) }',
        '',
        'func all() []string { return encodings() }',
        '',
    ].join('\n'),
    'embed/embed.go': [
        'package embed',                                                        // 1
        '',
        'type base struct{}',
        '',
        'func (base) Validate() error { return nil }',                          // 5
        '',
        'type outer struct{ base }',
        '',
        'func (o outer) Validate() error { return o.base.Validate() }',
        '',                                                                     // 10
        'func use(o outer, b base) {',
        '\to.Validate()',
        '\tb.Validate()',
        '}',
        '',
    ].join('\n'),
    // two interfaces of one name: a type satisfies the one whose methods it has
    'a/a.go': 'package a\n\ntype Client interface {\n\tDo()\n}\n\nfunc Run(c Client) { c.Do() }\n',
    'b/b.go': 'package b\n\ntype Client interface {\n\tDo(n int)\n}\n\nfunc Run(c Client) { c.Do(1) }\n',
    'c/c.go': 'package c\n\ntype Impl struct{}\n\nfunc (Impl) Do() {}\n',
};

let root, intel;
test.before(async () => {
    root = makeRepo(FILES);
    intel = new CodeIntel({ root });
    await intel.open();
});
test.after(() => { intel?.close(); rmrf(root); });

/** What the index did with the call of `name` at path:line: `→ qname path`, `outside` or `undecided`. */
const callAt = (path, line, name) => {
    const bound = intel.store.all(`SELECT r.dst_id, s.qname, f2.path FROM refs r JOIN files f ON f.id = r.file_id LEFT JOIN symbols s ON s.id = r.dst_id LEFT JOIN files f2 ON f2.id = s.file_id
        WHERE f.path = ? AND r.line = ? AND r.name = ? AND r.kind = 'call'`, path, line, name);
    if (bound.length) return bound[0].dst_id == null ? 'undecided' : `→ ${bound[0].qname} ${bound[0].path}`;
    const out = intel.store.all("SELECT 1 FROM refs_unbound r JOIN files f ON f.id = r.file_id WHERE f.path = ? AND r.line = ? AND r.name = ? AND r.kind = 'call'", path, line, name);
    return out.length ? 'outside' : 'absent';
};
const core = (line, name) => callAt('core/core.go', line, name);
const refsTo = (target) => {
    const s = intel.findSymbols(target).matches[0];
    assert.ok(s, `symbol ${target}`);
    return [...intel.references(s.id).groups.values()].flat();
};
const at = (refs, path, line) => refs.some(r => r.path === path && r.line === line);

test('Go: a method promoted from an embedded type of another package leaves the repository', () => {
    assert.equal(core(48, 'Done'), 'outside', 'c.Done(): Ctx embeds context.Context, Account.Done is another method');
    assert.equal(core(49, 'Lock'), 'outside', 'p.Lock(): Pool embeds sync.RWMutex');
    assert.equal(core(70, 'Lock'), 'outside', 'l.Lock(): through the alias of a type that embeds sync.Mutex');
});

test("Go: what a generic type of another package hands back is not held as that package's", () => {
    assert.equal(core(50, 'Load'), 'outside', 'atomic.Pointer[Account].Load');
    assert.notEqual(core(50, 'Name'), 'outside', 'p.cur.Load().Name() is Account.Name, declared here');
});

test('Go: every name of `a, b := f()` is typed from the signature', () => {
    assert.equal(core(52, 'Close'), 'outside', 'nc is a *nats.Conn');
    assert.equal(core(53, 'AddStream'), 'outside', 'js is the second result, a nats.JetStreamContext');
    assert.equal(core(55, 'Name'), '→ Account.Name core/core.go', 'acc is the first result of a method');
    assert.equal(core(56, 'Error'), 'outside', 'err is an error');
    assert.equal(core(58, 'Name'), '→ Account.Name core/core.go', 'the second of `(a, b *Account)`');
    assert.equal(core(67, 'Name'), '→ Account.Name core/core.go', '`v, ok := m[k]` keeps v the map value');
});

test('Go: new(T) and make(T) are values of T', () => {
    assert.equal(core(60, 'Name'), '→ Account.Name core/core.go');
    assert.equal(core(62, 'Get'), '→ Header.Get core/core.go');
});

test("Go: the result of a function of another package's is of a type declared there", () => {
    assert.equal(core(63, 'Close'), 'outside', 'nats.NewInbox().Close()');
});

test('Go: a generic function called with its type arguments is a call', () => {
    assert.equal(core(64, 'New'), '→ New tree/tree.go');
    assert.equal(core(65, 'Insert'), '→ Tree.Insert tree/tree.go');
});

test('Go: a type declared as another has its members', () => {
    assert.equal(core(69, 'CheckContent'), '→ DummyLogger.CheckContent helper/helper.go');
});

test('Go: a package is imported from the module of the importing file, under the name the file gives it', () => {
    assert.equal(core(71, 'NewClient'), '→ NewClient queries/queries.go', "neither the fixture module's package nor engine's variable `queries`");
    assert.equal(callAt('engine/engine.go', 7, 'String'), 'outside', 'the variable is a *regexp.Regexp in its own package');
});

test('Go: a local shadows the package the file imports under its name, and a variadic parameter is a local', () => {
    assert.equal(callAt('shadow/shadow.go', 15, 'Remove'), '→ store.Remove shadow/shadow.go', '`x, fs := 1, h.fs`');
    const enc = refsTo('shadow/shadow.go:encodings');
    assert.ok(at(enc, 'shadow/shadow.go', 23), 'the call');
    assert.ok(!at(enc, 'shadow/shadow.go', 21), 'len(encodings) reads the parameter');
});

test('Go: a method of an embedded struct is shadowed, not overridden', () => {
    const base = refsTo('base.Validate'), outer = refsTo('outer.Validate');
    assert.ok(at(base, 'embed/embed.go', 9) && at(base, 'embed/embed.go', 13), 'o.base.Validate() and b.Validate()');
    assert.ok(!at(base, 'embed/embed.go', 12), 'o.Validate() runs outer.Validate only');
    assert.ok(at(outer, 'embed/embed.go', 12));
    assert.ok(!at(outer, 'embed/embed.go', 9) && !at(outer, 'embed/embed.go', 13), "calls of base's method never run outer's");
});

test('Go: of two interfaces of one name, calls through the one a type satisfies reach it', () => {
    const impl = refsTo('Impl.Do');
    assert.ok(at(impl, 'a/a.go', 7), 'a.Client declares Do()');
    assert.ok(!at(impl, 'b/b.go', 7), 'b.Client declares Do(int), which Impl does not have');
});

test('after a signature edit, the list of uses names the call that was left with the old arguments', async () => {
    const { makeRepo, writeFile, rmrf } = await import('./helpers.mjs');
    const { callTool } = await import('../src/mcp/tools.mjs');
    const repo = makeRepo({
        'go.mod': 'module example.com/pol\n\ngo 1.21\n',
        'policy.go': 'package pol\n\ntype Policy struct{}\n\nfunc (p *Policy) Provision(app string) error {\n\treturn nil\n}\n',
        'use.go': 'package pol\n\nfunc setup(a, b *Policy) {\n\ta.Provision("x")\n\tb.Provision("y")\n}\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const before = await callTool(it, 'find_references', { symbol: 'Policy.Provision' });
        assert.doesNotMatch(before, /✗/, before);
        writeFile(repo, 'policy.go', 'package pol\n\ntype Policy struct{}\n\nfunc (p *Policy) Provision(app string, strict bool) error {\n\treturn nil\n}\n');
        writeFile(repo, 'use.go', 'package pol\n\nfunc setup(a, b *Policy) {\n\ta.Provision("x", true)\n\tb.Provision("y")\n}\n');
        const after = await callTool(it, 'find_references', { symbol: 'Policy.Provision' });
        assert.match(after, /✗ policy\.go has uncommitted changes and 1 of the 2 call sites no longer fits Policy\.Provision \(now takes 2, was 1\)[^\n]*\n    use\.go:5  in setup  passes 1/, after);
        assert.doesNotMatch(after, /use\.go:4  in setup  passes/, after);
    } finally { it.close(); rmrf(repo); }
});

test('Go: a type declared in a function body is the one its uses there name, not a type of that name elsewhere', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/loc\n\ngo 1.21\n',
        'a/a.go': 'package a\n\nimport "example.com/ext/magic"\n\ntype Issuer struct{ inner *magic.Issuer }\n\ntype capable interface{ Other() }\n\ntype App struct{}\n\nfunc (t *App) Handle(v any) bool {\n\ttype capable interface{ Get() *Issuer }\n\tif c, ok := v.(capable); ok {\n\t\treturn c.Get().inner.Handle(v)\n\t}\n\treturn false\n}\n',
        'b/b.go': 'package b\n\ntype capable interface{ Get() int }\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        // `.inner` is a value of another module's type: its Handle is not App.Handle
        const bound = it.store.all("SELECT r.line, d.qname FROM refs r JOIN symbols d ON d.id = r.dst_id WHERE r.name = 'Handle' AND r.kind = 'call'");
        assert.deepEqual(bound, [], JSON.stringify(bound));
        const out = it.store.all("SELECT line, recv FROM refs_unbound WHERE name = 'Handle'").map(r => ({ ...r }));
        assert.deepEqual(out, [{ line: 14, recv: 'c.Get().inner' }], JSON.stringify(out));
    } finally { it.close(); rmrf(repo); }
});

test('Go: the second result of a local function value is of the type at its position', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/fv\n\ngo 1.21\n',
        'io/io.go': 'package io\n\ntype Streams struct{}\n\nfunc (s *Streams) Scheme() string { return "" }\n',
        'cmd/cmd.go': 'package cmd\n\nimport (\n\t"example.com/ext/cobra"\n\t"example.com/fv/io"\n)\n\nfunc run() {\n\tnewRoot := func() (*cobra.Command, *io.Streams) {\n\t\treturn nil, nil\n\t}\n\troot, ios := newRoot()\n\t_ = root.Name()\n\t_ = ios.Scheme()\n}\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const bound = it.store.all("SELECT r.line, d.qname FROM refs r JOIN symbols d ON d.id = r.dst_id WHERE r.name = 'Scheme' AND r.kind = 'call'").map(r => ({ ...r }));
        assert.deepEqual(bound, [{ line: 14, qname: 'Streams.Scheme' }], JSON.stringify(bound));
        // the first result is another module's: its method leaves the repository
        assert.equal(it.store.get("SELECT COUNT(*) n FROM refs_unbound WHERE name = 'Name' AND line = 13").n, 1);
    } finally { it.close(); rmrf(repo); }
});

test("Go: an interface that embeds one of the standard library's asks for its methods too", async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/std\n\ngo 1.21\n',
        'ws/ws.go': 'package ws\n\nimport (\n\tstdio "io"\n)\n\ntype WriteSyncer interface {\n\tstdio.Writer\n\tSync() error\n}\n\ntype Progress interface {\n\tstdio.Writer\n}\n\ntype file struct{}\n\nfunc (f *file) Write(p []byte) (int, error) { return 0, nil }\nfunc (f *file) Sync() error                 { return nil }\n\ntype onlySync struct{}\n\nfunc (o *onlySync) Sync() error { return nil }\n\ntype wrapped struct {\n\tstdio.Writer\n}\n\nfunc (w *wrapped) Sync() error { return nil }\n\ntype oddWrite struct{}\n\nfunc (o *oddWrite) Write(s string) {}\nfunc (o *oddWrite) Sync() error    { return nil }\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const impls = (iface) => it.store.all("SELECT s.name FROM refs r JOIN symbols s ON s.id = r.src_id JOIN symbols d ON d.id = r.dst_id WHERE r.kind = 'inherit' AND r.recv_type = '~structural' AND d.name = ? ORDER BY s.name", iface).map(r => r.name);
        // a type with Sync alone, or with a Write of another signature, is not a WriteSyncer; one that embeds io.Writer is
        assert.deepEqual(impls('WriteSyncer'), ['file', 'wrapped']);
        // an interface made of the standard one alone is implemented by what has its methods
        assert.deepEqual(impls('Progress'), ['WriteSyncer', 'file', 'wrapped'].filter(n => n !== 'WriteSyncer'));
    } finally { it.close(); rmrf(repo); }
});

test("Go: a package of the module named like one of the standard library's is the module's where it is imported", async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/shadow\n\ngo 1.21\n',
        'internal/sync/pool.go': 'package sync\n\nfunc GetBuffer() []byte { return nil }\n',
        'utils/ioutil/copy.go': 'package ioutil\n\nfunc CheckClose() {}\n',
        'use/use.go': 'package use\n\nimport (\n\t"fmt"\n\tstdsync "sync"\n\n\t"example.com/shadow/internal/sync"\n\t"example.com/shadow/utils/ioutil" // the module\'s\n)\n\nvar mu stdsync.Mutex\n\nfunc run() {\n\tb := sync.GetBuffer()\n\tioutil.CheckClose()\n\tfmt.Println(b)\n}\n',
        'use/std.go': 'package use\n\nimport (\n\t"io/ioutil"\n\t"sync"\n)\n\nvar once sync.Once\n\nfunc std() {\n\t_, _ = ioutil.ReadFile("x")\n\tonce.Do(func() {})\n}\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const bound = it.store.all("SELECT f.path, r.line, d.qname FROM refs r JOIN files f ON f.id = r.file_id JOIN symbols d ON d.id = r.dst_id WHERE r.kind = 'call' ORDER BY r.line").map(r => ({ ...r }));
        assert.deepEqual(bound, [{ path: 'use/use.go', line: 14, qname: 'GetBuffer' }, { path: 'use/use.go', line: 15, qname: 'CheckClose' }], JSON.stringify(bound));
        // where the standard package is the one imported, its calls are still not kept
        assert.equal(it.store.get("SELECT COUNT(*) n FROM refs_unbound WHERE name = 'ReadFile'").n, 0);
    } finally { it.close(); rmrf(repo); }
});

test('Go: of the declarations of one name under build constraints, a call names the one a plain build compiles', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/tags\n\ngo 1.21\n',
        'internal/codec/alt.go': '//go:build alt_codec\n\npackage codec\n\nfunc Marshal(v any) []byte { return nil }\n',
        'internal/codec/codec.go': '//go:build !alt_codec && !(fast && (linux || darwin) && amd64)\n\npackage codec\n\nfunc Marshal(v any) []byte { return nil }\n',
        'internal/codec/fast.go': '//go:build fast && (linux || darwin) && amd64\n\npackage codec\n\nfunc Marshal(v any) []byte { return nil }\n',
        'use.go': 'package tags\n\nimport "example.com/tags/internal/codec"\n\nfunc run() []byte { return codec.Marshal(1) }\n',
        'sys_linux.go': '//go:build linux\n\npackage tags\n\nfunc sys() {}\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const bound = it.store.all("SELECT df.path FROM refs r JOIN symbols d ON d.id = r.dst_id JOIN files df ON df.id = d.file_id WHERE r.name = 'Marshal' AND r.kind = 'call'").map(r => r.path);
        assert.deepEqual(bound, ['internal/codec/codec.go']);
        const off = it.store.all('SELECT path FROM files WHERE build_off = 1 ORDER BY path').map(r => r.path);
        // a file for another platform is not said to be out of the build
        assert.deepEqual(off, ['internal/codec/alt.go', 'internal/codec/fast.go']);
    } finally { it.close(); rmrf(repo); }
});

test('Go: an alias is not a type of its own, and a method that is not exported is not matched across packages', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/al\n\ngo 1.21\n',
        'a/a.go': 'package a\n\ntype Option interface{ apply(n int) }\n\ntype optionFunc func(n int)\n\nfunc (f optionFunc) apply(n int) {}\n\ntype Sink interface{ Put(s string) }\n\ntype Disk struct{}\n\nfunc (d Disk) Put(s string) {}\n',
        'b/b.go': 'package b\n\nimport "example.com/al/a"\n\ntype Option interface{ apply(n int) }\n\ntype optionFunc func(n int)\n\nfunc (f optionFunc) apply(n int) {}\n\ntype Disk = a.Disk\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const impls = it.store.all("SELECT sf.path || ':' || s.name AS t, df.path || ':' || d.name AS i FROM refs r JOIN symbols s ON s.id = r.src_id JOIN files sf ON sf.id = s.file_id JOIN symbols d ON d.id = r.dst_id JOIN files df ON df.id = d.file_id WHERE r.kind = 'inherit' AND r.recv_type = '~structural' ORDER BY 1, 2").map(r => `${r.t} → ${r.i}`);
        assert.deepEqual(impls, ['a/a.go:Disk → a/a.go:Sink', 'a/a.go:optionFunc → a/a.go:Option', 'b/b.go:optionFunc → b/b.go:Option']);
    } finally { it.close(); rmrf(repo); }
});

test('Go: a call before a function value of that name is declared in the function is the package function\'s', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/late\n\ngo 1.21\n',
        'p/p.go': 'package p\n\ntype A struct{}\n\nfunc (a *A) M() {}\n\ntype B struct{}\n\nfunc (b *B) M() {}\n\nfunc process() *A { return nil }\n\nfunc Q() {\n\tprocess().M()\n\tx := process()\n\tx.M()\n\tprocess := func() *B { return nil }\n\tprocess().M()\n}\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const bound = it.store.all("SELECT r.line, d.qname FROM refs r JOIN symbols d ON d.id = r.dst_id WHERE r.name = 'M' AND r.kind = 'call' ORDER BY r.line").map(r => ({ ...r }));
        assert.deepEqual(bound, [{ line: 14, qname: 'A.M' }, { line: 16, qname: 'A.M' }, { line: 18, qname: 'B.M' }], JSON.stringify(bound));
    } finally { it.close(); rmrf(repo); }
});

test('Go: what a generic container of another module hands back is not said to leave the repository', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/set\n\ngo 1.21\n',
        'p/p.go': [
            'package p',                                                        // 1
            '',
            'import (',
            '\t"net/http"',
            '',                                                                 // 5
            '\t"github.com/acme/bag"',
            '\tmapset "github.com/deckarep/golang-set/v2"',
            '\tnats "github.com/nats-io/nats.go"',
            ')',
            '',                                                                 // 10
            'type Node struct{}',
            '',
            'func (n *Node) Visit()       {}',
            'func (n *Node) Close()       {}',
            'func (n *Node) Unsubscribe() {}',                                  // 15
            '',
            'func F(nodes []*Node, held bag.Bag[*Node]) {',
            '\ts := mapset.NewSet(nodes...)',
            '\tfor _, n := range s.ToSlice() {',
            '\t\tn.Visit()',                                                    // 20
            '\t}',
            '\tb := bag.Of(nodes...)',
            '\tb.Items()[0].Visit()',
            '\tresp, _ := http.Get("x")',
            '\tresp.Body.Close()',                                              // 25
            '\tnc, _ := nats.Connect("x")',
            '\tsub, _ := nc.Subscribe("a", nil)',
            '\tsub.Unsubscribe()',
            '}',
            '',
        ].join('\n'),
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const out = it.store.all("SELECT line, name FROM refs_unbound WHERE name IN ('Visit', 'ToSlice', 'Items', 'Close', 'Subscribe', 'Unsubscribe') ORDER BY line").map(r => `${r.line}:${r.name}`);
        // a package known to be generic, or one the file gives type arguments to: its values may hand the
        // repository's own back. A value of any other package has only that package's members, all the way down
        assert.deepEqual(out, ['23:Items', '25:Close', '27:Subscribe', '28:Unsubscribe'], JSON.stringify(out));
    } finally { it.close(); rmrf(repo); }
});

test('Go: a type declared in a function has no method of a package type of that name', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/lt\n\ngo 1.21\n',
        'store/store.go': 'package store\n\ntype DB struct{}\n\nfunc Open() *DB { return nil }\n\nfunc (d *DB) Close() {}\n',
        'app/app.go': 'package app\n\ntype Thing struct{}\n\nfunc (t Thing) Close() {}\n',
        'app/h.go': 'package app\n\nimport "example.com/lt/store"\n\nfunc H() {\n\ttype Thing struct{ *store.DB }\n\tt := Thing{store.Open()}\n\tt.Close()\n}\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const bound = it.store.all("SELECT r.line, d.qname FROM refs r JOIN symbols d ON d.id = r.dst_id WHERE r.name = 'Close' AND r.kind = 'call'").map(r => ({ ...r }));
        assert.deepEqual(bound, [{ line: 8, qname: 'DB.Close' }], JSON.stringify(bound));
    } finally { it.close(); rmrf(repo); }
});

test('Go: the older build line, a cgo preamble before the imports and an alias of a generic type', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/old\n\ngo 1.21\n',
        'gen.go': '// +build ignore\n\npackage main\n\nfunc main() {}\n',
        'both.go': '// +build linux darwin\n// +build !tools\n\npackage old\n',
        'tools.go': '// +build tools,linux\n\npackage old\n',
        'doc.go': '/*\n//go:build never\n*/\n\npackage old\n',
        'internal/sync/sync.go': 'package sync\n\ntype Pool struct{}\n\nfunc NewPool() *Pool { return nil }\n',
        'c.go': 'package old\n\n/*\nconst char* name = "x";\n*/\nimport "C"\n\nimport "example.com/old/internal/sync"\n\nfunc use() { _ = sync.NewPool() }\n',
        'g.go': 'package old\n\ntype Putter interface{ Put(s string) }\n\ntype Box[T any] struct{}\n\nfunc (b Box[T]) Put(s string) {}\n\ntype Crate[T any] = Box[T]\n',
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        assert.deepEqual(it.store.all('SELECT path FROM files WHERE build_off = 1 ORDER BY path').map(r => r.path), ['gen.go', 'tools.go']);
        const bound = it.store.all("SELECT r.line, df.path FROM refs r JOIN symbols d ON d.id = r.dst_id JOIN files df ON df.id = d.file_id WHERE r.name = 'NewPool' AND r.kind = 'call'").map(r => ({ ...r }));
        assert.deepEqual(bound, [{ line: 10, path: 'internal/sync/sync.go' }], JSON.stringify(bound));
        const impls = it.store.all("SELECT s.name FROM refs r JOIN symbols s ON s.id = r.src_id WHERE r.kind = 'inherit' AND r.recv_type = '~structural' ORDER BY 1").map(r => r.name);
        assert.deepEqual(impls, ['Box']);
    } finally { it.close(); rmrf(repo); }
});

test('Go: a call of a builtin is not a reference of the method of that name the file declares; of its function, it is', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/app\n\ngo 1.21\n',
        'q.go': [
            'package app',                                  // 1
            '',
            'type queue struct{ ch chan int; xs []int }',   // 3
            '',
            'func (q *queue) len() int { return len(q.xs) }', // 5
            'func (q *queue) close()   { close(q.ch) }',    // 6
            'func min(a, b int) int    { return a }',       // 7
            'func use(q *queue) int    { return min(q.len(), 2) }', // 8
            '',
        ].join('\n'),
    });
    const it = new CodeIntel({ root: repo });
    try {
        await it.open();
        const calls = it.store.all("SELECT r.name, r.line, d.qname FROM refs r LEFT JOIN symbols d ON d.id = r.dst_id WHERE r.kind = 'call' ORDER BY r.line, r.col").map(r => `${r.line}:${r.name}:${r.qname ?? '-'}`);
        assert.deepEqual(calls, ['8:min:min', '8:len:queue.len'], JSON.stringify(calls));
    } finally { it.close(); rmrf(repo); }
});

test('Go: a struct that embeds a type of another package may have from it what an interface takes from the standard library', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/w\n\ngo 1.21\n',
        'w.go': [
            'package w',                                             // 1
            '',
            'import (',
            '\t"bytes"',
            '\t"io"',                                                // 5
            '\t"sync"',
            ')',
            '',
            'type WriteSyncer interface {',                          // 9
            '\tio.Writer',
            '\tSync() error',                                        // 11
            '}',
            '',
            'type Buffer struct{ bytes.Buffer }',                    // 14
            '',
            'func (b *Buffer) Sync() error { return nil }',          // 16
            '',
            'type Outer struct{ Buffer }',                           // 18
            '',
            'type Plain struct{ n int }',                            // 20
            '',
            'func (p *Plain) Sync() error { return nil }',           // 22
            '',
            'type Locked struct{ sync.Mutex }',                      // 24
            '',
            'func (l *Locked) Sync() error { return nil }',          // 26
            '',
            'func use(w WriteSyncer) { w.Sync() }',                  // 28
            '',
        ].join('\n'),
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        // Plain embeds nothing and Locked a Mutex, whose methods are known: neither has a Write
        const impls = it.store.all("SELECT s.name FROM refs r JOIN symbols s ON s.id = r.src_id WHERE r.kind = 'inherit' AND r.recv_type = '~structural' ORDER BY 1").map(r => r.name);
        assert.deepEqual(impls, ['Buffer', 'Outer']);
        const sync = it.store.get("SELECT s.id FROM symbols s WHERE s.qname = 'Buffer.Sync'");
        assert.deepEqual([...it.references(sync.id).groups.values()].flat().map(r => r.line), [28]);
    } finally { it.close(); rmrf(repo); }
});

test('Go: with no go.mod, or one that quotes its path, a package of the repository is not held as outside it', async () => {
    const files = {
        'cmd/m.go': [
            'package main',                                          // 1
            '',
            'import (',
            '\t"github.com/me/proj/store"',
            '\t"github.com/other/dep"',                              // 5
            ')',
            '',
            'type app struct{ db *store.DB }',                       // 8
            '',
            'func main() {',
            '\tdb, _ := store.Open()',                               // 11
            '\tdb.Vacuum()',
            '\ta := app{}',
            '\ta.db.Vacuum()',                                       // 14
            '\tdep.Vacuum()',                                        // 15
            '}',
            '',
        ].join('\n'),
        'store/s.go': 'package store\n\ntype DB struct{}\n\nfunc Open() (*DB, error) { return nil, nil }\n\nfunc (d *DB) Vacuum() {}\n',
    };
    const calls = async (extra) => {
        const repo = makeRepo({ ...files, ...extra });
        const it = new CodeIntel({ root: repo });
        await it.open();
        try {
            const s = it.store.get("SELECT s.id FROM symbols s WHERE s.qname = 'DB.Vacuum'");
            const refs = [...it.references(s.id).groups.values()].flat();
            return { bound: refs.map(r => r.line), sure: refs.every(r => r.conf >= 0.8), outside: it.store.all("SELECT line FROM refs WHERE name = 'Vacuum' AND recv_type = '~external' ORDER BY line").map(r => r.line) };
        } finally { it.close(); rmrf(repo); }
    };
    assert.deepEqual((await calls({ 'go.mod': 'module "github.com/me/proj"\n' })).bound, [12, 14]);
    const bare = await calls({});
    assert.deepEqual(bare.bound, [12, 14]);
    assert.equal(bare.sure, false, 'which path the repository has is not known: a guess, and said to be one');
});

test('Go: an element of a slice reached through a pointer has its type, also in a variable named like it', async () => {
    const repo = makeRepo({
        'go.mod': 'module example.com/n\n\ngo 1.21\n',
        'n.go': [
            'package n',                                             // 1
            '',
            'type node struct{ count int }',                         // 3
            '',
            'type other struct{ count int }',                        // 5
            '',
            'func walk(xs *[]node, p *node) int {',                  // 7
            '\tnode := (*xs)[0]',
            '\ttotal := node.count',                                 // 9
            '\tfor _, n := range *xs {',
            '\t\ttotal += n.count',                                  // 11
            '\t}',
            '\tq := *p',
            '\treturn total + (*p).count + q.count',                 // 14
            '}',
            '',
        ].join('\n'),
    });
    const it = new CodeIntel({ root: repo });
    await it.open();
    try {
        const lines = (q) => [...it.references(it.store.get('SELECT id FROM symbols WHERE qname = ?', q).id).groups.values()].flat().map(r => r.line).sort((a, b) => a - b);
        assert.deepEqual(lines('node.count'), [9, 11, 14, 14]);
        assert.deepEqual(lines('other.count'), []);
    } finally { it.close(); rmrf(repo); }
});

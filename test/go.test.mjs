/**
 * Go references measured against the Go type checker (bench/eval-graph-go.mjs): each case here is
 * one the checker answered differently before it was fixed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

const FILES = {
    'go.mod': 'module example.com/shop/v2\n\ngo 1.21\n',
    'shop.go': [
        'package shop',
        '',
        'type Module interface {',
        '\tID() string',
        '}',
        '',
        'type Handler interface {',
        '\tServe(w Writer) error',
        '}',
        '',
        'type AdminHandler interface {',
        '\tServe(w Writer, next Handler) error',
        '}',
        '',
        'type Writer struct{}',
        '',
        'type Pool struct{}',
        '',
        'func NewPool() *Pool { return &Pool{} }',
        '',
        'func (p *Pool) Delete(key string) {}',
        '',
        'type Base struct{}',
        '',
        'func (Base) Serve(w Writer) error { return nil }',
        '',
        'type Engine struct {',
        '\tBase',
        '}',
        '',
        'type Plain struct{}',
        '',
        'func (Plain) Serve(w Writer, next Handler) error { return nil }',
        '',
        'var _ Handler = (*Engine)(nil)',
        '',
    ].join('\n'),
    'store/store.go': [
        'package store',
        '',
        'import (',
        '\t"net/http"',
        '',
        '\t"example.com/shop/v2"',
        ')',
        '',
        'type Store struct{ origin shop.Module }',
        '',
        'var pool = shop.NewPool()',
        '',
        'func (s *Store) Name() string { return s.origin.ID() }',
        '',
        'func (s *Store) Drop() { pool.Delete("x") }',
        '',
        'func Form(req *http.Request) any { return req.PostForm }',
        '',
        'func stack() string { return "" }',
        '',
        'func dump() {',
        '\tstack := stack()',
        '\tprintln(stack)',
        '\tcheck := func() {}',
        '\tcheck()',
        '}',
        '',
        'func check() {}',
        '',
        'type Alias = shop.Base',
        '',
    ].join('\n'),
    'store/form.go': 'package store\n\nfunc (s *Store) PostForm() any { return nil }\n',
    'match/match.go': [
        'package match',
        '',
        'type Regexp struct{}',
        '',
        'func (r *Regexp) Match(s string) bool { return true }',
        '',
        'type PathRE struct{ Regexp }',
        '',
        'func (m PathRE) Check(s string) bool { return m.Regexp.Match(s) }',
        '',
        'type HeaderRE map[string]*Regexp',
        '',
        'func (m HeaderRE) Check(s string) bool {',
        '\tfor _, rm := range m {',
        '\t\tif !rm.Match(s) {',
        '\t\t\treturn false',
        '\t\t}',
        '\t}',
        '\treturn true',
        '}',
        '',
        'type Info struct{ ID string }',
        '',
        'type Module interface {',
        '\tInfo() Info',
        '}',
        '',
        'func (i Info) Name() string { return i.ID }',
        '',
        'func Label(v any) string { return v.(Module).Info().Name() }',
        '',
        'type Other struct{}',
        '',
        'func (Other) Match(s string) bool { return false }',
        '',
    ].join('\n'),
};

let root, intel;
test.before(async () => {
    root = makeRepo(FILES);
    intel = new CodeIntel({ root });
    await intel.open();
});
test.after(() => { intel?.close(); rmrf(root); });

const refsTo = (target) => {
    const s = intel.findSymbols(target).matches[0];
    assert.ok(s, `symbol ${target}`);
    return [...intel.references(s.id).groups.values()].flat();
};
const at = (refs, path, line) => refs.some(r => r.path === path && r.line === line);

test('Go: a module at a major version (…/v2) is imported under its package name', () => {
    assert.ok(at(refsTo('Module.ID'), 'store/store.go', 13), 'field of type shop.Module');
    assert.ok(at(refsTo('Pool.Delete'), 'store/store.go', 15), 'package var initialised by shop.NewPool()');
});

test('Go: a conversion to a pointer type, (*T)(nil), references T', () => {
    assert.ok(at(refsTo('Engine'), 'shop.go', 35));
});

test("Go: a library type's members are not bound by name to the repository's", () => {
    assert.ok(!at(refsTo('Store.PostForm'), 'store/store.go', 17), 'req.PostForm is a field of *http.Request');
});

test('Go: a local shadows the package function of the same name from its declaration on', () => {
    const stack = refsTo('store/store.go:stack');
    assert.ok(at(stack, 'store/store.go', 22), 'the call that declares the local');
    assert.ok(!at(stack, 'store/store.go', 23), 'the local passed on');
    assert.ok(!at(refsTo('store/store.go:check'), 'store/store.go', 25), 'a local closure called');
});

test('Go: implicit implementations count promoted methods, compare signatures, and an alias is the type it names', () => {
    const impl = (i) => refsTo(i).filter(r => r.kind === 'inherit').map(r => r.src_qname).sort();
    assert.deepEqual(impl('Handler'), ['Base', 'Engine']); // `type Alias = shop.Base` is Base, listed once (as go/types does)
    assert.deepEqual(impl('AdminHandler'), ['Plain']);
});

test('Go: embedded fields by their type name, named collection types, chains on a type assertion', () => {
    const match = refsTo('Regexp.Match');
    assert.ok(at(match, 'match/match.go', 9), 'm.Regexp.Match(s): the embedded field is named after its type');
    assert.ok(at(match, 'match/match.go', 15), 'range over `type HeaderRE map[string]*Regexp`');
    assert.ok(at(refsTo('Info.Name'), 'match/match.go', 30), "v.(Module).Info().Name(): an interface method's result type");
});

test('Go: reopening the index keeps them', async () => {
    intel.close();
    intel = new CodeIntel({ root });
    await intel.open();
    const impl = refsTo('Handler').filter(r => r.kind === 'inherit').map(r => r.src_qname).sort();
    assert.deepEqual(impl, ['Base', 'Engine']);
});

test('Go: a name declared again in an inner block does not erase the type it has outside, and table-driven tests are typed', async () => {
    const root = makeRepo({
        'go.mod': 'module example.com/render\n\ngo 1.21\n',
        'render.go': [
            'package render',
            '',
            'type ASCII struct{ Data string }',
            '',
            'func (r ASCII) WriteContentType() {}',
            '',
            'func (r ASCII) Render() error {',
            '\tr.WriteContentType()',
            '\tfor _, r := range r.Data {',
            '\t\t_ = r',
            '\t}',
            '\treturn nil',
            '}',
            '',
            'type Matcher struct{}',
            '',
            'func (m Matcher) Match(s string) bool { return s != "" }',
            '',
            'type Other struct{}',
            '',
            'func (o Other) Match(s string) bool { return false }',
        ].join('\n'),
        'render_test.go': [
            'package render',
            '',
            'import "testing"',
            '',
            'func TestMatch(t *testing.T) {',
            '\tfor i, tc := range []struct {',
            '\t\trequire Matcher',
            '\t\tinput   string',
            '\t}{',
            '\t\t{require: Matcher{}, input: "a"},',
            '\t} {',
            '\t\tif !tc.require.Match(tc.input) {',
            '\t\t\tt.Fatal(i)',
            '\t\t}',
            '\t}',
            '\ttests := []struct {',
            '\t\tname string',
            '\t\tm, other Matcher',
            '\t}{{name: "x"}}',
            '\tfor _, tt := range tests {',
            '\t\ttt.other.Match(tt.name)',
            '\t}',
            '}',
        ].join('\n'),
    });
    const intel = new CodeIntel({ root });
    await intel.open();
    try {
        const bound = (file, line, name) => intel.store.get(`SELECT d.qname FROM refs r JOIN files f ON f.id = r.file_id JOIN symbols d ON d.id = r.dst_id WHERE f.path = ? AND r.line = ? AND r.name = ?`, file, line, name)?.qname ?? null;
        // `for _, r := range …` rebinds r inside the loop only: the receiver keeps its type before it
        assert.equal(bound('render.go', 8, 'WriteContentType'), 'ASCII.WriteContentType');
        // a field of a struct type written in the loop's own table, and of a table declared first
        assert.equal(bound('render_test.go', 12, 'Match'), 'Matcher.Match');
        assert.equal(bound('render_test.go', 21, 'Match'), 'Matcher.Match');
    } finally { intel.close(); rmrf(root); }
});

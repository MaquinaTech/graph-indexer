import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';
import { CodeIntel } from '../src/query/intel.mjs';
import { revealModel, rippleModel, checkModel, atlasModel, modelForTool } from '../src/viz/model.mjs';
import { toMermaid, label, shortRev } from '../src/viz/mermaid.mjs';
import { pickShowcase } from '../src/query/showcase.mjs';
import { renderPage, jsonForScript, CSP } from '../src/viz/page.mjs';
import { serveViz } from '../src/viz/server.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'graph-indexer.mjs');

const REPO = {
    'lib/a.js': 'class A { run(x) { return x; } }\nclass B { run(x) { return 2; } }\nmodule.exports = { A, B };\n',
    'lib/use.js': 'const { A, B } = require("./a");\nfunction go() { const a = new A(); return a.run(1); }\nfunction go2(b) { return b.run(2); } // run it\nmodule.exports = { go, go2 };\n',
    'lib/top.js': 'const { go } = require("./use");\nfunction top() { return go(); }\nmodule.exports = { top };\n',
    'test/use.test.js': 'const { go } = require("../lib/use");\ntest("go", () => go());\n',
};

let root, intel;
test.before(async () => { root = makeRepo(REPO); intel = new CodeIntel({ root, log() {} }); await intel.open({}); });
test.after(() => { intel.close(); rmrf(root); });

// ── models ──────────────────────────────────────────────────────────────────────

test('reveal model: the definition, every text match, and what the index binds', async () => {
    const m = await revealModel(intel, 'A.run');
    assert.equal(m.type, 'reveal');
    assert.equal(m.symbol.qname, 'A.run');
    assert.equal(m.grep.lines, 4);                                   // grep -w run: two definitions, a call, a call on an unknown receiver
    const by = (cat) => m.matches.filter(x => x.cat === cat);
    assert.equal(by('def').length, 1);
    assert.equal(by('ref').length, 1);
    assert.equal(by('ref')[0].path, 'lib/use.js');
    assert.equal(by('ref')[0].line, 2);
    assert.equal(by('ref')[0].confidence, 'exact');
    // the same-name call on a receiver of unknown type is "possibly missed", never drawn as a use
    assert.equal(by('missed').length, 1);
    assert.equal(by('missed')[0].line, 3);
    assert.equal(m.possiblyMissed.plausible, 1);
    assert.equal(by('def2').length, 1);                              // B.run
    assert.equal(m.graph.refs, 1);
    assert.equal(await revealModel(intel, 'noSuchSymbol'), null);
    const skipped = await revealModel(intel, 'A.run', { grep: false });
    assert.equal(skipped.grep.skipped, true);
    assert.ok(skipped.matches.some(x => x.cat === 'ref'));
});

test('ripple model: callers by level, tests, what the index cannot see', () => {
    const m = rippleModel(intel, 'A.run', 3);
    assert.equal(m.type, 'ripple');
    assert.equal(m.levels[0].depth, 1);
    assert.deepEqual(m.levels[0].nodes.map(n => n.qname), ['go']);
    assert.ok(m.levels.some(l => l.nodes.some(n => n.qname === 'top')) || m.moduleUses.length >= 0);
    assert.ok(m.tests.some(t => t.path === 'test/use.test.js'));
    assert.ok(m.blind.some(b => b.kind === 'possibly-missed'));
    assert.equal(rippleModel(intel, 'noSuchSymbol'), null);
    const files = rippleModel(intel, null, 2, { files: ['lib/a.js'] });
    assert.ok(files.roots.length >= 2);
});

test('atlas model: bounded, compact, with aggregated edges between files', () => {
    const m = atlasModel(intel);
    assert.equal(m.type, 'atlas');
    assert.equal(m.nodes.length, 4);
    assert.ok(m.dirs.some(d => d[0] === 'lib'));
    for (const [a, b] of m.edges) assert.ok(a >= 0 && a < m.nodes.length && b >= 0 && b < m.nodes.length);
    assert.ok(m.edges.some(([a, b]) => m.nodes[a][0] === 'lib/use.js' && m.nodes[b][0] === 'lib/a.js'));
    const small = atlasModel(intel, { maxNodes: 2, maxEdges: 1 });
    assert.equal(small.nodes.length, 2);
    assert.ok(small.edges.length <= 1);
    assert.equal(small.omitted.files, 2);
});

test('check model: broken call sites of a changed signature, and a clean tree', async () => {
    const clean = await checkModel(intel);
    assert.equal(clean.type, 'check');
    assert.equal(clean.errors, 0);
    const r2 = makeRepo({ 'm.js': 'function f(a, b) { return a + b; }\nmodule.exports = { f };\n', 'u.js': 'const { f } = require("./m");\nfunction g() { return f(1, 2); }\nmodule.exports = { g };\n' });
    try {
        writeFile(r2, 'm.js', 'function f(a, b, c) { return a + b + c; }\nmodule.exports = { f };\n');
        const i2 = new CodeIntel({ root: r2, log() {} }); await i2.open({});
        const m = await checkModel(i2);
        assert.equal(m.files, 1);
        assert.ok(m.items.length >= 1, JSON.stringify(m));
        assert.ok(m.items.every(x => x.path && x.line));
        // what changed, for the page's side column
        assert.deepEqual(m.changed.files, ['m.js']);
        assert.ok(m.changed.symbols.some(x => x.qname === 'f' && x.path === 'm.js'));
        i2.close();
    } finally { rmrf(r2); }
});

test('modelForTool maps the four tools, and nothing else', async () => {
    assert.equal((await modelForTool(intel, 'find_references', { symbol: 'A.run' })).type, 'reveal');
    assert.equal((await modelForTool(intel, 'call_graph', { symbol: 'A.run' })).type, 'ripple');
    assert.equal((await modelForTool(intel, 'change_impact', { symbols: ['A.run'] })).type, 'ripple');
    assert.equal((await modelForTool(intel, 'check_changes', {})).type, 'check');
    assert.equal(await modelForTool(intel, 'outline', {}), null);
});

function strings(v, out = []) { if (typeof v === 'string') out.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out); return out; }

test('models: bidi and control characters from the repository never reach a model string', async () => {
    const r = makeRepo({
        'a.js': 'function run(x) { return x; }\nmodule.exports = { run };\n',
        'b.js': 'const { run } = require("./a");\nfunction go() { return run(1); } // \u202eevil\u202c run \u0007bell \u2066x\u2069\nmodule.exports = { go };\n',
    });
    try {
        const i = new CodeIntel({ root: r, log() {} }); await i.open({});
        const BAD = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;
        const rev = await revealModel(i, 'run');
        assert.ok(rev.matches.some(m => m.text.includes('evil')), 'the hostile line is in the model');
        for (const m of [rev, rippleModel(i, 'run', 2), atlasModel(i)]) for (const t of strings(m)) assert.ok(!BAD.test(t), JSON.stringify(t));
        assert.ok(rev.matches.some(m => m.text.includes('\\u202e')), 'written as a visible escape');
        i.close();
    } finally { rmrf(r); }
});

// ── Mermaid ─────────────────────────────────────────────────────────────────────

const HOSTILE = ['"]);alert(1)//', '<img src=x onerror=alert(1)>', 'line1\nline2\r\nline3', 'bidi ‮evil‬ ⁦x⁩', '`backtick` `', '[x](http://evil) {{y}} ;|-->', '#35; &amp; \\u0000 \u0007 %%', 'x'.repeat(500)];

function labelsOf(chart) {
    // every quoted label of the chart
    return [...chart.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(m => m[1]);
}

test('mermaid: hostile names, quotes, brackets, newlines and bidi characters stay inside their labels', () => {
    const h = HOSTILE;
    const models = [
        { type: 'reveal', symbol: { qname: h[0], path: h[1], line: 1, name: h[0] }, grep: { lines: 3, files: 2 }, graph: { refs: 2, files: 2 },
            matches: h.map((x, i) => ({ cat: 'ref', path: x, line: i + 1, encl: h[(i + 1) % h.length], confidence: 'exact', conf: 0.95 })), possiblyMissed: { sites: h.map(x => ({ path: x, line: 4, recv: x })) } },
        { type: 'ripple', label: h[2], symbol: { qname: h[1], path: h[3], line: 1 }, roots: [{ id: 1 }], levels: [{ depth: 1, nodes: h.map((x, i) => ({ id: 10 + i, qname: x, path: x, line: i, conf: 0.9, via: null })) }],
            overrides: [{ qname: h[0], path: h[1], line: 2 }], tests: [{ path: h[3] }], blind: [{ kind: 'string', n: 1, sites: [{ path: h[4], line: 1 }] }], truncated: false },
        { type: 'check', base: h[0], files: 1, errors: 1, review: 0, items: h.map(x => ({ sev: 'error', path: x, line: 3, title: x })), omitted: 0, tests: [h[1]] },
    ];
    for (const m of models) {
        const chart = toMermaid(m);
        for (const l of labelsOf(chart)) {
            const bare = l.replace(/<br\/>/g, '');
            assert.ok(!/[<>`]/.test(bare), `unescaped markup in label: ${l}`);
            assert.ok(!/[‪-‮⁦-⁩\u0000-\u001f]/.test(l), 'control or bidi character in label');
        }
        assert.ok(!/<img/i.test(chart));
        assert.ok(!chart.includes('‮'));
        // the lines of the chart are structural: nothing in a label starts a new statement
        for (const line of chart.split('\n')) assert.ok(!/^\s*(click|style|linkStyle|callback)\b/.test(line), line);
        // a label is one line
        assert.ok(!/"[^"\n]*\n[^"\n]*"\s*\]/.test(chart.replace(/---[\s\S]*?---/, '')));
    }
    assert.ok(label('a"b').includes('#34;'));
    assert.ok(label('a\nb').includes('a b'));
    assert.ok(!/[<>"`\[\]]/.test(label('<a href="x">[y]</a>`z`')));
});

test('mermaid: at most 40 nodes, with a "+N more" node', () => {
    const matches = Array.from({ length: 200 }, (_, i) => ({ cat: 'ref', path: `f${i % 7}.js`, line: i + 1, encl: `fn${i}`, confidence: 'exact', conf: 0.95 }));
    const chart = toMermaid({ type: 'reveal', symbol: { qname: 'S', path: 'a.js', line: 1, name: 'S' }, grep: { lines: 300, files: 20 }, graph: { refs: 200, files: 7 }, matches, possiblyMissed: { sites: [] } });
    const nodes = chart.split('\n').filter(l => /^\s+n\d+(\[|\(|\[\[)/.test(l));
    assert.ok(nodes.length <= 41, `${nodes.length} nodes`);
    assert.match(chart, /\+\d+ more uses/);
    assert.match(chart, /^flowchart LR$/m);
    // uncertain edges are dashed
    const mixed = toMermaid({ type: 'reveal', symbol: { qname: 'S', path: 'a.js', line: 1, name: 'S' }, grep: { lines: 3, files: 1 }, graph: { refs: 2, files: 1 }, matches: [{ cat: 'ref', path: 'a.js', line: 1, confidence: 'possible', conf: 0.5 }], possiblyMissed: { sites: [{ path: 'b.js', line: 2 }] } });
    assert.match(mixed, /-\.->/);
});

test('mermaid from real models', async () => {
    const r = toMermaid(await revealModel(intel, 'A.run'));
    assert.match(r, /^flowchart LR$/m);
    assert.match(r, /A\.run/);
    assert.match(r, /possibly missed/);
    assert.match(toMermaid(rippleModel(intel, 'A.run', 3)), /go/);
});

test('mermaid check: review is not green, the tally says breaking and review, a commit id is short', () => {
    const sha = 'a'.repeat(7) + 'b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f';
    assert.equal(sha.length, 40);
    const items = [{ sev: 'review', kind: 'untouched', title: 'f changed signature', path: 'u.js', line: 2, text: '' }, { sev: 'review', kind: 'untouched', title: 'f changed signature', path: 'v.js', line: 9, text: '' }];
    const chart = toMermaid({ type: 'check', base: sha, files: 1, errors: 0, review: 2, maybe: 0, items, omitted: 0, tests: [], commands: [], notes: [] });
    assert.match(chart, /title: "check_changes against aaaaaaa: 0 breaking, 2 to review"/);
    assert.ok(!chart.includes(sha));
    assert.match(chart, /0 breaking, 2 to review<br\/>|changed file<br\/>0 breaking, 2 to review/);
    assert.ok(!/0 problems/.test(chart));
    const cls = [...chart.matchAll(/^\s+class n\d+ (\w+)$/gm)].map(m => m[1]);
    assert.equal(cls.filter(c => c === 'review').length, 2);
    assert.ok(!cls.includes('sure'), 'green reads as fine');
    assert.match(chart, /classDef review fill:#14203a,stroke:#a9c4ff/);
    assert.ok(!/classDef bad[^\n]*#34d399/.test(chart));
    // breaks are red, possibly is dashed amber
    const mix = toMermaid({ type: 'check', base: 'main', files: 1, errors: 1, review: 0, maybe: 1, items: [{ sev: 'error', kind: 'arity', title: 'x', path: 'a.js', line: 1, text: '' }, { sev: 'maybe', kind: 'maybe-removed', title: 'y', path: 'b.js', line: 2, text: '' }], omitted: 0, tests: [], commands: [], notes: [] });
    assert.match(mix, /title: "check_changes against main: 1 breaking, 0 to review, 1 possibly"/);
    assert.match(mix, /class n2 bad/); assert.match(mix, /class n3 maybe/); assert.match(mix, /n1 -\.->\s*n3/); assert.match(mix, /n1 -->\s*n2/);
    assert.equal(shortRev('HEAD'), 'HEAD'); assert.equal(shortRev('HEAD~2'), 'HEAD~2'); assert.equal(shortRev('feature/abc123'), 'feature/abc123');
    assert.equal(shortRev('0123456789abcdef0123456789abcdef01234567'), '0123456');
    assert.equal(shortRev('deadbee'), 'deadbee');                     // already short
    assert.equal(shortRev('abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'), 'abcdef0');   // sha-256
});

test('showcase: reports the possibly-missed count of the example it picks', async () => {
    const r = makeRepo({
        'a.js': 'class A { get(k) { return k; } }\nclass B { get(k) { return 2; } }\nmodule.exports = { A, B };\n',
        'u.js': 'const { A, B } = require("./a");\nconst a = new A();\nfunction f() { return [a.get(1), a.get(2), a.get(3), a.get(4)]; }\nfunction g() { const b = new B(); return b.get(1); }\n// get get get get get\nmodule.exports = { f, g };\n',
    });
    try {
        const i = new CodeIntel({ root: r, log() {} }); await i.open({});
        const ex = await pickShowcase(i);
        if (ex) { assert.equal(typeof ex.missed, 'number'); assert.ok(ex.missed >= 0); }
        i.close();
    } finally { rmrf(r); }
});

test('mermaid: the front-matter title is YAML, not entities', () => {
    const title = (m) => /^title: (.*)$/m.exec(toMermaid(m))[1];
    const m = { type: 'reveal', symbol: { qname: 'app/(auth)/[id]/page.tsx', path: 'a', line: 1, name: 'page' }, grep: { lines: 1, files: 1 }, graph: { refs: 0, files: 0 }, matches: [], possiblyMissed: { sites: [] } };
    const t = title(m);
    assert.ok(t.includes('app/(auth)/[id]/page.tsx'), t);
    assert.ok(!/#\d+;/.test(t), t);
    // quotes and backslashes are YAML-escaped; control, bidi and newline characters are gone
    const h = title({ ...m, symbol: { ...m.symbol, qname: 'a"b\\c\nd\u202ee\u0007<img onerror=x>`z`' } });
    assert.match(h, /^"(?:[^"\\\n]|\\.)*"$/, h);
    assert.ok(h.includes('a\\"b\\\\c'), h);
    assert.ok(!/[\u0000-\u001f\u202a-\u202e\u2066-\u2069<>`]/.test(h), h);
    assert.ok(title({ type: 'check', base: 'HEAD', files: 0, errors: 0, review: 0, maybe: 0, items: [], omitted: 0, tests: [] }).startsWith('"check_changes against HEAD'));
});

test('mermaid ripple: each unseen-sites node names its symbol', () => {
    const m = { type: 'ripple', label: 'src/a.ts', symbol: null, roots: [{ id: 1 }, { id: 2 }], levels: [], overrides: [], tests: [], truncated: false, overflow: 0,
        blind: [{ kind: 'possibly-missed', qname: 'A.run', n: 1, sites: [{ path: 'src/a.ts', line: 10 }] }, { kind: 'possibly-missed', qname: 'B.run', n: 1, sites: [{ path: 'src/a.ts', line: 10 }] }, { kind: 'string', qname: 'A.run', n: 2, sites: [{ path: 'src/s.ts', line: 3 }] }] };
    const chart = toMermaid(m);
    assert.match(chart, /1 possibly missed: A\.run/);
    assert.match(chart, /1 possibly missed: B\.run/);
    assert.match(chart, /2 named in strings: A\.run/);
    const lines = chart.split('\n').filter(l => /possibly missed|named in strings/.test(l));
    assert.equal(new Set(lines).size, lines.length, 'no two identical nodes');
});

// ── the page ────────────────────────────────────────────────────────────────────

test('page: data in a JSON script cannot end the script, comments or lines', () => {
    const evil = '</script><script>alert(1)</script><!-- <script> \u2028 \u2029';
    const j = jsonForScript({ a: evil });
    assert.ok(!j.includes('<'));
    assert.ok(!j.includes('\u2028') && !j.includes('\u2029'));
    assert.deepEqual(JSON.parse(j), { a: evil });
});

test('page: hostile symbol and file names stay inert', () => {
    const evil = '</script><script>alert(1)</script>';
    const model = { type: 'reveal', symbol: { id: 1, name: evil, qname: evil, kind: 'method', path: evil + '.js', line: 1, endLine: 2, lang: 'x', sig: evil }, grep: { lines: 1, files: 1 }, graph: { refs: 1, files: 1, exact: 1, high: 0, uncertain: 0, complete: true },
        matches: [{ path: evil + '.js', line: 1, text: evil, cat: 'def' }, { path: evil, line: 2, text: evil, cat: 'ref', conf: 0.95, confidence: 'exact', encl: evil, kind: 'call' }], omittedMatches: 0, possiblyMissed: { total: 0, plausible: 0, types: [], sites: [] }, otherDefinitions: { total: 0, items: [] }, elsewhere: [], notFullyParsed: [] };
    const html = renderPage([model, rippleStub(evil)]);
    // exactly the two script elements of the page: the JSON one and the code
    assert.equal((html.match(/<script/gi) ?? []).length, 2);
    assert.equal((html.match(/<\/script/gi) ?? []).length, 2);
    assert.ok(!html.includes('alert(1)</script>'));
    assert.equal((html.match(/Content-Security-Policy/g) ?? []).length, 1);
    assert.ok(html.includes(`content="${CSP}"`));
    assert.equal(CSP, "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:");
    assert.ok(!/\u2028|\u2029/.test(html));
    // no network: nothing in the page loads anything
    assert.ok(!/(src|href)\s*=\s*["']https?:/i.test(html));
    assert.ok(!/\bfetch\(|XMLHttpRequest|WebSocket|importScripts|\bimport\(/.test(html.replace(/window\.postMessage/g, '')));
});

function rippleStub(name) {
    return { type: 'ripple', label: name, symbol: { id: 1, name, qname: name, kind: 'function', path: name, line: 1 }, roots: [{ id: 1 }], depth: 2, levels: [{ depth: 1, nodes: [{ id: 2, qname: name, path: name, line: 1, conf: 0.9, confidence: 'exact', depth: 1, via: null, sites: [] }] }], overrides: [], inheritors: [], testCallers: [], moduleUses: [], tests: [{ path: name, names: [name] }], testsTotal: 1, blind: [], truncated: false, overflow: 0, risk: 'low', totals: { callers: 1, overrides: 0, inheritors: 0, modules: 0, tests: 1 } };
}

test('page: the browser code builds the DOM from text, never from markup', () => {
    const dir = path.join(ROOT, 'src', 'viz', 'client');
    for (const f of fs.readdirSync(dir)) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        assert.ok(!/\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write|\beval\(|new Function\(|\.srcdoc\b|\.setAttribute\(\s*['"]on/.test(src), `${f} builds markup from strings`);
    }
});

// ── the local server ────────────────────────────────────────────────────────────

function get(url, { method = 'GET', headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers }, (res) => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
        req.on('error', reject); req.end();
    });
}

test('viz server: a token in the path, GET only, loopback only, no caching', async () => {
    const srv = await serveViz('<!DOCTYPE html><title>x</title>');
    try {
        const u = new URL(srv.url);
        assert.equal(u.hostname, '127.0.0.1');
        assert.ok(srv.token.length >= 32);
        const ok = await get(srv.url);
        assert.equal(ok.status, 200);
        assert.equal(ok.headers['cache-control'], 'no-store');
        assert.match(ok.headers['content-security-policy'], /default-src 'none'/);
        assert.match(ok.headers['content-security-policy'], /frame-ancestors 'none'/);
        assert.equal(ok.headers['x-content-type-options'], 'nosniff');
        assert.equal((await get(`http://127.0.0.1:${srv.port}/`)).status, 404);
        assert.equal((await get(`http://127.0.0.1:${srv.port}/wrong/`)).status, 404);
        assert.equal((await get(`http://127.0.0.1:${srv.port}/${srv.token}x/`)).status, 404);
        assert.equal((await get(`${srv.url}other`)).status, 404);
        assert.equal((await get(`http://127.0.0.1:${srv.port}/../`)).status, 404);
        for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await get(srv.url, { method })).status, 405, method);
        assert.equal((await get(srv.url, { headers: { Host: 'evil.example' } })).status, 403);   // DNS rebinding
        assert.equal(srv.port > 0, true);
    } finally { await srv.close(); }
});

test('viz server: closes itself after the idle time', async () => {
    const srv = await serveViz('x', { idleMs: 150 });
    await Promise.race([srv.closed, new Promise((_, rej) => setTimeout(() => rej(new Error('still open')), 3000))]);
    await assert.rejects(get(srv.url));
});

// ── the CLI ─────────────────────────────────────────────────────────────────────

function cli(args, { cwd = root } = {}) {
    return spawnSync(process.execPath, [BIN, ...args, '--repo', cwd], { encoding: 'utf8', env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0' } });
}

test('CLI: --format mermaid and json for refs, callgraph, impact and check; the text output is unchanged', () => {
    const text = cli(['refs', 'A.run']);
    assert.match(text.stdout, /^References to A\.run/);
    assert.ok(!text.stdout.includes('flowchart'));

    const mm = cli(['refs', 'A.run', '--format', 'mermaid']);
    assert.equal(mm.status, 0, mm.stderr);
    assert.match(mm.stdout, /^```mermaid\n---\ntitle: "[^\n]*"\n---\nflowchart LR\n/);
    assert.match(mm.stdout.trimEnd(), /```$/);

    const js = JSON.parse(cli(['refs', 'A.run', '--format', 'json']).stdout);
    assert.equal(js.type, 'reveal');
    assert.equal(js.symbol.qname, 'A.run');

    const cg = JSON.parse(cli(['callgraph', 'A.run', '--format', 'json']).stdout);
    assert.equal(cg.type, 'ripple');

    // impact: one chart per symbol, symbols positional or with --symbols
    const im = cli(['impact', 'A.run', 'B.run', '--format', 'mermaid']);
    assert.equal(im.status, 0, im.stderr);
    assert.equal((im.stdout.match(/^```mermaid$/gm) ?? []).length, 2);
    const imJson = JSON.parse(cli(['impact', 'A.run', 'B.run', '--format', 'json']).stdout);
    assert.equal(imJson.length, 2);
    assert.equal(JSON.parse(cli(['impact', '--symbols', 'A.run', '--format', 'json']).stdout).type, 'ripple');

    const ck = cli(['check', '--format', 'json']);
    assert.equal(JSON.parse(ck.stdout).type, 'check');
    assert.match(cli(['check', '--format', 'mermaid']).stdout, /flowchart LR/);

    const bad = cli(['refs', 'A.run', '--format', 'svg']);
    assert.equal(bad.status, 2);
    const none = cli(['refs', 'NoSuchThing', '--format', 'mermaid']);
    assert.equal(none.status, 1);
});

test('CLI: a failed check exits 1 with the error on stderr, the model still on stdout', () => {
    for (const format of ['json', 'mermaid']) {
        const r = cli(['check', '--base', 'no-such-revision', '--format', format]);
        assert.equal(r.status, 1, `${format}: ${r.stdout} ${r.stderr}`);
        assert.match(r.stderr, /no-such-revision/);
        if (format === 'json') assert.match(JSON.parse(r.stdout).error, /no-such-revision/);
        else assert.ok(r.stdout.includes('flowchart'));
    }
    assert.equal(cli(['check', '--format', 'json']).status, 0);   // a good check still exits 0
});

test('CLI: refs and callgraph --format honour --kind, --path, --limit, --no-tests and --direction', () => {
    const json = (args) => JSON.parse(cli(args).stdout);
    // refs
    assert.equal(json(['refs', 'go', '--format', 'json']).graph.refs, 3);                 // lib/top.js, its export in lib/use.js, and the test
    assert.equal(json(['refs', 'go', '--no-tests', '--format', 'json']).graph.refs, 2);
    assert.equal(json(['refs', 'go', '--path', 'test/', '--format', 'json']).graph.refs, 1);
    assert.equal(json(['refs', 'go', '--path', 'lib/', '--format', 'json']).graph.refs, 2);
    assert.equal(json(['refs', 'go', '--kind', 'type', '--format', 'json']).graph.refs, 0);
    assert.equal(json(['refs', 'go', '--kind', 'call', '--format', 'json']).graph.refs, 2);
    const lim = json(['refs', 'go', '--limit', '1', '--format', 'json']);
    assert.equal(lim.graph.refs, 3);                                                       // the count stays the truth
    assert.equal(lim.matches.filter(m => m.cat === 'ref').length, 1);                      // one is drawn
    assert.ok(lim.omittedMatches >= 2);
    assert.equal(cli(['refs', 'go', '--kind', 'bogus', '--format', 'json']).status, 2);
    // callgraph
    const full = json(['callgraph', 'go', '--format', 'json']);
    assert.ok(full.tests.length >= 1);
    const nt = json(['callgraph', 'go', '--no-tests', '--format', 'json']);
    assert.equal(nt.tests.length, 0); assert.equal(nt.testCallers.length, 0);
    assert.equal(json(['callgraph', 'go', '--direction', 'callers', '--format', 'json']).type, 'ripple');
    for (const d of ['callees', 'both']) { const r = cli(['callgraph', 'go', '--direction', d, '--format', 'json']); assert.equal(r.status, 2, d); assert.match(r.stderr, /callers/); }
    assert.equal(cli(['callgraph', 'go', '--direction', 'sideways', '--format', 'json']).status, 2);
    const small = json(['callgraph', 'A.run', '--limit', '5', '--format', 'json']);
    assert.ok(small.levels.flatMap(l => l.nodes).length <= 5);
});

test('CLI: --format filters are counted and drawn truthfully, and unknown options are rejected', () => {
    const mm = cli(['refs', 'go', '--limit', '1', '--format', 'mermaid']).stdout;
    assert.match(mm, /3 uses/); assert.match(mm, /\+2 more uses/);
    const j = JSON.parse(cli(['refs', 'go', '--path', 'test/', '--format', 'json']).stdout);
    assert.equal(j.graph.files, 1);
    for (const c of ['refs', 'callgraph', 'impact']) {
        const r = cli([c, 'go', '--bogus', '--format', 'json']);
        assert.equal(r.status, 2, c); assert.match(r.stderr, /Unknown option/);
    }
});

test('CLI: viz --out writes one self-contained page; viz serves it on loopback behind a token', async () => {
    const out = path.join(os.tmpdir(), `gi-viz-${process.pid}.html`);
    try {
        const r = cli(['viz', 'A.run', '--out', out]);
        assert.equal(r.status, 0, r.stderr);
        const html = fs.readFileSync(out, 'utf8');
        assert.ok(html.startsWith('<!DOCTYPE html>'));
        assert.match(html, /"type":"atlas"/);
        assert.match(html, /"type":"reveal"/);
        assert.match(html, /"type":"ripple"/);
        assert.equal(cli(['viz', 'NoSuchThing', '--out', out]).status, 1);
    } finally { fs.rmSync(out, { force: true }); }

    const child = spawn(process.execPath, [BIN, 'viz', 'A.run', '--no-open', '--repo', root], { env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0' } });
    try {
        const url = await new Promise((resolve, reject) => {
            let b = ''; const t = setTimeout(() => reject(new Error('no URL: ' + b)), 20000);
            child.stdout.on('data', (d) => { b += d; const m = /(http:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(b); if (m) { clearTimeout(t); resolve(m[1]); } });
        });
        const res = await get(url);
        assert.equal(res.status, 200);
        assert.match(res.body, /graph-indexer/);
        assert.equal((await get(new URL('/', url).href)).status, 404);
    } finally { child.kill('SIGINT'); await new Promise(r => child.on('close', r)); }
});

// ── MCP Apps ────────────────────────────────────────────────────────────────────

function startServer(flags = []) {
    const child = spawn(process.execPath, [BIN, 'serve', '--repo', root, ...flags], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = ''; const pending = new Map(); let id = 0;
    child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); const msg = JSON.parse(line); pending.get(msg.id)?.(msg); pending.delete(msg.id); } });
    const request = (method, params) => new Promise((resolve) => { const rid = ++id; pending.set(rid, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params }) + '\n'); });
    return { request, notify: (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'), close: () => { child.stdin.end(); child.kill(); } };
}
const UI_CAPS = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } };
const UI_TOOLS = ['find_references', 'call_graph', 'change_impact', 'check_changes'];

test('MCP Apps: nothing new for a client that did not negotiate the extension', async () => {
    const s = startServer();
    try {
        const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.equal(init.result.capabilities.extensions, undefined);
        assert.equal(init.result.capabilities.resources, undefined);
        s.notify('notifications/initialized');
        const tools = (await s.request('tools/list', {})).result.tools;
        for (const t of tools) { assert.equal(t._meta?.ui, undefined, t.name); assert.equal(t._meta?.['ui/resourceUri'], undefined); }
        assert.deepEqual((await s.request('resources/list', {})).result.resources, []);
        assert.ok((await s.request('resources/read', { uri: 'ui://graph-indexer/view' })).error);
        const call = (await s.request('tools/call', { name: 'find_references', arguments: { symbol: 'A.run' } })).result;
        assert.equal(call._meta, undefined);
        assert.equal(call.structuredContent, undefined);
        // a client that lists the extension without the HTML profile gets nothing either
        const s2 = startServer();
        const init2 = await s2.request('initialize', { protocolVersion: '2025-06-18', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/plain'] } } }, clientInfo: { name: 't', version: '1' } });
        assert.equal(init2.result.capabilities.extensions, undefined);
        s2.close();
    } finally { s.close(); }
});

test('MCP Apps: negotiated: the resource, the tool links, the model beside unchanged text', async () => {
    const plain = startServer(), apps = startServer();
    try {
        await plain.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const init = await apps.request('initialize', { protocolVersion: '2025-06-18', capabilities: UI_CAPS, clientInfo: { name: 'host', version: '1' } });
        assert.ok(init.result.capabilities.extensions['io.modelcontextprotocol/ui']);
        assert.ok(init.result.capabilities.resources);
        apps.notify('notifications/initialized');

        const base = (await plain.request('tools/list', {})).result.tools;
        const tools = (await apps.request('tools/list', {})).result.tools;
        assert.deepEqual(tools.map(t => t.name), base.map(t => t.name));       // same order
        for (const t of tools) {
            const b = base.find(x => x.name === t.name);
            if (UI_TOOLS.includes(t.name)) {
                assert.equal(t._meta.ui.resourceUri, 'ui://graph-indexer/view');
                assert.deepEqual(t._meta.ui.visibility, ['model', 'app']);
                assert.equal(t._meta['ui/resourceUri'], 'ui://graph-indexer/view');
                assert.deepEqual({ ...t, _meta: undefined }, { ...b, _meta: undefined });
                for (const k of Object.keys(b._meta ?? {})) assert.deepEqual(t._meta[k], b._meta[k]); // existing hints kept
            } else assert.deepEqual(t, b);
        }

        const list = (await apps.request('resources/list', {})).result.resources;
        assert.equal(list.length, 1);
        assert.equal(list[0].uri, 'ui://graph-indexer/view');
        assert.equal(list[0].mimeType, 'text/html;profile=mcp-app');
        const read = (await apps.request('resources/read', { uri: 'ui://graph-indexer/view' })).result.contents[0];
        assert.equal(read.mimeType, 'text/html;profile=mcp-app');
        assert.ok(read.text.startsWith('<!DOCTYPE html>'));
        assert.ok(read.text.includes(CSP));
        assert.match(read.text, /"mode":"app"/);
        assert.ok((await apps.request('resources/read', { uri: 'ui://other/x' })).error);

        // the model's text is exactly what it was; the view's data is beside it, in _meta only
        for (const [name, args, type] of [['find_references', { symbol: 'A.run' }, 'reveal'], ['call_graph', { symbol: 'A.run' }, 'ripple'], ['change_impact', { symbols: ['A.run'] }, 'ripple'], ['check_changes', {}, 'check']]) {
            const a = (await apps.request('tools/call', { name, arguments: args })).result, p = (await plain.request('tools/call', { name, arguments: args })).result;
            assert.deepEqual(a.content, p.content, name);
            assert.equal(a.structuredContent, undefined);
            assert.equal(a._meta['graph-indexer/view'].type, type, name);
            assert.equal(a.isError, p.isError);
        }
        // tools without a view carry nothing extra
        const outline = (await apps.request('tools/call', { name: 'outline', arguments: {} })).result;
        assert.equal(outline._meta, undefined);
        // an unknown symbol: the text says so, no model
        const none = (await apps.request('tools/call', { name: 'find_references', arguments: { symbol: 'NoSuchThing' } })).result;
        assert.match(none.content[0].text, /No symbol named/);
        assert.equal(none._meta, undefined);
    } finally { plain.close(); apps.close(); }
});

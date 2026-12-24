import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { revealModel, rippleModel, checkModel, modelForTool } from '../src/viz/model.mjs';
import { toMermaid } from '../src/viz/mermaid.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');

async function open(files) {
    const root = makeRepo(files);
    const intel = new CodeIntel({ root, log() {} });
    await intel.open({});
    return { root, intel, done() { intel.close(); rmrf(root); } };
}
const fns = (n, body) => Array.from({ length: n }, (_, i) => `function c${i}() { return ${body}; }`).join('\n');

test('check view and chart count the tool\'s totals, not the uses the report keeps', async () => {
    const r = await open({ 'a.js': 'function gone() { return 1; }\nmodule.exports = { gone };\n', 'u.js': `const { gone } = require("./a");\n${fns(30, 'gone()')}\nmodule.exports = { c0 };\n` });
    try {
        writeFile(r.root, 'a.js', 'module.exports = {};\n');
        const text = await callTool(r.intel, 'check_changes', {});
        const problems = Number(/(\d+) problems? found/.exec(text)[1]);
        assert.ok(problems >= 30, text);
        const m = await checkModel(r.intel);
        assert.equal(m.errors, problems);
        assert.ok(m.items.length < problems);                       // the report keeps 12 uses
        assert.equal(m.omitted, problems - m.items.length);         // and says how many it left out
        const chart = toMermaid(m);
        assert.match(chart, new RegExp(`${problems} breaking`));
        assert.match(chart, new RegExp(`\\+${problems - m.items.length} more`));
    } finally { r.done(); }
});

const TS = {
    'base.ts': 'export class Base { run(x: number) { return x; } }\nexport class Kid extends Base { run(x: number) { return x + 1; } }\n',
    'use.ts': 'import { Base, Kid } from "./base";\nexport function viaBase(b: Base) { return b.run(1); }\nexport function viaKid(k: Kid) { return k.run(2); }\nexport function kidAgain(k: Kid) { return k.run(3); }\n',
};

test('reveal counts each use by the word the text answer gives it', async () => {
    const r = await open(TS);
    try {
        const text = await callTool(r.intel, 'find_references', { symbol: 'Kid.run' });
        const said = Object.fromEntries([...text.split('\n')[0].matchAll(/(\d+) (exact|high|likely|possible)/g)].map(x => [x[2], Number(x[1])]));
        assert.ok(said.high >= 1, text);                            // a call through the parent type is not exact
        const m = await revealModel(r.intel, 'Kid.run');
        assert.equal(m.graph.exact, said.exact ?? 0);
        assert.equal(m.graph.high, said.high ?? 0);
        assert.equal(m.graph.uncertain, (said.likely ?? 0) + (said.possible ?? 0));
        assert.ok(!/ 0 breaking/.test(toMermaid(m)));
    } finally { r.done(); }
});

test('reveal says "complete" in the tool\'s words, and names the other definitions that took same-name calls', async () => {
    const r = await open({
        'a.ts': 'export class A { go() { return 1; } }\nexport class B { go() { return 2; } }\n',
        'u.ts': 'import { A, B } from "./a";\nexport function f(a: A, b: B) { return a.go() + b.go(); }\n',
    });
    try {
        const text = await callTool(r.intel, 'find_references', { symbol: 'A.go' });
        const m = await revealModel(r.intel, 'A.go');
        assert.ok(m.graph.complete, text);
        assert.match(m.graph.complete, /here or to the definitions named above/);
        assert.ok(text.includes(m.graph.complete));
        assert.ok(m.elsewhere.some(e => e.qname === 'B.go'));
        // the filters of the call decide it too: a kind that is not a call is never "complete"
        assert.equal((await revealModel(r.intel, 'A.go', { kinds: ['type'] })).graph.complete, null);
        assert.match((await revealModel(r.intel, 'A.go', { includeTests: false })).graph.complete, /outside tests/);
    } finally { r.done(); }
});

test('the view of a call is drawn with the arguments of the call', async () => {
    const r = await open({
        'lib/a.js': 'function a() { return 1; }\nfunction b() { return a(); }\nmodule.exports = { a, b };\n',
        'test/a.test.js': 'const { a } = require("../lib/a");\ntest("a", () => a());\n',
    });
    try {
        assert.equal(await modelForTool(r.intel, 'call_graph', { symbol: 'a', direction: 'callees' }), null);   // no picture: the text stands alone
        assert.equal((await modelForTool(r.intel, 'call_graph', { symbol: 'a', direction: 'callers' })).type, 'ripple');
        const all = await modelForTool(r.intel, 'find_references', { symbol: 'a' });
        const noTests = await modelForTool(r.intel, 'find_references', { symbol: 'a', include_tests: false });
        assert.ok(all.graph.refs > noTests.graph.refs);
        assert.equal((await modelForTool(r.intel, 'find_references', { symbol: 'a', path: 'test/' })).graph.files, 1);
        assert.equal((await modelForTool(r.intel, 'find_references', { symbol: 'a', kind: 'type' })).graph.refs, 0);
        const ct = (await modelForTool(r.intel, 'call_graph', { symbol: 'a', include_tests: false }));
        assert.equal(ct.tests.length, 0);
    } finally { r.done(); }
});

test('the reveal sent over MCP is capped, keeps the definition, and counts what it leaves out', async () => {
    const r = await open({ 'lib.js': 'function tr() { return 1; }\nmodule.exports = { tr };\n', 'use.js': `const { tr } = require("./lib");\n${fns(60, 'tr()')}\n` });
    try {
        const full = await revealModel(r.intel, 'tr');
        const m = await revealModel(r.intel, 'tr', { maxMatches: 10, maxKeep: 10 });
        assert.equal(m.matches.length, 10);
        assert.ok(m.matches.some(x => x.cat === 'def'));
        assert.equal(m.graph.refs, full.graph.refs);                 // the numbers are the tool's, not the drawing's
        assert.equal(m.omittedMatches, full.matches.length - 10);
        assert.equal(m.graph.drawn, 9);
        const chart = toMermaid(m, { maxNodes: 40 });
        assert.match(chart, new RegExp(`\\+${m.graph.refs - m.graph.drawn} more uses`));
        assert.ok(JSON.stringify(await modelForTool(r.intel, 'find_references', { symbol: 'tr' }, { compact: true })).length < JSON.stringify(full).length + 1);
    } finally { r.done(); }
});

test('ripple: the headline and the risk are the tool\'s own, whatever part is drawn', async () => {
    const r = await open({ 'lib.js': 'function tr() { return 1; }\nmodule.exports = { tr };\n', 'use.js': `const { tr } = require("./lib");\n${fns(450, 'tr()')}\n` });
    try {
        const text = await callTool(r.intel, 'change_impact', { symbols: ['tr'] });
        const m = rippleModel(r.intel, 'tr', 2, { maxNodes: 50 });
        assert.equal(m.risk, 'high');
        assert.match(text, /risk: high/);
        assert.equal(m.truncated, true);                              // the analysis stopped short: the number is "N+"
        assert.ok(m.affected >= 400, m.affected);
        assert.ok(m.omitted.nodes >= 350 && m.omitted.nodes <= m.affected - 50, m.omitted.nodes);
        assert.equal(m.levels.reduce((n, l) => n + l.nodes.length, 0), 50);
        const chart = toMermaid(m);
        const more = Number(/\+(\d+) more/.exec(chart)[1]);
        assert.ok(more >= m.omitted.nodes + m.overflow, `${more} ${m.overflow}`);
    } finally { r.done(); }
});

test('ripple: no bound dependents is "unknown" when the code is exported, and a spread over many files is high', async () => {
    const r = await open({ 'lib.ts': 'export function lonely() { return 1; }\n' });
    try {
        const m = rippleModel(r.intel, 'lonely', 2);
        assert.equal(m.risk, 'unknown');
        assert.match(m.riskText, /^unknown \(no bound dependents/);
        assert.match(await callTool(r.intel, 'change_impact', { symbols: ['lonely'] }), new RegExp(`risk: ${m.riskText.replace(/[()]/g, '\\$&')}`));
    } finally { r.done(); }
    const files = { 'lib.js': 'function f() { return 1; }\nmodule.exports = { f };\n' };
    for (let i = 0; i < 17; i++) files[`u${i}.js`] = `const { f } = require("./lib");\nfunction g${i}() { return f(); }\nmodule.exports = { g${i} };\n`;
    const r2 = await open(files);
    try { assert.equal(rippleModel(r2.intel, 'f', 1).risk, 'high'); } finally { r2.done(); }      // 17 files, 17 callers: "more than 15 files"
});

test('reveal: whole-word matching for names that begin or end outside [A-Za-z0-9_]', async () => {
    const r = await open({ 'a.js': 'function $fetch() { return 1; }\nfunction été() { return 2; }\nfunction _x$() { return 3; }\nmodule.exports = { $fetch, été, _x$ };\n', 'b.js': 'const { $fetch, été, _x$ } = require("./a");\n$fetch(); été(); _x$();\nconst notfetch$fetchx = 1;\n' });
    try {
        for (const name of ['$fetch', 'été', '_x$']) {
            const m = await revealModel(r.intel, name);
            assert.ok(m.grep.lines >= 3, `${name}: ${m.grep.lines}`);
            assert.ok(m.matches.some(x => x.cat === 'def'), name);
            assert.ok(m.matches.filter(x => x.path === 'b.js').length >= 2, name);
            assert.ok(!m.matches.some(x => x.text.includes('notfetch$fetchx')), name);     // still whole words only
        }
    } finally { r.done(); }
});

test('mermaid impact draws subclasses and module-level uses, and callers of an override call the override', async () => {
    const r = await open({
        'base.ts': 'export class Base { run(x: number) { return x; } }\nexport class Kid extends Base { run(x: number) { return x + 1; } }\nexport class Sub extends Base {}\n',
        'use.ts': 'import { Base, Kid } from "./base";\nexport function viaBase(b: Base) { return b.run(1); }\nexport function viaKid(k: Kid) { return k.run(2); }\nconst top = new Base();\ntop.run(3);\n',
    });
    try {
        const m = rippleModel(r.intel, 'Base.run', 3);
        assert.ok(m.inheritors.some(x => x.qname === 'Sub'), JSON.stringify(m.inheritors));
        assert.ok(m.overrides.some(x => x.qname === 'Kid.run'));
        const chart = toMermaid(m);
        assert.match(chart, /Sub/);
        assert.match(chart, /subclass/);
        const nodeId = (re) => new RegExp(`^\\s+(n\\d+)\\[?\\(?"[^\\n]*${re}`, 'm').exec(chart)?.[1];
        const kid = nodeId('Kid\\.run'), viaKid = nodeId('viaKid');
        assert.ok(kid && viaKid, chart);
        assert.match(chart, new RegExp(`${viaKid} -->(\\|"[^"]*"\\|)? ${kid}\\b`));          // not to the base
        if (m.moduleUses.length) assert.match(chart, /module level/);
    } finally { r.done(); }
});

test('mermaid reveal: two uses on one line are one node, and nothing is missing', async () => {
    const r = await open({ 'a.js': 'function f() { return 1; }\nmodule.exports = { f };\n', 'b.js': 'const { f } = require("./a");\nfunction g() { return f() + f(); }\nmodule.exports = { g };\n' });
    try {
        const m = await revealModel(r.intel, 'f');
        assert.equal(m.graph.refs, 3);                              // the import, and two uses on one line
        const chart = toMermaid(m);
        assert.ok(!/more uses/.test(chart), chart);
        assert.match(chart, /2 uses/);
    } finally { r.done(); }
});

test('reveal: a call into a library is not "a comment, a string or documentation"', async () => {
    const r = await open({ 'a.js': 'const path = require("node:path");\nclass K { join(x) { return x; } }\nfunction f() { return path.join("a", "b"); }\nmodule.exports = { K, f };\n' });
    try {
        const m = await revealModel(r.intel, 'K.join');
        const lib = m.matches.find(x => /path\.join/.test(x.text));
        assert.ok(lib, JSON.stringify(m.matches));
        assert.notEqual(lib.cat, 'text');
    } finally { r.done(); }
});

test('impact: a name nothing matches is said, in json and in mermaid, with the exit code', async () => {
    const r = await open({ 'a.js': 'function helper() { return 1; }\nmodule.exports = { helper };\n' });
    try {
        const run = (fmt) => spawnSync(process.execPath, [BIN, 'impact', '--symbols', 'helper,nope', '--format', fmt, '--repo', r.root], { encoding: 'utf8' });
        const j = run('json');
        assert.equal(j.status, 1);
        const models = JSON.parse(j.stdout);
        assert.equal(models.length, 2);
        assert.deepEqual(models[1].notFound, ['nope']);
        assert.match(j.stderr, /nope/);
        assert.match(run('mermaid').stdout, /nope/);
        const t = spawnSync(process.execPath, [BIN, 'impact', '--symbols', 'helper,nope', '--repo', r.root], { encoding: 'utf8' });
        assert.match(t.stdout, /"nope" \(not found\)/);
        // several symbols in one model keep the name that matched nothing
        assert.deepEqual(rippleModel(r.intel, null, 2, { symbols: ['helper', 'nope'] }).notFound, ['nope']);
    } finally { r.done(); }
});

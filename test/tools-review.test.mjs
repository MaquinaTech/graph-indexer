/**
 * Review findings on the tool answers (round 3.3): each test failed before its fix.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool, normalizeArgs } from '../src/mcp/tools.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

async function withRepo(files, fn) {
    const root = makeRepo(files);
    const intel = new CodeIntel({ root });
    await intel.open();
    try { return await fn(intel, root); } finally { intel.close(); rmrf(root); }
}

test('check_changes: a method that is its class\'s only member is still checked (Python, Ruby)', async () => {
    await withRepo({
        's.py': 'class Svc:\n    def __init__(self, a):\n        self.a = a\n',
        'u.py': 'from s import Svc\n\n\ndef go1():\n    return Svc(1)\n',
    }, async (intel, root) => {
        writeFile(root, 's.py', 'class Svc:\n    def __init__(self, a, b):\n        self.a = a\n');
        const text = await callTool(intel, 'check_changes', {});
        assert.doesNotMatch(text, /No problems found/, text);
        assert.match(text, /u\.py:5/, text);
    });
    await withRepo({
        'k.rb': 'class K\n  def self.mk(a)\n    a\n  end\nend\n',
    }, async (intel, root) => {
        // a Ruby call is bound only as "likely": the call written next to the change is the one checked
        writeFile(root, 'k.rb', 'class K\n  def self.mk(a, b)\n    a\n  end\nend\n\nK.mk(1)\n');
        const text = await callTool(intel, 'check_changes', {});
        assert.doesNotMatch(text, /No problems found/, text);
        assert.match(text, /k\.rb:7/, text);
    });
});

test('a list argument given as one string is read as a list, not one character at a time', () => {
    const one = normalizeArgs('change_impact', { symbols: 'wrap' });
    assert.deepEqual(one.args.symbols, ['wrap']);
    assert.match(one.notes.join('\n'), /"symbols" is a list/);
    assert.deepEqual(normalizeArgs('change_impact', { symbols: 'wrap, Svc.go  a/b.ts:run' }).args.symbols, ['wrap', 'Svc.go', 'a/b.ts:run']);
    assert.deepEqual(normalizeArgs('change_impact', { symbols: 'wrap Svc.go' }).args.symbols, ['wrap', 'Svc.go']);
    assert.deepEqual(normalizeArgs('read_code', { targets: 'Map<string, number>' }).args.targets, ['Map<string, number>']);
    assert.deepEqual(normalizeArgs('read_code', { targets: 'src/my app/a.ts' }).args.targets, ['src/my app/a.ts']);
    assert.deepEqual(normalizeArgs('search_code', { query: 'x', queries: 'two words' }).args.queries, 'two words');
});

test('rename_symbol: a use on a line that also holds a known reference is not dropped in silence', async () => {
    await withRepo({
        'so.ts': 'export function solo(a: number): number { return a; }\n',
        'w1.ts': 'import { solo } from "./so";\n\nexport const r = [solo(1)].map((globalThis as any).solo);\n',
    }, async (intel) => {
        const text = await callTool(intel, 'rename_symbol', { symbol: 'solo', new_name: 'only' });
        assert.match(text, /not edited/, text);
        assert.match(text, /w1\.ts:3\b/, text);
    });
    await withRepo({
        'so.py': 'def solo(a):\n    return a\n',
        'w.py': 'from so import solo\n\n\ndef go(m, x):\n    return solo(1) + m.__dict__["solo"](2) if x else solo\n',
    }, async (intel) => {
        const text = await callTool(intel, 'rename_symbol', { symbol: 'solo', new_name: 'only' });
        assert.match(text, /w\.py:5\b/, text);
    });
});

test('find_references: uses bound to the declaration or definition twin are not said to be left out', async () => {
    await withRepo({
        'cpp/w.hpp': 'int free_fn(int a);\n',
        'cpp/w.cpp': '#include "w.hpp"\n\nint free_fn(int a) { return a + 1; }\n',
        'cpp/m.cpp': '#include "w.hpp"\n\nint main() { return free_fn(3); }\n',
    }, async (intel) => {
        const text = await callTool(intel, 'find_references', { symbol: 'cpp/w.cpp:free_fn' });
        assert.doesNotMatch(text, /leave them out/, text);
        assert.match(text, /Possibly the same definition[^\n]*\n[^\n]*m\.cpp:3/, text);
    });
    // in a language where each file has its own, two functions of one name are two definitions
    await withRepo({
        'a/m.py': 'def load():\n    return 1\n',
        'a/u.py': 'from a.m import load\n\n\ndef g():\n    return load()\n',
        'b/n.py': 'def load():\n    return 2\n',
        'b/v.py': 'from b.n import load\n\n\ndef h():\n    return load()\n',
    }, async (intel) => {
        const text = await callTool(intel, 'find_references', { symbol: 'a/m.py:load' });
        assert.doesNotMatch(text, /Possibly the same definition/, text);
        assert.match(text, /leave them out:\n[^\n]*b\/v\.py:5/, text);
    });
});

test('find_references: "no call is on the type itself" is said of what was looked at', async () => {
    await withRepo({
        'shape.ts': 'export interface Shape { area(r: number): number }\nexport class Circle implements Shape { area(r: number): number { return r * r; } }\n',
        'use.ts': 'import { Shape } from "./shape";\nexport function total(s: Shape) { return s.area(1); }\n',
        'a.test.ts': 'import { Circle } from "./shape";\nexport function t() { return new Circle().area(4); }\n',
    }, async (intel) => {
        const without = await callTool(intel, 'find_references', { symbol: 'Circle.area', include_tests: false });
        assert.doesNotMatch(without, /No call is on a value typed/, without);
        assert.match(without, /No call outside tests is on a value typed Circle itself/, without);
        const withTests = await callTool(intel, 'find_references', { symbol: 'Circle.area' });
        assert.match(withTests, /1 call is on a Circle itself\./, withTests);
    });
});

test('call_graph, change_impact and explore list every module-level site of a file', async () => {
    await withRepo({
        'mod.ts': 'export function warm(n: number) { return n; }\n',
        'use.ts': 'import { warm } from "./mod";\nwarm(1);\nwarm(2);\nexport function two() { return warm(3); }\nwarm(4);\n',
    }, async (intel) => {
        const g = await callTool(intel, 'call_graph', { symbol: 'warm', direction: 'callers' });
        assert.match(g, /module level of use\.ts:2, :3, :5/, g);
        const i = await callTool(intel, 'change_impact', { symbols: ['warm'] });
        assert.match(i, /use\.ts:2, :3, :5\s+\(module level\)/, i);
        const e = await callTool(intel, 'explore', { symbols: ['warm'] });
        assert.match(e, /module level use\.ts:2, :3, :5/, e);
    });
});

test('call_graph: the count says how many callers are shown, and the callee list how many it leaves out', async () => {
    const callers = Array.from({ length: 12 }, (_, i) => `export function c${i}() { return target(); }\n`).join('');
    const callees = Array.from({ length: 12 }, (_, i) => `function d${i}() { return ${i}; }\n`).join('');
    await withRepo({
        't.ts': `export function target() { return 1; }\n${callees}export function many() { return [${Array.from({ length: 12 }, (_, i) => `d${i}()`).join(', ')}]; }\n`,
        'c.ts': `import { target } from "./t";\n${callers}`,
    }, async (intel) => {
        const g = await callTool(intel, 'call_graph', { symbol: 'target', direction: 'callers', limit: 5 });
        assert.match(g, /callers \(5 shown of 12 distinct/, g);
        const m = await callTool(intel, 'call_graph', { symbol: 'many', direction: 'callees', limit: 5 });
        assert.match(m, /at least 7 more callees not shown/, m);
    });
});

test('outline: the map says it holds every indexed file, and how many code files were not indexed for size', async () => {
    await withRepo({
        'a.py': 'def a():\n    return 1\n',
        'big.py': `X = "${'x'.repeat(1_600_000)}"\n`,
    }, async (intel) => {
        const text = await callTool(intel, 'outline', {});
        assert.match(text, /every indexed file that holds code/, text);
        assert.match(text, /1 code file too large or too minified to index is left out/, text);
    });
});

test('find_references: the directory groups of a long list narrow when one is passed as path', async () => {
    const files = { 'lib/core.ts': 'export function hot() { return 1; }\n' };
    for (let i = 0; i < 600; i++) files[`packages/app${i % 3}/src/mod${i % 7}/sub${i}/use${i}.ts`] = `import { hot } from "../../../../../lib/core";\nexport const v${i} = hot();\n`;
    await withRepo(files, async (intel) => {
        const first = await callTool(intel, 'find_references', { symbol: 'hot', limit: 5 });
        const dirs = [...first.matchAll(/^ {2}(\S+\/)  ×/gm)].map(m => m[1]);
        assert.ok(dirs.length, first);
        assert.ok(dirs.every(d => d.split('/').length === 4), dirs.join(' '));
        const second = await callTool(intel, 'find_references', { symbol: 'hot', limit: 5, path: dirs[0] });
        const deeper = [...second.matchAll(/^ {2}(\S+\/)  ×/gm)].map(m => m[1]);
        assert.ok(deeper.every(d => d.startsWith(dirs[0]) && d !== dirs[0]) || !deeper.length, `${dirs[0]} -> ${deeper.join(' ')}\n${second.slice(0, 600)}`);
    });
});

test('notes say what they count: "at least" for a capped list, and import lines among the unreferenced text', async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `const s${i} = "tick(${i}) is text";\n`).join('');
    await withRepo({
        'a.ts': 'export function tick(n: number) { return n; }\n',
        ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}.ts`, `export function f${i}() { return "tick(${i})"; }\n`])),
        'lit.ts': lines,
    }, async (intel) => {
        const text = await callTool(intel, 'find_references', { symbol: 'tick' });
        assert.match(text, /Not calls: "tick\(" is also written inside strings or comments at .*, … at least \d+ more/, text);
        const grep = await callTool(intel, 'search_text', { pattern: 'tick', literal: true });
        assert.match(grep, /import lines/, grep);
    });
});

test('find_references: right after an edit, the line numbers are those of the edited file', async () => {
    await withRepo({
        'a.py': 'def go():\n    return 1\n',
        'b.py': 'from a import go\n\n\ndef run():\n    return go()\n',
    }, async (intel, root) => {
        writeFile(root, 'b.py', 'from a import go\n\n# one\n# two\n# three\n\ndef run():\n    return go()\n');
        const text = await callTool(intel, 'find_references', { symbol: 'go' });
        assert.match(text, /\n\s+8\s+call\s+in run:7\s+│ return go\(\)/, text);
    });
});

test('search_text summarises a name with non-ASCII letters, and find_references names no definition that is not printed', async () => {
    await withRepo({
        'a.py': 'def niño():\n    return 1\n\n\ndef go():\n    return niño()\n',
        'b/x.py': 'def go2():\n    return 2\n',
    }, async (intel) => {
        const t = await callTool(intel, 'search_text', { pattern: 'niño', literal: true });
        assert.match(t, /"niño" across/, t);
    });
    await withRepo({
        'a/m.py': 'def f():\n    return 1\n',
        'a/u.py': 'from a.m import f\n\n\ndef g():\n    return f()\n',
        'b/n.py': 'def f():\n    return 2\n',
        'b/v.py': 'from b.n import f\n\n\ndef h():\n    return f()\n',
    }, async (intel) => {
        const t = await callTool(intel, 'find_references', { symbol: 'a/m.py:f', path: 'a/m.py' });
        assert.doesNotMatch(t, /definitions named above/, t);
    });
});

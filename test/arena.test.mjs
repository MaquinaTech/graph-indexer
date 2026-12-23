/** How the arena reads what a tool answers, and what its Java judge says of the methods of a library. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { onlyInComment, readAnswer } from '../bench/arena/mcp-system.mjs';
import { wordOf } from '../bench/judges/common.mjs';

const FILES = {
    'a.ts': ['import { load } from "./b";', 'const first = load();', 'function run() {', '    load();', '    // load again', '    return load();', '}', 'export const last = load;'],
    'b.ts': ['export function load() {}'],
};
const where = {
    root: '/r', files: new Set(Object.keys(FILES)), linesOf: (f) => FILES[f] ?? [],
    aroundOf: (f, l) => f === 'a.ts' && l >= 3 && l <= 7 ? [3, 7] : null,
};
const read = (refs, text) => { const { at, spans } = readAnswer(refs, text, { name: 'load', path: 'b.ts', line: 1 }, where); return { at: [...at].sort(), spans: spans.map(s => [...s].sort()) }; };

test('a line that names the symbol only in a comment is told apart', () => {
    const word = wordOf('load');
    assert.equal(onlyInComment('  // load it', word, 'go'), true);
    assert.equal(onlyInComment(' * @see load', word, 'java'), true);
    assert.equal(onlyInComment('load(); // load it', word, 'go'), false);
    assert.equal(onlyInComment('open("http://x/load")', word, 'go'), false);
    assert.equal(onlyInComment('x = 1  # load', word, 'python'), true);
    assert.equal(onlyInComment('x = load // 2', word, 'python'), false);
});

test('an answer that names lines is read line by line', () => {
    assert.deepEqual(read({}, 'a.ts:2 and /r/a.ts:4; c.ts:9').at, ['a.ts:2', 'a.ts:4']);
});

test('a row that names a function stands for the uses inside it', () => {
    const refs = { rows: '^(?<file>[^|]+)\\|(?<start>\\d+)\\|(?<end>\\d+)$' };
    assert.deepEqual(read(refs, 'a.ts|3|7').spans, [['a.ts:4', 'a.ts:6']]);
    assert.deepEqual(read(refs, 'a.ts|0|0').spans, [['a.ts:1', 'a.ts:2', 'a.ts:8']], 'a file with no lines: what is outside its functions');
    assert.deepEqual(read({ ...refs, zeroBased: true }, 'a.ts|2|6').spans, [['a.ts:4', 'a.ts:6']]);
});

test('a use written inside a string is one of them: a template or an f-string holds code', () => {
    const lines = { 'a.ts': ['function run() {', '    return `n: ${load()}`;', '    // load again', '}'] };
    const { spans } = readAnswer({ rows: '^(?<file>[^|]+)\\|(?<start>\\d+)\\|(?<end>\\d+)$' }, 'a.ts|1|4', { name: 'load', path: 'b.ts', line: 1 }, { ...where, linesOf: (f) => lines[f] ?? [] });
    assert.deepEqual(spans.map(s => [...s]), [['a.ts:2']]);
});

test('where one row stands for all the uses of a function, so does one outside every function', () => {
    const refs = { around: true, rows: '^(?<file>[^:]+):(?<line>\\d+)$' };
    assert.deepEqual(read(refs, 'a.ts:4'), { at: [], spans: [['a.ts:4', 'a.ts:6']] });
    assert.deepEqual(read(refs, 'a.ts:2'), { at: [], spans: [['a.ts:1', 'a.ts:2', 'a.ts:8']] });
});

test('the Java judge sets apart the calls that may reach a method through the base type of a library', { skip: process.platform !== 'darwin' || spawnSync('javac', ['-version']).status !== 0 }, async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gi-arena-')));
    try {
        fs.mkdirSync(path.join(dir, 'src/main/java/p'), { recursive: true });
        const file = 'src/main/java/p/Job.java';
        fs.writeFileSync(path.join(dir, file), ['package p;', 'public class Job implements Runnable {', '    public void run() {}', '    static void own(Job j) { j.run(); }', '    static void any(Runnable r) { r.run(); }', '}', ''].join('\n'));
        spawnSync('git', ['init', '-q'], { cwd: dir }); spawnSync('git', ['add', '-A'], { cwd: dir });
        const judge = await (await import('../bench/judges/java.mjs')).openJudge(dir, {});
        const run = (await judge.declared()).find(d => d.name === 'run');
        const [a] = await judge.answers([run]);
        judge.close();
        assert.deepEqual([...a.uses], [`${file}:4`]);
        assert.deepEqual([...a.aside], [`${file}:5`]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

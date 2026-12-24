/**
 * Files that are large in one way only: thousands of statements in a block, of arguments in a call,
 * of strings in a list. What is read off each must not walk all the others again: each of these took
 * from 9 to 28 seconds when it did, and takes well under one now (the bound leaves room for a busy
 * machine).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

const N = 6000, rows = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
const CASES = {
    'rust: thousands of lets in a function': { 'src/lib.rs': `pub fn g(x: u32) {}\npub fn f(x: u32) {\n${rows(N, i => `    let a${i} = x;`)}\n}\n` },
    'rust: thousands of calls in a function': { 'src/lib.rs': `pub fn g(x: u32) {}\npub fn f(x: u32) {\n${rows(N, () => '    g(x);')}\n}\n` },
    'typescript: thousands of object literals handed to a call': { 'src/a.ts': `export interface O { size: number }\nexport function f(...xs: O[]) {}\nf(\n${rows(8000, i => `  { size: ${i} },`)}\n);\n` },
    'typescript: thousands of strings that look like the start of a doc comment': { 'src/a.ts': `export const globs = [\n${rows(100000, () => '  "src/**",')}\n];\n` },
};

for (const [name, files] of Object.entries(CASES)) test(name, async () => {
    const root = makeRepo(files);
    const intel = new CodeIntel({ root });
    try {
        const start = performance.now();
        await intel.open();
        const took = performance.now() - start;
        assert.ok(intel.store.get('SELECT count(*) n FROM symbols').n >= 1, 'the file was read');
        assert.ok(took < 6000, `${Math.round(took)} ms`);
    } finally { intel.close(); rmrf(root); }
});

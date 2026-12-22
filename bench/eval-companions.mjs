#!/usr/bin/env node
/**
 * What a change leaves out, on the history of real repositories (src/query/companions.mjs, src/query/documents.mjs).
 *
 *   node bench/eval-companions.mjs REPO… [--n 40] [--last 500] [--seed 7] [--verbose]
 *
 * For each of `--n` past commits that change code, drawn among the last `--last`, the repository is put as an agent that does the
 * code and forgets the rest would leave it: the commit's code and tests on its parent, none of its documents and
 * data files, and only the history before it. What the hook would name is compared with the documents and data files
 * the commit did change. The commit's message stands for the agent's closing summary.
 *
 *   named      commits in which something is named, and in which something right is
 *   precision  of the files named, the share the commit changed
 *   recall     of the files the commit changed, the share named
 *   complete   the same commits whole: how often something is named although nothing was left out
 *   tests      the same code without its tests: in how many the hook says that such changes come with them, and in how many of
 *              those the commit did
 *
 * Reads only; works in a temporary clone that shares the repository's objects.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { recentChanges, usualCompanions, testsUsual, kindOfFile } from '../src/query/companions.mjs';
import { documentsOf, describes } from '../src/query/documents.mjs';

const argv = process.argv.slice(2);
const opt = (name, d) => { const i = argv.indexOf(name); return i < 0 ? d : argv.splice(i, 2)[1]; };
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 && !!argv.splice(i, 1); };
const N = Number(opt('--n', 40)), LAST = Number(opt('--last', 500)), verbose = flag('--verbose');
let seed = Number(opt('--seed', 7));
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
if (!argv.length) { console.error('usage: eval-companions.mjs REPO… [--n 40] [--last 500] [--seed 7] [--verbose]'); process.exit(2); }

const WRITTEN_BY_HAND = ['doc', 'data'];
const all = { commits: 0, withAny: 0, named: 0, helped: 0, files: 0, right: 0, truth: 0, whole: 0, wholeNamed: 0, tested: 0, asked: 0, askedRight: 0 };
const pct = (a, b) => (b ? `${(100 * a / b).toFixed(0)}%` : '–');
const line = (t) => `code commits ${t.commits}, ${t.withAny} with documents or data · named in ${t.named}, right in ${t.helped} (${pct(t.helped, t.withAny)} of the ones with any) · precision ${pct(t.right, t.files)} recall ${pct(t.right, t.truth)} · complete commits spoken to ${t.wholeNamed} of ${t.whole} · tests asked for in ${t.asked}, right in ${pct(t.askedRight, t.asked)}, of the ${t.tested} with tests ${pct(t.askedRight, t.tested)}`;

for (const repo of argv) {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-companions-'));
    const git = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }); return r.status === 0 ? r.stdout : null; };
    const t = Object.fromEntries(Object.keys(all).map(k => [k, 0]));
    try {
        spawnSync('git', ['clone', '-q', '--shared', '--no-checkout', path.resolve(repo), wt]);
        const history = recentChanges(path.resolve(repo));
        const drawn = history.map((c, i) => ({ ...c, i })).slice(0, LAST).filter(c => c.files.some(f => kindOfFile(f.path) === 'code' && f.status !== 'D'))
            .map(c => [random(), c]).sort((a, b) => a[0] - b[0]).slice(0, N).map(x => x[1]);
        for (const { sha, files, i } of drawn) {
            const before = history.slice(i + 1);
            const put = (some) => {
                git('checkout', '-q', '-f', '--detach', `${sha}^`); git('clean', '-fdq');
                for (const f of some) if (f.status === 'D') fs.rmSync(path.join(wt, f.path), { force: true }); else git('checkout', sha, '--', f.path);
                git('reset', '-q');
            };
            const name = (some) => {
                const changed = some.map(f => ({ ...f, untracked: f.status === 'A' })), exists = (p) => fs.existsSync(path.join(wt, p));
                const docs = documentsOf(wt, changed, { history: before, documents: (git('ls-files', '-z') ?? '').split('\0').filter(Boolean), message: git('log', '-1', '--format=%s%n%b', sha) ?? '' });
                return new Set([...docs.map(d => d.path), ...usualCompanions(changed, before, exists).map(c => c.path).filter(p => !describes(p))].filter(p => WRITTEN_BY_HAND.includes(kindOfFile(p))));
            };
            const truth = new Set(files.filter(f => f.status !== 'A' && f.status !== 'D' && WRITTEN_BY_HAND.includes(kindOfFile(f.path))).map(f => f.path));
            const left = files.filter(f => !WRITTEN_BY_HAND.includes(kindOfFile(f.path)));
            put(left);
            const named = name(left), right = [...named].filter(p => truth.has(p));
            t.commits++; t.withAny += truth.size > 0; t.named += named.size > 0; t.helped += right.length > 0; t.files += named.size; t.right += right.length; t.truth += truth.size;
            const hasTests = files.some(f => f.status !== 'D' && kindOfFile(f.path) === 'test'), asked = !!testsUsual(files.filter(f => kindOfFile(f.path) !== 'test'), before, () => true);
            t.tested += hasTests; t.asked += asked; t.askedRight += asked && hasTests;
            if (truth.size) { put(files); t.whole++; t.wholeNamed += name(files).size > 0; }
            if (verbose) console.log(`  ${sha.slice(0, 9)} changed ${[...truth].slice(0, 4).join(' ') || '–'} · named ${[...named].join(' ') || '–'}`);
        }
    } finally { fs.rmSync(wt, { recursive: true, force: true }); }
    for (const k in all) all[k] += t[k];
    console.log(`${path.basename(path.resolve(repo)).padEnd(18)} ${line(t)}`);
}
console.log(`${'all'.padEnd(18)} ${line(all)}`);

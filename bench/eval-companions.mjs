#!/usr/bin/env node
/**
 * What a change leaves out, on the history of real repositories (src/query/companions.mjs, src/query/documents.mjs).
 *
 *   node bench/eval-companions.mjs REPO… [--n 40] [--last 500] [--seed 7] [--rules DIR] [--verbose]
 *
 * For each of `--n` past commits that change code, drawn among the last `--last`, the repository is put as an agent that does the
 * code and forgets the rest would leave it: the commit's code and tests on its parent, none of its documents and
 * data files, and only the history before it. What the hook would name is compared with the documents and data files
 * the commit did change. The commit's message stands for the agent's closing summary. Four or more languages of one text
 * (`i18n/*.json`) count as one file. `--rules` takes the rules of another build, on the same commits.
 *
 *   named      commits in which something is named, and in which something right is
 *   precision  of the files named, the share the commit changed
 *   recall     of the files the commit changed, the share named
 *   complete   the same commits whole: how often something is named although nothing was left out
 *   tests      the same code without its tests: in how many the hook says that such changes come with them, and in how many of
 *              those the commit did
 *   languages  the commits that changed four or more languages of a text, whole but for all of those languages except one: in how
 *              many the others are named, and what share of them
 *
 * Reads only; works in a temporary clone that shares the repository's objects.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { recentChanges, kindOfFile, byText } from '../src/query/companions.mjs';
import { describes } from '../src/query/documents.mjs';

const argv = process.argv.slice(2);
const opt = (name, d) => { const i = argv.indexOf(name); return i < 0 ? d : argv.splice(i, 2)[1]; };
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 && !!argv.splice(i, 1); };
const N = Number(opt('--n', 40)), LAST = Number(opt('--last', 500)), verbose = flag('--verbose');
const RULES = path.resolve(opt('--rules', path.join(import.meta.dirname, '..')), 'src/query');
let seed = Number(opt('--seed', 7));
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
if (!argv.length) { console.error('usage: eval-companions.mjs REPO… [--n 40] [--last 500] [--seed 7] [--rules DIR] [--verbose]'); process.exit(2); }
const { recentChanges: pastChanges, usualCompanions, testsUsual } = await import(pathToFileURL(path.join(RULES, 'companions.mjs')));
const { documentsOf } = await import(pathToFileURL(path.join(RULES, 'documents.mjs')));

const WRITTEN_BY_HAND = ['doc', 'data'];
const all = { commits: 0, withAny: 0, named: 0, helped: 0, files: 0, right: 0, truth: 0, found: 0, whole: 0, wholeNamed: 0, tested: 0, asked: 0, askedRight: 0, texts: 0, textsNamed: 0, languages: 0 };
/** Files as places to change: the languages of one text, where there are several, are one. */
const SEVERAL = 4;
const places = (paths) => [...byText([...paths]).values()].flatMap(some => (some.length < SEVERAL ? some.map(p => [p]) : [some]));
const among = (paths, set) => places(paths).filter(some => some.some(p => set.has(p))).length;
const pct = (a, b) => (b ? `${(100 * a / b).toFixed(0)}%` : '–');
const line = (t) => `code commits ${t.commits}, ${t.withAny} with documents or data · named in ${t.named}, right in ${t.helped} (${pct(t.helped, t.withAny)} of the ones with any) · precision ${pct(t.right, t.files)} recall ${pct(t.found, t.truth)} · complete commits spoken to ${t.wholeNamed} of ${t.whole} · tests asked for in ${t.asked}, right in ${pct(t.askedRight, t.asked)}, of the ${t.tested} with tests ${pct(t.askedRight, t.tested)}${t.texts ? ` · one language changed of several: the others named in ${t.textsNamed} of ${t.texts}, ${pct(t.languages, t.texts)} of them` : ''}`;

for (const repo of argv) {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-companions-'));
    const git = (...a) => { const r = spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }); return r.status === 0 ? r.stdout : null; };
    const t = Object.fromEntries(Object.keys(all).map(k => [k, 0]));
    try {
        spawnSync('git', ['clone', '-q', '--shared', '--no-checkout', path.resolve(repo), wt]);
        const history = recentChanges(path.resolve(repo)), past = pastChanges(path.resolve(repo)), order = new Map(history.map((c, i) => [c.sha, i]));
        const drawn = history.map((c, i) => ({ ...c, i })).slice(0, LAST).filter(c => c.files.some(f => kindOfFile(f.path) === 'code' && f.status !== 'D'))
            .map(c => [random(), c]).sort((a, b) => a[0] - b[0]).slice(0, N).map(x => x[1]);
        for (const { sha, files, i } of drawn) {
            const before = past.filter(c => order.get(c.sha) > i);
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
            const named = name(left), right = among(named, truth);
            t.commits++; t.withAny += truth.size > 0; t.named += named.size > 0; t.helped += right > 0; t.files += places(named).length; t.right += right; t.truth += places(truth).length; t.found += among(truth, named);
            const hasTests = files.some(f => f.status !== 'D' && kindOfFile(f.path) === 'test'), asked = !!testsUsual(files.filter(f => kindOfFile(f.path) !== 'test'), before, () => true);
            t.tested += hasTests; t.asked += asked; t.askedRight += asked && hasTests;
            if (truth.size) { put(files); t.whole++; t.wholeNamed += name(files).size > 0; }
            const text = [...byText(files.filter(f => f.status === 'M').map(f => f.path)).values()].find(some => some.length >= SEVERAL);
            if (text) {
                const kept = text.find(p => /(^|[/_.-])en([/_.-]|$)/.test(p)) ?? text[0], some = files.filter(f => f.path === kept || !text.includes(f.path));
                put(some);
                const others = name(some), found = text.filter(p => others.has(p)).length;
                t.texts++; t.textsNamed += found > 0; t.languages += found / (text.length - 1);
            }
            if (verbose) console.log(`  ${sha.slice(0, 9)} changed ${[...truth].slice(0, 4).join(' ') || '–'} · named ${[...named].join(' ') || '–'}`);
        }
    } finally { fs.rmSync(wt, { recursive: true, force: true }); }
    for (const k in all) all[k] += t[k];
    console.log(`${path.basename(path.resolve(repo)).padEnd(18)} ${line(t)}`);
}
console.log(`${'all'.padEnd(18)} ${line(all)}`);

/**
 * The history layer: which commits wrote the lines of each function, and what search makes of what they said.
 */
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { SearchEngine } from '../src/search/search.mjs';
import { walkHistory, describeCommit, syncHistory } from '../src/index/history.mjs';
import { diffPath } from '../src/util/git.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

// What these tests compare with is git's own answer: neither it nor what is tested may depend on the configuration of
// whoever runs them (a blame.ignoreRevsFile, hooks, signing). What a repository's own configuration does is tested below
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const git = (root, ...a) => {
    const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout;
};
const write = (root, rel, content) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), content); };
const commit = (root, msg, files = {}) => { for (const [rel, c] of Object.entries(files)) write(root, rel, c); git(root, 'add', '-A'); git(root, 'commit', '-qm', msg); return git(root, 'rev-parse', 'HEAD').trim(); };
const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

/** What `git blame --first-parent` says wrote each line of a file. */
function blame(root, file) {
    const out = [];
    for (const l of git(root, 'blame', '--first-parent', '--root', '-l', '-s', 'HEAD', '--', file).split('\n')) {
        const m = /^([0-9a-f]{40}) +(?:\S+ +)?(\d+)\)/.exec(l);
        if (m) out[Number(m[2])] = m[1];
    }
    return out;
}
/** The newest commit the walk says wrote each line as it stands. */
function standing(W, file) {
    const out = [];
    for (const [ci, a, b, same] of W.touches.get(file) ?? []) if (same) for (let l = a; l <= b; l++) out[l] ??= W.commits[ci].sha;
    return out;
}

// Two versions of a file that git's ways of comparing pair differently (the example its documentation of `patience` is
// known by), and two that its two ways of placing an added block place differently (from its own tests)
const FROB = '// Frobs foo heartily\nint frobnitz(int foo)\n{\n    int i;\n    for(i = 0; i < 10; i++)\n    {\n';
const PAIRED = [`#include <stdio.h>\n\n${FROB}        printf("Your answer is: ");\n        printf("%d\\n", foo);\n    }\n}\n\nint fact(int n)\n{\n    if(n > 1)\n    {\n        return fact(n-1) * n;\n    }\n    return 1;\n}\n\nint main(int argc, char **argv)\n{\n    frobnitz(fact(10));\n}\n`,
    `#include <stdio.h>\n\nint fib(int n)\n{\n    if(n > 2)\n    {\n        return fib(n-1) + fib(n-2);\n    }\n    return 1;\n}\n\n${FROB}        printf("%d\\n", foo);\n    }\n}\n\nint main(int argc, char **argv)\n{\n    frobnitz(fib(10));\n}\n`];
const PLACED = ['1\n2\n/* function */\nfoo() {\n    foo\n}\n\n3\n4\n', '1\n2\n/* function */\nbar() {\n    foo\n}\n\n/* function */\nfoo() {\n    foo\n}\n\n3\n4\n'];

test('every line belongs to the commit that last wrote it, as git blame --first-parent has it', async () => {
    const root = makeRepo({ 'a.js': lines(30, i => `const v${i} = ${i};`), 'paired.c': PAIRED[0], 'placed.c': PLACED[0] });
    try {
        commit(root, 'a function in, a function out, and a block before its like', { 'paired.c': PAIRED[1], 'placed.c': PLACED[1] });
        commit(root, 'insert in the middle', { 'a.js': lines(30, i => `const v${i} = ${i};`).replace('const v10 = 10;\n', 'const v10 = 10;\nconst extra1 = 1;\nconst extra2 = 2;\n') });
        const two = fs.readFileSync(path.join(root, 'a.js'), 'utf8');
        commit(root, 'rewrite two lines, drop three', { 'a.js': two.replace('const v20 = 20;\nconst v21 = 21;\n', 'const v20 = 200;\nconst v21 = 210;\n').replace('const v3 = 3;\nconst v4 = 4;\nconst v5 = 5;\n', '') });
        const three = fs.readFileSync(path.join(root, 'a.js'), 'utf8');
        commit(root, 'a line that looks like a header', { 'a.js': three.replace('const v25 = 25;\n', '-- a/b.js\n++ b/b.js\nconst v25 = 250;\n') });
        const four = fs.readFileSync(path.join(root, 'a.js'), 'utf8');
        commit(root, 'take the look-alikes out again, add at both ends', { 'a.js': 'const first = 0;\n' + four.replace('-- a/b.js\n++ b/b.js\n', '') + 'const last = 99;\n' });
        git(root, 'mv', 'a.js', 'moved.js');
        commit(root, 'rename and edit', { 'moved.js': fs.readFileSync(path.join(root, 'moved.js'), 'utf8').replace('const v15 = 15;', 'const v15 = 150;') });
        // two edits a line apart: one hunk each, with the line between them left to whoever wrote it
        commit(root, 'two edits a line apart', { 'moved.js': fs.readFileSync(path.join(root, 'moved.js'), 'utf8').replace('const v12 = 12;', 'const v12 = 120;').replace('const v14 = 14;', 'const v14 = 140;') });
        // a branch merged with a commit of its own: its lines are the merge's on the first-parent line
        const main = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
        git(root, 'checkout', '-qb', 'side');
        commit(root, 'on the side', { 'moved.js': fs.readFileSync(path.join(root, 'moved.js'), 'utf8').replace('const v28 = 28;', 'const v28 = 280;\nconst side = 1;') });
        git(root, 'checkout', '-q', main);
        commit(root, 'meanwhile', { 'moved.js': fs.readFileSync(path.join(root, 'moved.js'), 'utf8').replace('const v8 = 8;', 'const v8 = 80;') });
        git(root, 'merge', '-q', '--no-ff', '-m', 'Merge branch side', 'side');
        // a symbolic link replaced by a file: git prints the path twice, deleted and then created
        let linked = false;
        try { fs.symlinkSync('moved.js', path.join(root, 'was-link.js')); linked = true; } catch { /* a platform without them */ }
        if (linked) {
            commit(root, 'a link');
            fs.rmSync(path.join(root, 'was-link.js'));
            commit(root, 'a file where the link was', { 'was-link.js': lines(8, i => `const w${i} = ${i};`) });
            commit(root, 'and an edit of it', { 'was-link.js': lines(8, i => `const w${i} = ${i === 5 ? 50 : i};`) });
        }
        const all = new Set(['moved.js', 'was-link.js', 'paired.c', 'placed.c']);
        // what git says before the repository is given a configuration of its own
        const said = Object.fromEntries([...all].filter(f => linked || f !== 'was-link.js').map(f => [f, blame(root, f)]));
        const same = async (why) => {
            const W = await walkHistory(root, all);
            for (const [f, want] of Object.entries(said)) {
                const got = standing(W, f);
                const n = fs.readFileSync(path.join(root, f), 'utf8').split('\n').length - 1;
                assert.ok(n > (f === 'moved.js' ? 30 : 7));
                for (let l = 1; l <= n; l++) assert.equal(got[l], want[l], `${f} line ${l} ${why}`);
            }
        };
        await same('');
        const kept = async () => { const n = []; for (let b = 400; b <= 4000; b += 150) n.push((await walkHistory(root, all, { maxBytes: b })).commits.length); return n; };
        const keptBefore = await kept();
        // a walk that stops at a bound knows less, and nothing it says is wrong
        for (const bound of [{ maxRanges: 12 }, { maxSteps: 20 }, { maxBytes: 1500 }]) {
            const part = await walkHistory(root, all, bound);
            const whole = await walkHistory(root, all);
            assert.equal(part.stopped, true, JSON.stringify(bound));
            assert.ok(part.commits.length > 0 && part.commits.length < whole.commits.length, `${JSON.stringify(bound)}: ${part.commits.length} of ${whole.commits.length}`);
            assert.deepEqual(part.commits.map(c => c.sha), whole.commits.slice(0, part.commits.length).map(c => c.sha));
            const want = said['moved.js'], got = standing(part, 'moved.js');
            got.forEach((sha, l) => assert.equal(sha, want[l], `line ${l} of a walk stopped at ${JSON.stringify(bound)}`));
        }
        // no more is read than the bound says, however it arrives: from a git that writes its whole log in one piece,
        // the walk keeps the commits it keeps from one that writes it commit by commit
        if (process.platform !== 'win32') {
            const byCommit = await walkHistory(root, all, { maxBytes: 1500 });
            const atOnce = await withGit('case " $* " in *" -p "*) "$REAL" "$@" > "$0.out"; cat "$0.out"; exit 0;; esac', () => walkHistory(root, all, { maxBytes: 1500 }));
            assert.deepEqual(atOnce.commits.map(c => c.sha), byCommit.commits.map(c => c.sha));
        }
        // a configuration that changes what `git log -p` prints must change neither what is read nor where a bound falls
        for (const [k, v] of [['diff.interHunkContext', '3'], ['diff.srcPrefix', 'x/'], ['diff.dstPrefix', 'y/'], ['log.diffMerges', 'combined'], ['diff.renames', 'copies'],
            ['i18n.logOutputEncoding', 'UTF-16'], ['log.showRoot', 'false'], ['diff.submodule', 'diff'], ['core.bigFileThreshold', '100'],
            ['diff.algorithm', 'patience'], ['diff.indentHeuristic', 'false'], ['core.abbrev', '40']]) git(root, 'config', k, v);
        assert.notDeepEqual(blame(root, 'paired.c'), said['paired.c'], 'with this configuration git itself pairs the lines otherwise');
        await same('(with a configuration of its own)');
        assert.deepEqual(await kept(), keptBefore);
    } finally { rmrf(root); }
});

test('a function keeps the commits whose lines were rewritten since, and uncommitted edits move lines, not history', async () => {
    const src = (body, pad = '') => `${pad}export function total(items) {\n${body}}\n\nexport function other() {\n    return 1;\n}\n`;
    const root = makeRepo({ 'm.js': src('    return 0;\n') });
    try {
        const first = commit(root, 'sum the prices of the basket', { 'm.js': src('    let sum = 0;\n    for (const i of items) sum += i.price;\n    return sum;\n') });
        const second = commit(root, 'apply the discount code', { 'm.js': src('    let sum = 0;\n    for (const i of items) sum += i.price * (1 - i.discount);\n    return sum;\n') });
        // uncommitted: twelve lines above the function
        write(root, 'm.js', src('    let sum = 0;\n    for (const i of items) sum += i.price * (1 - i.discount);\n    return sum;\n', '// note\n'.repeat(12)));
        const W = await walkHistory(root, new Set(['m.js']));
        const shaAt = (line) => new Set((W.touches.get('m.js') ?? []).filter(([, a, b]) => a <= line && line <= b).map(([ci]) => W.commits[ci].sha));
        // the loop line is at 12 + 3 in the working tree: written by `second`, and before that by `first`
        assert.deepEqual(shaAt(15), new Set([first, second]));
        assert.ok(!shaAt(19).has(first) && !shaAt(19).has(second), 'the other function was touched by neither');
        // uncommitted changes past a bound: where the lines are is not known, and nothing is said
        assert.equal(await walkHistory(root, new Set(['m.js']), { maxSteps: 0 }), null);
    } finally { rmrf(root); }
});

test('a merge on the first-parent line stands for what it brought, and says what its message says beyond naming branches', async () => {
    // (the repository also holds a file named HEAD: in every git call of the walk the word must still mean the commit)
    const root = makeRepo({ 'a.js': 'export function a() {\n    return 1;\n}\n', 'HEAD': 'a file, not the commit\n' });
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-shallow-'));
    try {
        const main = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
        git(root, 'checkout', '-qb', 'feature/retry-backoff');
        commit(root, 'wait longer after each failed attempt', { 'a.js': 'export function a() {\n    return 2;\n}\n' });
        commit(root, 'cap the wait at a minute', { 'a.js': 'export function a() {\n    return 3;\n}\n' });
        git(root, 'checkout', '-q', main);
        commit(root, 'unrelated', { 'b.js': 'export const b = 1;\n' });
        git(root, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #7 from someone/feature/retry-backoff', '-m', 'Retry with exponential backoff', 'feature/retry-backoff');
        const W = await walkHistory(root, new Set(['a.js', 'b.js']));
        // the commits the merge brought are not on the line: it is the merge that touched the function
        assert.deepEqual(W.commits.map(c => [c.subject, c.merge, c.root]), [['Merge pull request #7 from someone/feature/retry-backoff', true, false], ['unrelated', false, false], ['init', false, true]]);
        assert.deepEqual([...new Set((W.touches.get('a.js') ?? []).map(([ci]) => ci))], [0, 2]);
        // the pull request's title and the branch, without what only identifies the merge
        assert.equal(describeCommit(W.commits[0]), 'Retry with exponential backoff feature/retry-backoff');
        // In a shallow clone the line ends at an edge that is not its beginning: the commit there seems to have
        // written all there was before it, and is read as a first commit is
        git(clone, 'clone', '-q', '--depth=2', `file://${root}`, 'c');
        const S = await walkHistory(path.join(clone, 'c'), new Set(['a.js', 'b.js']));
        assert.deepEqual(S.commits.map(c => [c.subject, c.root]), [['Merge pull request #7 from someone/feature/retry-backoff', false], ['unrelated', true]]);
    } finally { rmrf(root); rmrf(clone); }
    // What a merge says, by the forms its message takes: a branch it names, the title a forge wrote under it
    const said = (subject, body = '') => describeCommit({ subject, body, merge: true });
    assert.equal(said("Merge branch 'feature/rate-limit' into main"), 'feature/rate-limit');
    assert.equal(said("Merge remote-tracking branch 'origin/hotfix-login'"), 'origin/hotfix-login');
    assert.equal(said("Merge branch 'fix-typo' into 'main'", 'Fix the typo in the banner'), 'Fix the typo in the banner fix-typo');
    // and a subject of its own, written by hand or by a forge that puts the title there, is what it says
    assert.equal(said('Merged PR 412: Retry the payment once'), 'Merged PR 412: Retry the payment once');
    assert.equal(said('Merge "fix the leak after a failed BEGIN" into main'), 'Merge "fix the leak after a failed BEGIN" into main');
    assert.equal(said('Premake generator: better integration (#17898)'), 'Premake generator: better integration');
    // a commit that is not a merge says its subject
    assert.equal(describeCommit({ subject: 'Fix the cache key (#31)', body: 'a long story', merge: false }), 'Fix the cache key');
});

test('a file compared as binary for a while has no history before that', async () => {
    const text = (n) => lines(10, i => `const x${i} = ${i === 5 ? n : i};`);
    const root = makeRepo({ 'x.js': text(5) });
    try {
        commit(root, 'something that is not text', { 'x.js': Buffer.from([0x78, 0x00, 0x01, 0x02, 0x0a, 0x79, 0x00, 0x0a]) });
        const back = commit(root, 'text again, with one line changed', { 'x.js': text(50) });
        const later = commit(root, 'and another edit', { 'x.js': text(50).replace('const x8 = 8;', 'const x8 = 80;') });
        const W = await walkHistory(root, new Set(['x.js']));
        assert.equal(W.commits.length, 4);
        // git says only that the file changed when it became text again: which lines that commit wrote is not known, and
        // no older commit is named for them (blame, which compares the bytes, would say the first commit wrote nine)
        assert.deepEqual(standing(W, 'x.js').map((sha, l) => [l, sha]).filter(x => x[1]), [[8, later]]);
        assert.ok(!(W.touches.get('x.js') ?? []).some(([ci]) => W.commits[ci].sha !== later), `only the last edit: ${back}`);
    } finally { rmrf(root); }
});

test('what a commit says cannot pass for a diff, and neither its size nor a line\'s decides the cost', async () => {
    const root = makeRepo({ 'a.js': lines(20, i => `const a${i} = ${i};`), 'victim.js': lines(30, i => `const v${i} = ${i};`) });
    try {
        // a message that ends the header early and goes on as a patch to another file, then as another commit
        const forged = 'innocent subject\n\nbody\x1d\ndiff --git a/victim.js b/victim.js\n--- a/victim.js\n+++ b/victim.js\n@@ -1,0 +1,30 @@\n' + '+x\n'.repeat(30)
            + '\x1e' + '0'.repeat(40) + ' \n\ndiff --git a/victim.js b/victim.js\n--- a/victim.js\n+++ b/victim.js\n@@ -1,30 +0,0 @@\n' + '-x\n'.repeat(30);
        write(root, 'a.js', lines(20, i => `const a${i} = ${i === 7 ? 70 : i};`));
        git(root, 'add', '-A');
        const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-F', '-'], { cwd: root, input: forged, encoding: 'latin1' });
        assert.equal(r.status, 0, r.stderr);
        // a subject of a megabyte, and a line of three in a file that is not indexed
        const long = commit(root, 'word '.repeat(200_000), { 'a.js': lines(20, i => `const a${i} = ${i === 7 ? 70 : i === 12 ? 120 : i};`), 'bundle.min.js': 'x'.repeat(3_000_000) });
        const last = commit(root, 'and the bundle again', { 'a.js': lines(20, i => `const a${i} = ${i === 7 ? 70 : i === 12 ? 120 : i === 15 ? 150 : i};`), 'bundle.min.js': 'y'.repeat(3_000_000) });
        const W = await walkHistory(root, new Set(['a.js', 'victim.js']));
        assert.equal(W.stopped, false);
        assert.equal(W.commits.length, 4);
        for (const f of ['a.js', 'victim.js']) {
            const want = blame(root, f), got = standing(W, f);
            for (let l = 1; l < want.length; l++) assert.equal(got[l], want[l], `${f} line ${l}`);
        }
        const said = describeCommit(W.commits.find(c => c.sha === long));
        assert.ok(said.length > 0 && said.length <= 300, String(said.length));
        // stopped by the amount read (the newest commit is six megabytes of patch, the one before three): the commit
        // read whole is kept, and is right; the one being read is not
        const part = await walkHistory(root, new Set(['a.js', 'victim.js']), { maxBytes: 7_000_000 });
        assert.equal(part.stopped, true);
        assert.deepEqual(part.commits.map(c => c.sha), [last]);
        assert.deepEqual(standing(part, 'a.js').map((sha, l) => [l, sha]).filter(x => x[1]), [[15, last]]);
        // and by what it would have to hold: the second commit's hunk is one too many, and the commit is not read on
        const few = await walkHistory(root, new Set(['a.js', 'victim.js']), { maxRanges: 2 });
        assert.equal(few.stopped, true);
        assert.deepEqual(few.commits.map(c => c.sha), [last]);
    } finally { rmrf(root); }
});

test('a subdirectory as the root: only the commits that changed it, with paths from it', async () => {
    const root = makeRepo({ 'pkg/a.js': lines(10, i => `const a${i} = ${i};`), 'other/b.js': 'export const b = 1;\n' });
    try {
        for (let i = 0; i < 5; i++) commit(root, `elsewhere ${i}`, { 'other/b.js': `export const b = ${i + 2};\n` });
        const inside = commit(root, 'inside', { 'pkg/a.js': lines(10, i => `const a${i} = ${i === 4 ? 40 : i};`) });
        const W = await walkHistory(path.join(root, 'pkg'), new Set(['a.js']));
        assert.deepEqual(W.commits.map(c => c.subject), ['inside', 'init']);
        assert.deepEqual((W.touches.get('a.js') ?? []).filter(([ci]) => W.commits[ci].sha === inside).map(([, a, b, same]) => [a, b, same]), [[4, 4, 1]]);
    } finally { rmrf(root); }
});

/** `n` commits in one process, each touching one line of a file of its own. */
function fillerCommits(root, n, from = 0) {
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const branch = git(root, 'symbolic-ref', 'HEAD').trim();
    let s = '';
    for (let i = from; i < from + n; i++) {
        const data = `filler ${i}\n`, msg = `chore ${i}: housekeeping`;
        s += `commit ${branch}\nmark :${i + 1}\ncommitter t <t@t> ${1700000000 + i} +0000\ndata ${Buffer.byteLength(msg)}\n${msg}\n${i === from ? `from ${head}\n` : ''}M 100644 inline filler.txt\ndata ${Buffer.byteLength(data)}\n${data}\n`;
    }
    const r = spawnSync('git', ['fast-import', '--quiet'], { cwd: root, input: s, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    git(root, 'reset', '-q', '--hard');
}

test('search: a described change finds the function whose history says it; a young repository is not read that way', async () => {
    const code = {
        'src/upload.js': `export function handleUpload(req, limits) {\n    const parts = split(req.body, req.headers);\n    return parts.filter(p => p.size <= limits.max);\n}\n\nexport function split(body, headers) {\n    return body.split(headers.sep);\n}\n`,
        'src/session.js': `export function evict(store, now) {\n    for (const [k, s] of store) if (s.until < now) store.delete(k);\n}\n\nexport function touch(store, k, now) {\n    store.get(k).until = now + 60;\n}\n`,
        'src/report.js': `export function quarantine(file, reason) {\n    return { file, reason, at: Date.now() };\n}\n\nexport function infected(scan) {\n    return scan.hits > 0;\n}\n`,
    };
    const root = makeRepo(code);
    const dbs = [];
    const open = async () => { const store = new Store(path.join(root, `.gi-test-${dbs.length}.db`)); dbs.push(store); const ix = new Indexer({ root, store }); await ix.sync(); return ix; };
    const top = (ix, q, opts) => new SearchEngine(ix).search(q, { limit: 3, ...opts }).results.map(r => ix.store.get('SELECT qname FROM symbols WHERE id = ?', r.id).qname);
    try {
        // the words of the change are in the commit, not in the code
        commit(root, 'reject oversized attachments before the antivirus scan', { 'src/upload.js': code['src/upload.js'].replace('p.size <= limits.max', 'p.size <= limits.max && p.size > 0') });
        const Q = 'antivirus scan of oversized attachments';
        const young = await open();
        assert.equal(young.store.getMeta('hist_commits'), '2');
        assert.notEqual(top(young, Q, { task: true })[0], 'handleUpload', 'two commits of history say nothing yet');
        fillerCommits(root, 320);
        const ix = await open();
        assert.ok(Number(ix.store.getMeta('hist_commits')) > 300);
        // asked as a change to make, the history decides; asked as a search, it is evidence next to the code's own words
        assert.equal(top(ix, Q, { task: true })[0], 'handleUpload');
        const plain = new SearchEngine(ix).search(Q, { limit: 3 }).results;
        const at = top(ix, Q).indexOf('handleUpload');
        assert.ok(at >= 0 && plain[at].reasons.includes('history'), JSON.stringify(plain));
        // a lookup by name is not a described change: the history has no say
        assert.equal(top(ix, 'evict')[0], 'evict');
        // HEAD has not moved: nothing is walked again
        assert.equal((await ix.sync()).history, null);
    } finally { for (const s of dbs) s.close(); rmrf(root); }
});

/** A `git` first on PATH for as long as `fn` runs, that does `script` (a shell fragment: "$@" are git's arguments, $REAL is git) instead. */
async function withGit(script, fn) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-git-'));
    const PATH = process.env.PATH;
    try {
        const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
        fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nREAL="${real}"\n${script}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
        process.env.PATH = `${bin}${path.delimiter}${PATH}`;
        return await fn(bin);
    } finally { process.env.PATH = PATH; rmrf(bin); }
}
const histRows = (store) => store.all('SELECT path, qname, commits FROM hist_docs ORDER BY path, qname').map(d => ({ ...d }));

test('a walk that could not be read changes nothing; one the clock stopped holds the newest commits', { skip: process.platform === 'win32' }, async () => {
    // forty lines to a commit: where the stream below stalls is well inside the second commit, whatever a header weighs
    const src = (n) => `export function a() {\n${lines(40, i => `    step${i}(${n}, 'the same text on every line of every version');`)}}\n`;
    const root = makeRepo({ 'src/a.js': src(1) });
    const store = new Store(path.join(root, '.gi-test.db'));
    try {
        commit(root, 'second', { 'src/a.js': src(2) });
        const ix = new Indexer({ root, store });
        await ix.sync();
        assert.deepEqual(histRows(store), [{ path: 'src/a.js', qname: 'a', commits: 1 }]);
        commit(root, 'third', { 'src/a.js': src(3) });
        await ix.syncPaths(['src/a.js']);
        // a git whose log of patches says nothing for longer than the walk waits: no commit is read
        await withGit('case " $* " in *" -p "*) sleep 1;; esac', async () => assert.equal(await syncHistory(ix, { budgetMs: 400 }), null));
        assert.deepEqual([histRows(store), store.getMeta('hist_commits')], [[{ path: 'src/a.js', qname: 'a', commits: 1 }], '2'], 'what the walk of two commits found is still there');
        assert.equal(await syncHistory(ix), null, 'and it is not tried again until HEAD moves');
        // a git that cannot say what the commits said: commits without their words are not written
        commit(root, 'fourth', { 'src/a.js': src(4) });
        await ix.syncPaths(['src/a.js']);
        await withGit('case " $* " in *"%s%x1f%b"*) exit 1;; esac', async () => assert.equal(await syncHistory(ix), null));
        assert.deepEqual([histRows(store), store.getMeta('hist_commits')], [[{ path: 'src/a.js', qname: 'a', commits: 1 }], '2']);
        // a git whose log stalls after its first commit and part of the second: the clock stops the walk with one commit
        // read, and that is what is written. It is of this HEAD; the longer walk of an older one would never catch up
        commit(root, 'fifth', { 'src/a.js': src(5) });
        await ix.syncPaths(['src/a.js']);
        const one = await withGit('case " $* " in *" -p "*) "$REAL" "$@" | { head -c 9000; sleep 1; }; exit 0;; esac', () => syncHistory(ix, { budgetMs: 400 }));
        assert.deepEqual([one.commits, histRows(store), store.getMeta('hist_commits')], [1, [{ path: 'src/a.js', qname: 'a', commits: 1 }], '1']);
        commit(root, 'sixth', { 'src/a.js': src(6) });
        await ix.sync();
        assert.deepEqual([histRows(store), store.getMeta('hist_commits')], [[{ path: 'src/a.js', qname: 'a', commits: 5 }], '6']);
    } finally { store.close(); rmrf(root); }
});

test('a file that changes while the history is read is left for the next sync, once', async () => {
    const fn = (name, n) => `export function ${name}() {\n    return ${n};\n}\n`;
    const root = makeRepo({ 'm.js': `${fn('alpha', 1)}\n${fn('beta', 1)}`, 'n.js': fn('gamma', 1) });
    const store = new Store(path.join(root, '.gi-test.db'));
    try {
        commit(root, 'alpha returns two', { 'm.js': `${fn('alpha', 2)}\n${fn('beta', 1)}` });
        commit(root, 'gamma returns two', { 'n.js': fn('gamma', 2) });
        const ix = new Indexer({ root, store });
        process.env.GI_HISTORY = '0';
        await ix.sync(); // the index: alpha at lines 1-3 of m.js, beta at 5-7
        delete process.env.GI_HISTORY;
        // an editor saves before the history is read: alpha is now at 5-7, where the index has beta
        write(root, 'm.js', `// one\n// two\n// three\n\n${fn('alpha', 2)}\n${fn('beta', 1)}`);
        assert.deepEqual([(await syncHistory(ix)).moved, histRows(store)], [1, [{ path: 'n.js', qname: 'gamma', commits: 1 }]], 'nothing is said of the file that moved');
        // the next sync indexes the file again, and reads the history once more
        assert.equal((await ix.sync()).history.moved, 0);
        assert.deepEqual(histRows(store), [{ path: 'm.js', qname: 'alpha', commits: 1 }, { path: 'n.js', qname: 'gamma', commits: 1 }]);
        assert.equal(await syncHistory(ix), null);
        // a file that never stays still: the history of a HEAD is read twice at most
        commit(root, 'gamma returns three', { 'n.js': fn('gamma', 3) });
        await ix.syncPaths(['n.js']);
        for (const again of [1, 1]) {
            write(root, 'm.js', fs.readFileSync(path.join(root, 'm.js'), 'utf8') + '// more\n');
            assert.equal((await syncHistory(ix)).moved, again);
        }
        assert.equal(await syncHistory(ix), null);
        assert.deepEqual(histRows(store), [{ path: 'n.js', qname: 'gamma', commits: 2 }]);
        if (process.platform === 'win32') return;
        // Another process indexes the file as it is for a moment while the history is read, and when the walk ends the
        // file is again as it was, to its size and its time: the callables in the index are not the ones it was made for
        commit(root, 'gamma returns four', { 'n.js': fn('gamma', 4) });
        process.env.GI_HISTORY = '0';
        await ix.sync();
        delete process.env.GI_HISTORY;
        const file = path.join(root, 'm.js'), was = fs.readFileSync(file, 'utf8'), st = fs.statSync(file);
        const reading = withGit('case " $* " in *" -p "*) sleep 1;; esac', () => syncHistory(ix));
        write(root, 'm.js', `// above\n${was}`);
        await ix.syncPaths(['m.js']);
        write(root, 'm.js', was);
        fs.utimesSync(file, st.atime, st.mtime);
        assert.equal((await reading).moved, 1);
    } finally { delete process.env.GI_HISTORY; store.close(); rmrf(root); }
});

test('a commit made while the history is read is one more uncommitted change', { skip: process.platform === 'win32' }, async () => {
    const fn = (name, n) => `export function ${name}() {\n    return ${n};\n}\n`;
    const body = (b) => `${fn('alpha', 1)}\n${fn('beta', b)}\n${fn('gamma', 1)}\n${fn('delta', 1)}`;
    const root = makeRepo({ 'm.js': body(1) });
    const store = new Store(path.join(root, '.gi-test.db'));
    try {
        commit(root, 'beta returns two', { 'm.js': body(2) });
        // four lines above everything, not committed yet: beta is at 9-11 of the file that is indexed
        write(root, 'm.js', `// one\n// two\n// three\n\n${body(2)}`);
        const ix = new Indexer({ root, store });
        process.env.GI_HISTORY = '0';
        await ix.sync();
        delete process.env.GI_HISTORY;
        // git commits them between the two passes of the walk: read from the new HEAD, the four lines would be stepped
        // over twice, and what was said of beta would land eight lines down, on delta
        const flag = path.join(root, '.git', 'raced');
        await withGit(`case " $* " in *" -p "*) [ -e "${flag}" ] || { : > "${flag}"; "$REAL" -c user.email=t@t -c user.name=t commit -qam 'four lines above'; };; esac`, () => syncHistory(ix));
        assert.equal(git(root, 'log', '--format=%s', '-1').trim(), 'four lines above');
        assert.deepEqual(histRows(store), [{ path: 'm.js', qname: 'beta', commits: 1 }]);
    } finally { delete process.env.GI_HISTORY; store.close(); rmrf(root); }
    // and at whichever of its passes the commit is made (the uncommitted changes, the patches, what the commits say),
    // a walk from the commit it began with reads what it would have read without it
    for (const pass of [' diff ', ' -p ', '%s%x1f%b']) {
        const repo = makeRepo({ 'm.js': body(1) });
        try {
            const began = commit(repo, 'beta returns two', { 'm.js': body(2) });
            write(repo, 'm.js', `// one\n// two\n// three\n\n${body(2)}`);
            const want = await walkHistory(repo, new Set(['m.js']), { rev: began });
            const flag = path.join(repo, '.git', 'raced');
            const got = await withGit(`case " $* " in *"${pass}"*) [ -e "${flag}" ] || { : > "${flag}"; "$REAL" -c user.email=t@t -c user.name=t commit -qam 'four lines above'; };; esac`, () => walkHistory(repo, new Set(['m.js']), { rev: began }));
            assert.notEqual(git(repo, 'rev-parse', 'HEAD').trim(), began, `a commit was made at ${pass}`);
            assert.deepEqual(got, want, `the commit was made at ${pass}`);
        } finally { rmrf(repo); }
    }
});

test('git is asked about the repository at the root, whatever its environment says of another', async () => {
    const mine = makeRepo({ 'a.js': lines(5, i => `const m${i} = ${i};`) }), other = makeRepo({ 'a.js': lines(5, i => `const o${i} = ${i};`) });
    try {
        commit(other, 'in the other repository', { 'a.js': lines(5, i => `const o${i} = ${i * 3};`) });
        // as inside a hook of the other repository, or under its `git rebase --exec`
        Object.assign(process.env, { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, '.git', 'index') });
        const W = await walkHistory(mine, new Set(['a.js']));
        assert.deepEqual(W.commits.map(c => c.subject), ['init']);
        // and the tests' own repositories are made where they say: a suite run from a hook must not commit in the
        // repository of whoever runs it
        const made = spawnSync(process.execPath, ['--input-type=module', '-e', `import { makeRepo } from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)}; console.log(makeRepo({ 'x.js': '1\\n' }));`],
            { encoding: 'utf8', env: process.env }).stdout.trim();
        for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k];
        try {
            assert.ok(made && fs.existsSync(path.join(made, '.git')), `a repository of its own: ${made}`);
            assert.equal(git(other, 'rev-list', '--count', 'HEAD').trim(), '2');
        } finally { if (made) rmrf(made); }
    } finally { for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[k]; rmrf(mine); rmrf(other); }
});

test('a name that is not UTF-8 is no other file\'s name', { skip: process.platform === 'win32' }, async () => {
    // a path in quotes is bytes: a character written half in escapes, or beyond the first 65,536, is still one character
    assert.deepEqual([diffPath('"b/\u{1F600}\\"q.js"'), diffPath('"b/caf\\303\\251 \\"x\\".js"')], ['\u{1F600}"q.js', 'café "x".js']);
    // Two files: one named with U+FFFD, the character a name that is not UTF-8 is read as, and one named in Latin-1.
    // A commit changes line 5 of the second: it is not a commit of the first
    const root = makeRepo({ 'seed.txt': 'x\n' });
    try {
        const REAL = 'a\uFFFD.js', LATIN = Buffer.from([0x61, 0xff, 0x2e, 0x6a, 0x73]);
        const raw = (args, input) => { const r = spawnSync('git', args, { cwd: root, input }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.toString().trim(); };
        const blob = (text) => raw(['hash-object', '-w', '--stdin'], text);
        const tree = (entries) => raw(['mktree', '-z'], Buffer.concat(entries.map(([name, sha]) => Buffer.concat([Buffer.from(`100644 blob ${sha}\t`), name, Buffer.from('\0')]))));
        const text = lines(10, i => `const r${i} = ${i};`), latin = (n) => lines(10, i => `const l${i} = ${i === 5 ? n : i};`);
        const first = git(root, 'commit-tree', tree([[Buffer.from(REAL), blob(text)], [LATIN, blob(latin(5))]]), '-m', 'both files').trim();
        const second = git(root, 'commit-tree', tree([[Buffer.from(REAL), blob(text)], [LATIN, blob(latin(50))]]), '-p', first, '-m', 'line five of the other one').trim();
        git(root, 'update-ref', 'HEAD', second);
        git(root, 'read-tree', 'HEAD');
        // the working tree holds the first file only (not every file system takes the second name): git is told not to look for the other
        fs.rmSync(path.join(root, 'seed.txt'));
        write(root, REAL, text);
        raw(['update-index', '-z', '--skip-worktree', '--stdin'], Buffer.concat([LATIN, Buffer.from('\0')]));
        const W = await walkHistory(root, new Set([REAL]));
        assert.deepEqual(W.commits.map(c => c.sha), [second, first]);
        assert.deepEqual(standing(W, REAL).slice(1), Array(10).fill(first));
    } finally { rmrf(root); }
});

test('a commit is about the callables its lines are in, each once, and not about one that only shares a line with them', async () => {
    // beta begins on the line alpha ends on; gamma holds two more, one inside the other
    const src = (b, deep) => `export function alpha() {\n    return 1;\n} export function beta() {\n    return ${b};\n}\n\nexport function gamma() {\n    function mid() {\n        function low() {\n            return ${deep};\n        }\n        return low();\n    }\n    return mid();\n}\n`;
    const root = makeRepo({ 'm.js': src(1, 1) });
    const store = new Store(path.join(root, '.gi-test.db'));
    try {
        commit(root, 'beta returns two', { 'm.js': src(2, 1) });
        commit(root, 'the deepest returns two', { 'm.js': src(2, 2) });
        const ix = new Indexer({ root, store });
        await ix.sync();
        const rows = histRows(store);
        assert.deepEqual(rows.map(r => r.commits), rows.map(() => 1), JSON.stringify(rows));
        assert.deepEqual(rows.map(r => r.qname.split(/[.#:]/).pop()).sort(), ['beta', 'gamma', 'low', 'mid']);
    } finally { store.close(); rmrf(root); }
});

test('the first commit and a commit over many files describe no function', async () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${i}.js`, `export function f${i}() {\n    return ${i};\n}\n`]));
    const root = makeRepo(files);
    const store = new Store(path.join(root, '.gi-test.db'));
    try {
        commit(root, 'reformat everything with the new printer', Object.fromEntries(Object.entries(files).map(([p, c]) => [p, c.replace('    return', '  return')])));
        commit(root, 'double the seventh', { 'src/f7.js': files['src/f7.js'].replace('    return 7;', '  return 14;') });
        const ix = new Indexer({ root, store });
        await ix.sync();
        const docs = store.all('SELECT path, qname, commits FROM hist_docs').map(d => ({ ...d }));
        assert.deepEqual(docs, [{ path: 'src/f7.js', qname: 'f7', commits: 1 }]);
    } finally { store.close(); rmrf(root); }
});

test('change_impact names the functions past commits changed with the one asked about, the likeliest first', async () => {
    const { CodeIntel } = await import('../src/query/intel.mjs');
    const { callTool } = await import('../src/mcp/tools.mjs');
    const price = (v) => `export function price(item) {\n    return item.cost * ${v};\n}\n`;
    const tax = (v) => `export function tax(item) {\n    return item.cost * ${v};\n}\n\nexport function label(item) {\n    return item.name + "${v}";\n}\n`;
    const ship = (v) => `export function shipping(order) {\n    return order.weight * ${v};\n}\n`;
    const many = (v) => Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`src/gen/part${i}.js`, `export function part${i}() {\n    return ${v};\n}\n`]));
    const root = makeRepo({ 'src/price.js': price(1), 'src/tax.js': tax(1), 'src/ship.js': ship(1), ...many(1) });
    // tax changes with price three times and label twice, one of those in a commit that also changed five functions more;
    // shipping changes with price once
    commit(root, 'round prices and taxes to cents', { 'src/price.js': price(2), 'src/tax.js': tax(2).replace('"2"', '"1"') });
    commit(root, 'apply the regional rate', { 'src/price.js': price(3), 'src/tax.js': tax(3) });
    commit(root, 'recompute everything for the new catalogue', { 'src/price.js': price(4), 'src/tax.js': tax(4), ...many(2) });
    commit(root, 'charge shipping by weight', { 'src/price.js': price(5), 'src/ship.js': ship(2) });
    const intel = new CodeIntel({ root });
    try {
        await intel.open();
        const id = (q) => intel.store.get('SELECT id FROM symbols WHERE qname = ?', q).id;
        const co = intel.coChangedSymbols([id('price')]);
        assert.deepEqual(co.map(c => [c.qname, c.together, c.commits]), [['tax', 3, 3], ['label', 2, 2], ['shipping', 1, 1], ['part0', 1, 1], ['part1', 1, 1]],
            'three commits before two before one, and a commit of two functions before one of eight; five at most');
        assert.deepEqual(intel.coChangedSymbols([id('price'), id('tax')]).map(c => c.qname).slice(0, 2), ['label', 'shipping'], 'not the ones asked about');
        assert.deepEqual(intel.coChangedSymbols([id('shipping')]).map(c => c.qname), ['price']);
        const text = await callTool(intel, 'change_impact', { symbols: ['price'] });
        assert.match(text, /past commits also changed, with it \(most often first; a place to look, not a rule\): tax src\/tax\.js:1 \(3 of its 3 commits\), label src\/tax\.js:5 \(2 of its 2 commits\), shipping src\/ship\.js:1 \(1 of its 1 commit\)/);
        // a function no commit changed since the first one has nothing to say
        fs.appendFileSync(path.join(root, 'src/ship.js'), 'export function fresh() {\n    return 1;\n}\n');
        assert.doesNotMatch(await callTool(intel, 'change_impact', { symbols: ['fresh'] }), /past commits also changed/);
    } finally { intel.close(); rmrf(root); }
    // a change inside a function is a change of the one around it too: neither changed "with" the other
    const outer = (a, b) => `export function outer(x) {\n    function inner(y) {\n        return y * ${a};\n    }\n    return inner(x) + ${b};\n}\n`;
    const side = (v) => `export function side() {\n    return ${v};\n}\n`;
    const root2 = makeRepo({ 'src/outer.js': outer(1, 1), 'src/side.js': side(1) });
    commit(root2, 'scale the inner step', { 'src/outer.js': outer(2, 1), 'src/side.js': side(2) });
    commit(root2, 'scale the inner step again', { 'src/outer.js': outer(3, 1) });
    const intel2 = new CodeIntel({ root: root2 });
    try {
        await intel2.open();
        const id = (q) => intel2.store.get('SELECT id FROM symbols WHERE qname = ?', q).id;
        assert.deepEqual(intel2.coChangedSymbols([id('outer')]).map(c => c.qname), ['side']);
        assert.deepEqual(intel2.coChangedSymbols([id('outer.inner')]).map(c => c.qname), ['side']);
    } finally { intel2.close(); rmrf(root2); }
});

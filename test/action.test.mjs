/**
 * The GitHub Action's report (integrations/github-action/report.mjs) on a pull request made of commits:
 * counts, outputs, the summary, and that names taken from the repository cannot inject markup or mentions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { makeRepo, rmrf } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT = path.join(ROOT, 'integrations', 'github-action', 'report.mjs');
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });

function runReport(repo, extra = {}) {
    const summary = path.join(repo, '..', `${path.basename(repo)}-summary.md`);
    const outputs = path.join(repo, '..', `${path.basename(repo)}-outputs.txt`);
    const env = { ...process.env, GI_BIN: path.join(ROOT, 'bin', 'graph-indexer.mjs'), GI_BASE_REF: git(repo, 'rev-parse', 'HEAD~1').stdout.trim(),
        GI_DEPTH: '2', GI_COMMENT: 'false', GI_FAIL_ON: 'none', GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: outputs,
        GITHUB_REPOSITORY: 'o/r', GRAPH_INDEXER_RESIDENT: '0', ...extra };
    const r = spawnSync(process.execPath, [REPORT], { cwd: repo, env, encoding: 'utf8' });
    const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
    const res = { status: r.status, stdout: r.stdout, summary: read(summary), outputs: read(outputs) };
    rmrf(summary); rmrf(outputs);
    return res;
}

test('a removed function that is still called is reported as breaking, with outputs and a chart', () => {
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'src/t.js': 'import { price } from "./p.js";\nexport function tax(a) { return price(a) * 0.2; }\n' });
    try {
        fs.writeFileSync(path.join(repo, 'src/p.js'), 'export function cost(a) { return a * 2; }\n');
        git(repo, 'commit', '-qam', 'rename price');
        const r = runReport(repo);
        assert.equal(r.status, 0, r.stdout);
        assert.match(r.outputs, /^breaking=[1-9]/m);
        assert.match(r.summary, /### graph-indexer: what this change reaches/);
        assert.match(r.summary, /🔴 breaks/);
        assert.match(r.summary, /src\/t\.js:2/);
        assert.match(r.summary, /```mermaid/);
        const strict = runReport(repo, { GI_FAIL_ON: 'breaks' });
        assert.equal(strict.status, 1, 'fail-on: breaks fails the job');
    } finally { rmrf(repo); }
});

test('names from the repository cannot add markup, cells, links or mentions to the comment', () => {
    // Windows refuses < > | * : in file names, so a repository there cannot carry them
    const win = process.platform === 'win32';
    const evil = win ? 'src/[a](https;x)__init__ www.example.com @octocat' : 'src/<img src=x onerror=alert(1)>|[a](https:x)__init__*b* www.example.com @octocat';
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', [`${evil}/t.js`]: 'import { price } from "../p.js";\nexport function tax(a) { return price(a) * 0.2; }\n' });
    try {
        fs.writeFileSync(path.join(repo, 'src/p.js'), 'export function price(a, b, c) { return a * b * c; }\n');
        git(repo, 'commit', '-qam', 'change');
        const r = runReport(repo);
        assert.equal(r.status, 0, r.stdout);
        // what GitHub renders as text: not the Mermaid blocks, not inside an href (HTML attributes are not Markdown)
        const prose = r.summary.replace(/```mermaid[\s\S]*?```/g, '').replace(/ href="[^"]*"/g, '');
        assert.match(prose, win ? /<code>src&#47;&#91;a&#93;&#40;https&#59;x&#41;/ : /<code>src&#47;&#60;img src&#61;x onerror&#61;alert&#40;1&#41;&#62;&#124;&#91;a&#93;/, 'the path is reported, every punctuation mark an entity');
        for (const raw of ['<img', '[a](', '__init__', '*b*', 'www.example', '@octocat']) if (evil.includes(raw)) assert.ok(!prose.includes(raw), `no raw ${raw}`);
        for (const row of prose.split('\n').filter(l => l.startsWith('| 🔵') || l.startsWith('| 🔴'))) assert.equal(row.split('|').length, 5, `one row, three cells: ${row}`);
        assert.match(r.summary, win ? /blob\/[0-9a-f]+\/src\/%5Ba%5D%28https%3Bx%29/ : /blob\/[0-9a-f]+\/src\/%3Cimg%20src%3Dx%20onerror%3Dalert%281%29%3E%7C/, 'the link path is percent-encoded');
    } finally { rmrf(repo); }
});

test('on the merge commit actions/checkout makes, only the pull request\'s own change is reported', () => {
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'src/q.js': 'export function other(a) { return a; }\n', 'src/t.js': 'import { price } from "./p.js";\nexport function tax(a) { return price(a) * 0.2; }\n' });
    try {
        const main = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
        git(repo, 'checkout', '-qb', 'feature');
        fs.writeFileSync(path.join(repo, 'src/p.js'), 'export function price(a, b, c) { return a * b * c; }\n');
        git(repo, 'commit', '-qam', 'feature');
        const headSha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
        git(repo, 'checkout', '-q', main);
        fs.writeFileSync(path.join(repo, 'src/q.js'), 'export function other(a, b) { return a + b; }\n');
        git(repo, 'commit', '-qam', 'main moved on');
        const baseTip = git(repo, 'rev-parse', 'HEAD').stdout.trim();
        git(repo, 'checkout', '-q', '--detach');
        git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'feature');
        const r = runReport(repo, { GI_BASE_REF: baseTip, GI_HEAD_SHA: headSha });
        assert.equal(r.status, 0, r.stdout);
        assert.match(r.summary, /in 1 changed file against/, 'src/q.js, changed on the base branch, is not part of the pull request');
        const analysed = git(repo, 'rev-parse', 'HEAD').stdout.trim();
        assert.notEqual(analysed, headSha);
        assert.match(r.summary, new RegExp(`blob/${analysed}/src/t\\.js#L2`), 'links point at the commit whose lines were analysed (the merge commit), not at the head');
    } finally { rmrf(repo); }
});

test('a check that cannot run fails the job instead of reporting nothing broken', () => {
    const repo = makeRepo({ 'a.js': 'function a() {}\n' });
    try {
        fs.writeFileSync(path.join(repo, 'a.js'), 'function b() {}\n'); git(repo, 'commit', '-qam', 'x');
        const r = runReport(repo, { GI_BASE: 'no-such-revision' });
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.stdout, /::error::check against no-such-revision failed/);
        assert.ok(!/undefined/.test(r.summary + r.outputs));
    } finally { rmrf(repo); }
});

test('without a base it stops with a clear error', () => {
    const repo = makeRepo({ 'a.js': 'function a() {}\n' });
    try {
        fs.writeFileSync(path.join(repo, 'a.js'), 'function b() {}\n'); git(repo, 'commit', '-qam', 'x');
        const r = runReport(repo, { GI_BASE_REF: '' });
        assert.equal(r.status, 1);
        assert.match(r.stdout, /::error::no base revision/);
    } finally { rmrf(repo); }
});

test('the comment: one per job, a bot\'s comment with the marker is edited before anyone else\'s', async () => {
    const { spawn } = await import('node:child_process');
    const http = await import('node:http');
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'src/t.js': 'import { price } from "./p.js";\nexport function tax(a) { return price(a) * 0.2; }\n' });
    const marker = '<!-- graph-indexer:impact ci/impact -->';
    const comments = [
        { id: 1, user: { type: 'User' }, body: `${marker}\nposted by someone else` },
        { id: 2, user: { type: 'Bot' }, body: `${marker}\nan earlier report` },
    ];
    const calls = [];
    const server = http.createServer((req, res) => {
        let data = '';
        req.on('data', d => { data += d; });
        req.on('end', () => {
            calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: data && JSON.parse(data).body });
            res.setHeader('content-type', 'application/json');
            res.end(req.method === 'GET' ? JSON.stringify(comments) : '{}');
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
        fs.writeFileSync(path.join(repo, 'src/p.js'), 'export function price(a, b, c) { return a * b * c; }\n');
        git(repo, 'commit', '-qam', 'change');
        const env = { ...process.env, GI_BIN: path.join(ROOT, 'bin', 'graph-indexer.mjs'), GI_BASE_REF: git(repo, 'rev-parse', 'HEAD~1').stdout.trim(),
            GI_COMMENT: 'true', GI_PR: '7', GI_FAIL_ON: 'none', GITHUB_REPOSITORY: 'o/r', GITHUB_WORKFLOW: 'ci', GITHUB_JOB: 'impact',
            GITHUB_TOKEN: 'test-token', GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GRAPH_INDEXER_RESIDENT: '0' };
        delete env.GITHUB_STEP_SUMMARY; delete env.GITHUB_OUTPUT;
        const child = spawn(process.execPath, [REPORT], { cwd: repo, env });
        let out = ''; child.stdout.on('data', d => { out += d; });
        const status = await new Promise(r => child.on('close', r));
        assert.equal(status, 0, out);
        const write = calls.filter(c => c.method !== 'GET');
        assert.equal(write.length, 1);
        assert.equal(write[0].method, 'PATCH');
        assert.equal(write[0].url, '/repos/o/r/issues/comments/2', 'the bot\'s comment, not the one someone else posted first');
        assert.equal(write[0].auth, 'Bearer test-token');
        assert.ok(write[0].body.startsWith(marker));
        assert.match(write[0].body, /to review/);
    } finally { server.close(); rmrf(repo); }
});

// ── a fake GitHub API on 127.0.0.1 and a repository with one changed call ──────────────────────

async function withApi(handler, body) {
    const calls = [];
    const server = http.createServer((req, res) => {
        let data = '';
        req.on('data', d => { data += d; });
        req.on('end', () => {
            const call = { method: req.method, url: req.url, body: data ? JSON.parse(data).body : null };
            calls.push(call);
            const [status, json] = handler(call);
            res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(json));
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try { return await body(`http://127.0.0.1:${server.address().port}`, calls); } finally { server.close(); }
}
async function runWithApi(repo, api, extra = {}) {
    const { spawn } = await import('node:child_process');
    const env = { ...process.env, GI_BIN: path.join(ROOT, 'bin', 'graph-indexer.mjs'), GI_BASE_REF: git(repo, 'rev-parse', 'HEAD~1').stdout.trim(),
        GI_COMMENT: 'true', GI_PR: '7', GI_FAIL_ON: 'none', GITHUB_REPOSITORY: 'o/r', GITHUB_WORKFLOW: 'ci', GITHUB_JOB: 'impact',
        GITHUB_TOKEN: 'test-token', GITHUB_API_URL: api, GRAPH_INDEXER_RESIDENT: '0', ...extra };
    delete env.GITHUB_STEP_SUMMARY; delete env.GITHUB_OUTPUT;
    const child = spawn(process.execPath, [REPORT], { cwd: repo, env });
    let out = ''; child.stdout.on('data', d => { out += d; });
    const status = await new Promise(r => child.on('close', r));
    return { status, out };
}
const MARK = '<!-- graph-indexer:impact ci/impact -->';
const callRepo = () => makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'src/t.js': 'import { price } from "./p.js";\nexport function tax(a) { return price(a) * 0.2; }\n' });
const changeCall = (repo) => { fs.writeFileSync(path.join(repo, 'src/p.js'), 'export function price(a, b, c) { return a * b * c; }\n'); git(repo, 'commit', '-qam', 'change'); };

test('a pull request that removes more definitions than a text answer looks up is still checked in full', () => {
    const fns = (n) => Array.from({ length: n }, (_, i) => `export function fn${i}(a) { return a; }\n`).join('');
    const repo = makeRepo({ 'src/a.js': fns(45), 'src/t.js': 'import { fn44 } from "./a.js";\nexport function use() { return fn44(1); }\n' });
    try {
        fs.writeFileSync(path.join(repo, 'src/a.js'), 'export const x = 1;\n'); git(repo, 'commit', '-qam', 'remove them all');
        const r = runReport(repo, { GI_FAIL_ON: 'breaks' });
        assert.equal(r.status, 1, r.stdout);
        assert.match(r.outputs, /^breaking=[1-9]/m);
        assert.ok(!/No caller or use/.test(r.summary));
    } finally { rmrf(repo); }
});

test('check text answers keep their caps; the machine formats look at everything', () => {
    const fns = (n) => Array.from({ length: n }, (_, i) => `export function fn${i}(a) { return a; }\n`).join('');
    const repo = makeRepo({ 'src/a.js': fns(45), 'src/t.js': 'import { fn44 } from "./a.js";\nexport function use() { return fn44(1); }\n' });
    try {
        fs.writeFileSync(path.join(repo, 'src/a.js'), 'export const x = 1;\n'); git(repo, 'commit', '-qam', 'remove them all');
        const bin = path.join(ROOT, 'bin', 'graph-indexer.mjs'), env = { ...process.env, GRAPH_INDEXER_RESIDENT: '0' };
        const text = spawnSync(process.execPath, [bin, 'check', '--base', 'HEAD~1'], { cwd: repo, env, encoding: 'utf8' });
        assert.match(text.stdout, /15 more definitions were removed or renamed and were not looked up/);
        const json = JSON.parse(spawnSync(process.execPath, [bin, 'check', '--base', 'HEAD~1', '--format', 'json'], { cwd: repo, env, encoding: 'utf8' }).stdout);
        assert.deepEqual(json.notes, []);
        assert.ok(json.errors > 0);
    } finally { rmrf(repo); }
});

test('every note of the check is in the report, escaped; one about unlooked code fails fail-on: breaks and no zero is claimed', () => {
    const repo = makeRepo({ 'a.js': 'function a() {}\n' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-stub-'));
    try {
        fs.writeFileSync(path.join(repo, 'a.js'), 'function b() {}\n'); git(repo, 'commit', '-qam', 'x');
        const stub = (notes, unlooked = []) => {
            const f = path.join(dir, `stub${notes.length}${unlooked.length}.mjs`);
            fs.writeFileSync(f, `const a = process.argv[2], f = process.argv.indexOf('--format') > 0 ? process.argv[process.argv.indexOf('--format') + 1] : '';
if (a === 'check' && f === 'json') console.log(JSON.stringify({ errors: 0, review: 0, maybe: 0, files: 1, items: [], notes: ${JSON.stringify([...unlooked, ...notes])}, unlooked: ${JSON.stringify(unlooked)} }));`);
            return f;
        };
        const lookup = ['3 more definitions were removed or renamed and were not looked up: <img src=x>, a'];
        const strict = runReport(repo, { GI_BIN: stub([], lookup), GI_FAIL_ON: 'breaks' });
        assert.equal(strict.status, 1, strict.stdout);
        assert.match(strict.stdout, /::error::the check is incomplete.*3 more definitions/);
        assert.match(strict.summary, /not checked: <code>3 more definitions were removed/);
        assert.ok(!strict.summary.includes('<img'), 'escaped');
        assert.ok(!/No caller or use the index sees is broken/.test(strict.summary));
        const lax = runReport(repo, { GI_BIN: stub([], lookup), GI_FAIL_ON: 'none' });
        assert.equal(lax.status, 0);
        const other = runReport(repo, { GI_BIN: stub(['something else to know']), GI_FAIL_ON: 'breaks' });
        assert.equal(other.status, 0, 'a note that is not about unlooked code fails nothing');
        assert.match(other.summary, /something else to know/);
        const clean = runReport(repo, { GI_BIN: stub([]), GI_FAIL_ON: 'breaks' });
        assert.equal(clean.status, 0);
        assert.match(clean.summary, /No caller or use the index sees is broken/);
    } finally { rmrf(repo); rmrf(dir); }
});

test('an unknown value for fail-on or comment fails with the accepted values', () => {
    const repo = makeRepo({ 'a.js': 'function a() {}\n' });
    try {
        fs.writeFileSync(path.join(repo, 'a.js'), 'function b() {}\n'); git(repo, 'commit', '-qam', 'x');
        const a = runReport(repo, { GI_FAIL_ON: 'break' });
        assert.equal(a.status, 1);
        assert.match(a.stdout, /::error::the `fail-on` input takes `breaks` or `none`, not "break"/);
        const b = runReport(repo, { GI_COMMENT: 'yes' });
        assert.equal(b.status, 1);
        assert.match(b.stdout, /`comment` input takes `true` or `false`/);
    } finally { rmrf(repo); }
});

test('a network error while commenting is a warning, not a failed job', async () => {
    const repo = callRepo();
    try {
        changeCall(repo);
        const r = await runWithApi(repo, 'http://127.0.0.1:1');
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /::warning::the comment could not be posted/);
    } finally { rmrf(repo); }
});

test('a comment with the marker is edited only if a bot or the token\'s own user wrote it', async () => {
    const repo = callRepo();
    try {
        changeCall(repo);
        const stranger = { id: 1, user: { type: 'User', login: 'mallory' }, body: `${MARK}\nhers` };
        await withApi(c => (c.method === 'GET' && c.url.startsWith('/repos') ? [200, [stranger]] : c.method === 'GET' ? [200, { login: 'me' }] : [201, {}]), async (api, calls) => {
            const r = await runWithApi(repo, api);
            assert.equal(r.status, 0, r.out);
            const w = calls.filter(c => c.method !== 'GET');
            assert.deepEqual(w.map(c => [c.method, c.url]), [['POST', '/repos/o/r/issues/7/comments']], 'a new comment, the stranger\'s is left alone');
        });
        const own = { id: 2, user: { type: 'User', login: 'me' }, body: `${MARK}\nmine` };
        await withApi(c => (c.method === 'GET' && c.url.startsWith('/repos') ? [200, [stranger, own]] : c.method === 'GET' ? [200, { login: 'me' }] : [200, {}]), async (api, calls) => {
            await runWithApi(repo, api);
            assert.deepEqual(calls.filter(c => c.method !== 'GET').map(c => [c.method, c.url]), [['PATCH', '/repos/o/r/issues/comments/2']]);
        });
    } finally { rmrf(repo); }
});

test('when the comments cannot be listed nothing is posted (no duplicate)', async () => {
    const repo = callRepo();
    try {
        changeCall(repo);
        await withApi(() => [500, {}], async (api, calls) => {
            const r = await runWithApi(repo, api);
            assert.equal(r.status, 0);
            assert.match(r.out, /::warning::the comments could not be listed \(HTTP 500\)/);
            assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
        });
    } finally { rmrf(repo); }
});

test('a pull request that changes no indexed code: no chart, no warning, no new comment; an existing one is updated', async () => {
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'README.md': 'a\n' });
    try {
        fs.writeFileSync(path.join(repo, 'README.md'), 'b\n'); git(repo, 'commit', '-qam', 'docs');
        await withApi(c => (c.method === 'GET' ? [200, []] : [201, {}]), async (api, calls) => {
            const r = await runWithApi(repo, api);
            assert.equal(r.status, 0, r.out);
            assert.ok(!/::warning/.test(r.out), r.out);
            assert.equal(calls.filter(c => c.method !== 'GET').length, 0, 'nothing posted');
        });
        await withApi(c => (c.method === 'GET' ? [200, [{ id: 5, user: { type: 'Bot', login: 'github-actions[bot]' }, body: `${MARK}\nold` }]] : [200, {}]), async (api, calls) => {
            await runWithApi(repo, api);
            assert.deepEqual(calls.filter(c => c.method !== 'GET').map(c => c.method), ['PATCH']);
        });
    } finally { rmrf(repo); }
});

test('changed files with a comma or non-ASCII letters: the first is counted as left out, the second is charted', () => {
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'src/niño.js': 'export function f(a) { return a; }\n', 'src/a,b.js': 'export function g(a) { return a; }\n' });
    try {
        for (const f of ['p', 'niño', 'a,b']) fs.appendFileSync(path.join(repo, `src/${f}.js`), '// edit\n');
        git(repo, 'commit', '-qam', 'edit');
        const r = runReport(repo);
        assert.equal(r.status, 0, r.stdout);
        assert.match(r.summary, /1 changed file has a comma in the name and is left out of the impact chart/);
        assert.match(r.summary, /niño\.js/, 'the chart has the non-ASCII file');
    } finally { rmrf(repo); }
});

test('files an earlier step generated and git does not track are not part of the pull request', () => {
    const repo = callRepo();
    try {
        changeCall(repo);
        fs.mkdirSync(path.join(repo, 'dist')); fs.writeFileSync(path.join(repo, 'dist/gen.js'), 'import { price } from "../src/p.js";\nexport const z = price(1);\n');
        const r = runReport(repo);
        assert.equal(r.status, 0, r.stdout);
        assert.match(r.summary, /in 1 changed file against/);
        assert.ok(!r.summary.includes('dist'), 'neither listed nor linked');
        assert.ok(fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8').indexOf('dist') < 0, 'the repository\'s own ignore rules are not edited');
    } finally { rmrf(repo); }
});

test('a checkout that is not a git repository gets advice for that case', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-nogit-'));
    try {
        const r = spawnSync(process.execPath, [REPORT], { cwd: dir, encoding: 'utf8', env: { ...process.env, GI_BIN: 'x', GI_BASE_REF: 'abc', GI_FAIL_ON: 'none', GITHUB_CEILING_DIRECTORIES: path.dirname(dir) } });
        assert.equal(r.status, 1);
        assert.match(r.stdout, /not a git repository.*no `path:`/);
    } finally { rmrf(dir); }
});

test('what is too long for a comment is said to be left out, and the job summary has it; other changed files take no place in the impact chart', () => {
    const many = Object.fromEntries([...Array(45)].map((_, i) => [`t${i}.test.js`, 'import { price } from "./src/p.js";\nprice(1);\n']));
    const docs = Object.fromEntries([...Array(210)].map((_, i) => [`docs/${i}.txt`, 'old\n']));
    const repo = makeRepo({ 'src/p.js': 'export function price(a) { return a * 2; }\n', 'src/t.js': 'import { price } from "./p.js";\nexport function tax(a) { return price(a) * 0.2; }\n', ...many, ...docs });
    try {
        for (const f of Object.keys(docs)) fs.writeFileSync(path.join(repo, f), 'new\n');
        fs.writeFileSync(path.join(repo, 'src/p.js'), 'export function price(a) { return a * 3; }\n');
        git(repo, 'commit', '-qam', 'price and many documents');
        const r = runReport(repo);
        assert.equal(r.status, 0, r.stdout);
        assert.match(r.summary, /… and 5 more\./, 'the tests not listed are counted');
        assert.match(r.summary, /Who depends on the changed files/, 'the 200 places are for code');
    } finally { rmrf(repo); }
});

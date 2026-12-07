/**
 * The GitHub Action's report (integrations/github-action/report.mjs) on a pull request made of commits:
 * counts, outputs, the summary, and that names taken from the repository cannot inject markup or mentions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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
        assert.match(r.summary, new RegExp(`blob/${headSha}/src/t\\.js#L2`), 'links point at the pull request head');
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

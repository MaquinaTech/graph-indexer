/**
 * A server started without --repo indexes the folder the client says is open (MCP roots), not
 * wherever the client happened to start it, and never the home directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeRepo, rmrf } from './helpers.mjs';
import { pickRoot, tooBroad } from '../src/mcp/roots.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');

/** A server run from `cwd` with `home` as its home directory; `roots` answers its roots/list requests. */
function startServer({ cwd, home, roots = null }) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, GRAPH_INDEXER_RESIDENT: '0' };
    delete env.GRAPH_INDEXER_REPO; delete env.MCP_PROJECT_ROOT;
    const child = spawn(process.execPath, [BIN, 'serve'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const pending = new Map();
    const asked = [];
    const state = { roots };
    let log = '';
    child.stderr.on('data', (d) => { log += d; });
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
            if (msg.method === 'roots/list') {
                asked.push(msg);
                const answer = () => send({ jsonrpc: '2.0', id: msg.id, result: { roots: state.roots ?? [] } });
                if (state.delay) setTimeout(answer, state.delay); else answer();
            } else if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        }
    });
    let id = 0;
    const request = (method, params) => new Promise((resolve) => { const rid = ++id; pending.set(rid, resolve); send({ jsonrpc: '2.0', id: rid, method, params }); });
    const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
    const handshake = async (capabilities) => {
        await request('initialize', { protocolVersion: '2025-11-25', capabilities, clientInfo: { name: 't', version: '1' } });
        notify('notifications/initialized');
    };
    return { child, request, notify, handshake, asked, state, log: () => log, close: () => { child.stdin.end(); child.kill(); } };
}

const refsText = async (srv, symbol) => (await srv.request('tools/call', { name: 'find_references', arguments: { symbol } })).result;

let home, repoA, repoB;
test.before(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gi-home-')));
    repoA = fs.realpathSync(makeRepo({ 'src/a.js': 'function alpha() { return 1; }\nfunction useAlpha() { return alpha(); }\n' }));
    repoB = fs.realpathSync(makeRepo({ 'b.py': 'def beta():\n    return 2\n\ndef use_beta():\n    return beta()\n' }));
});
test.after(() => { for (const d of [home, repoA, repoB]) rmrf(d); });

test('pickRoot: first root inside a repository (its top), then plain folders, then the working directory; never home or /', () => {
    const sub = path.join(repoA, 'src');
    assert.equal(pickRoot([{ uri: pathToFileURL(sub).href }], home), repoA);
    assert.equal(pickRoot([{ uri: 'https://example.com/x' }, { uri: pathToFileURL(repoB).href }], home), repoB);
    assert.equal(pickRoot([{ uri: pathToFileURL(os.homedir()).href }], repoA), repoA, 'a root on the home directory is skipped');
    assert.equal(pickRoot(null, sub), repoA);
    assert.equal(pickRoot([], path.parse(home).root), null);
    assert.ok(tooBroad(os.homedir()) && tooBroad(path.parse(process.cwd()).root));
});

test('started in the home directory, the server indexes the folder the client names in its roots', async () => {
    const srv = startServer({ cwd: home, home, roots: [{ uri: pathToFileURL(path.join(repoA, 'src')).href, name: 'a' }] });
    try {
        await srv.handshake({ roots: { listChanged: true } });
        const r = await refsText(srv, 'alpha');
        assert.equal(srv.asked.length, 1, 'asked for the roots once');
        assert.match(r.content[0].text, /References to alpha \(function\) src\/a\.js:1/);
        assert.ok(fs.existsSync(path.join(repoA, '.graph-indexer')), 'the index lives in the repository');
        assert.ok(!fs.existsSync(path.join(home, '.graph-indexer')), 'nothing is written in the home directory');

        // the client opens another folder: the server follows it
        srv.state.roots = [{ uri: pathToFileURL(repoB).href }];
        srv.notify('notifications/roots/list_changed');
        let text = '';
        for (let i = 0; i < 50 && !/References to beta/.test(text); i++) {
            await new Promise(r => setTimeout(r, 100));
            text = (await refsText(srv, 'beta')).content[0].text;
        }
        assert.match(text, /References to beta \(function\) b\.py:1/);
    } finally { srv.close(); }
});

test('without roots and started in the home directory, tools say so instead of indexing the home directory', async () => {
    const srv = startServer({ cwd: home, home });
    try {
        await srv.handshake({});
        const r = await refsText(srv, 'alpha');
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /no project folder to index[\s\S]*--repo/);
        assert.equal(srv.asked.length, 0, 'a client without the roots capability is not asked');
        assert.ok(!fs.existsSync(path.join(home, '.graph-indexer')));
    } finally { srv.close(); }
});

test('a client without roots keeps the old behaviour: the repository around the working directory', async () => {
    const srv = startServer({ cwd: path.join(repoA, 'src'), home });
    try {
        await srv.handshake({});
        assert.match((await refsText(srv, 'alpha')).content[0].text, /References to alpha \(function\) src\/a\.js:1/);
    } finally { srv.close(); }
});

test('a stateless client (no handshake) gets the working directory repository at its first call', async () => {
    const srv = startServer({ cwd: repoB, home });
    try {
        const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
        const c = await srv.request('tools/call', { _meta: meta, name: 'find_references', arguments: { symbol: 'beta' } });
        assert.match(c.result.content[0].text, /References to beta \(function\) b\.py:1/);
    } finally { srv.close(); }
});

test('tooBroad: the home directory in another spelling, and everything above it', () => {
    // case-insensitive systems: a VS Code root `c:\\Users\\x` is the home directory `C:\\Users\\x`
    const win = { platform: 'win32', pathMod: path.win32, home: 'C:\\Users\\x' };
    assert.ok(tooBroad('c:\\Users\\x', win));
    assert.ok(tooBroad('C:\\USERS\\X\\', win));
    assert.ok(tooBroad('C:\\Users', win), 'an ancestor of the home directory');
    assert.ok(tooBroad('c:\\', win));
    assert.ok(!tooBroad('C:\\Users\\x\\project', win));
    assert.ok(!tooBroad('C:\\Users\\y', win));
    assert.ok(!tooBroad('D:\\work', win));
    const mac = { platform: 'darwin', home: '/Users/Nico' };
    assert.ok(tooBroad('/users/nico', mac), 'APFS is case-insensitive by default');
    assert.ok(tooBroad('/Users', mac));
    assert.ok(tooBroad('/', mac));
    assert.ok(!tooBroad('/Users/Nico/Projects/a', mac));
    assert.ok(!tooBroad('/Users/Other', mac));
    // Linux compares exactly
    const lin = { platform: 'linux', home: '/srv/nico' };
    assert.ok(tooBroad('/srv', lin)); assert.ok(!tooBroad('/srv/NICO', lin)); assert.ok(!tooBroad('/srv/nico/p', lin));
    // a symlink to the home directory is the home directory
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-home-'));
    try {
        const real = path.join(base, 'home'); fs.mkdirSync(real);
        const link = path.join(base, 'link'); fs.symlinkSync(real, link);
        assert.ok(tooBroad(link, { home: real }));
        assert.ok(tooBroad(base, { home: real }), 'the parent of the home directory');
    } finally { rmrf(base); }
});

test('switching folders while a call is in flight: the call finishes on the repository it started on, nothing is closed under it', async () => {
    // a repository large enough that its first index is still running when the client moves on
    const files = {};
    for (let i = 0; i < 1500; i++) files[`src/m${i}.js`] = `function f${i}(a) { return a + ${i}; }\nfunction g${i}() { return f${i}(1); }\n`;
    files['src/alpha.js'] = 'function alpha() { return 1; }\nfunction useAlpha() { return alpha(); }\n';
    const big = fs.realpathSync(makeRepo(files));
    const srv = startServer({ cwd: home, home, roots: [{ uri: pathToFileURL(big).href }] });
    try {
        await srv.handshake({ roots: { listChanged: true } });
        const inflight = srv.request('tools/call', { name: 'find_references', arguments: { symbol: 'alpha' } });
        await new Promise(r => setTimeout(r, 300));
        srv.state.roots = [{ uri: pathToFileURL(repoB).href }];
        // two quick notifications must open B once, not twice
        srv.notify('notifications/roots/list_changed'); srv.notify('notifications/roots/list_changed');
        const r = (await inflight).result;
        assert.ok(!r.isError, r.content[0].text);
        assert.match(r.content[0].text, /References to alpha \(function\) src\/alpha\.js:1/);
        let text = '';
        for (let i = 0; i < 80 && !/References to beta/.test(text); i++) { await new Promise(r => setTimeout(r, 100)); text = (await refsText(srv, 'beta')).content[0].text; }
        assert.match(text, /References to beta \(function\) b\.py:1/);
        await new Promise(r => setTimeout(r, 500));
        const log = srv.log();
        assert.ok(!/database is not open|statement has been finalized|indexing failed/.test(log), log);
        assert.equal((log.match(/the client opened/g) ?? []).length, 1, log);
    } finally { srv.close(); rmrf(big); }
});

test('switching A -> B -> A while the first index of A still runs: one index per root, the call on A succeeds', async () => {
    const files = {};
    for (let i = 0; i < 4000; i++) files[`src/m${i}.js`] = `function f${i}(a) { return a + ${i}; }\nfunction g${i}() { return f${i}(1); }\n`;
    files['src/alpha.js'] = 'function alpha() { return 1; }\nfunction useAlpha() { return alpha(); }\n';
    const big = fs.realpathSync(makeRepo(files));
    const srv = startServer({ cwd: home, home, roots: [{ uri: pathToFileURL(big).href }] });
    try {
        await srv.handshake({ roots: { listChanged: true } });
        const first = srv.request('tools/call', { name: 'find_references', arguments: { symbol: 'alpha' } });
        await new Promise(r => setTimeout(r, 300));
        srv.state.roots = [{ uri: pathToFileURL(repoB).href }];
        srv.notify('notifications/roots/list_changed');
        await new Promise(r => setTimeout(r, 300));
        srv.state.roots = [{ uri: pathToFileURL(big).href }];
        srv.notify('notifications/roots/list_changed');
        assert.ok(!(await first).result.isError);
        let r;
        for (let i = 0; i < 100; i++) { r = (await refsText(srv, 'alpha')); if (!r.isError) break; await new Promise(x => setTimeout(x, 100)); }
        assert.ok(!r.isError, r.content[0].text);
        assert.match(r.content[0].text, /References to alpha \(function\) src\/alpha\.js:1/);
        await new Promise(x => setTimeout(x, 500));
        assert.ok(!/UNIQUE constraint|indexing failed|not open|finalized/.test(srv.log()), srv.log());
    } finally { srv.close(); rmrf(big); }
});

const textOf = (r) => r.content[0].text;
const untilText = async (srv, symbol, re, tries = 60) => {
    let text = '';
    for (let i = 0; i < tries && !re.test(text); i++) { text = textOf(await refsText(srv, symbol)); if (!re.test(text)) await new Promise(r => setTimeout(r, 100)); }
    return text;
};

test('a client that answers roots/list late is followed: the folder it names is the one served', async () => {
    // started in B, whose repository serves meanwhile; the client says A after 4 s
    const srv = startServer({ cwd: repoB, home, roots: [{ uri: pathToFileURL(repoA).href }] });
    srv.state.delay = 4000;
    try {
        await srv.handshake({ roots: { listChanged: true } });
        assert.match(textOf(await refsText(srv, 'beta')), /References to beta/, 'until it answers, the working directory');
        assert.match(await untilText(srv, 'alpha', /References to alpha \(function\) src\/a\.js:1/), /References to alpha/);
    } finally { srv.close(); }
    // started in the home directory: it says what it waits for, not that the client did not say
    const lost = startServer({ cwd: home, home, roots: [{ uri: pathToFileURL(repoA).href }] });
    lost.state.delay = 4000;
    try {
        await lost.handshake({ roots: { listChanged: true } });
        const first = await refsText(lost, 'alpha');
        assert.equal(first.isError, true);
        assert.match(textOf(first), /has not said which folder is open/);
        assert.match(await untilText(lost, 'alpha', /References to alpha/), /References to alpha/);
    } finally { lost.close(); }
});

test('after the client changes its folders no call is answered from the previous repository', async () => {
    const srv = startServer({ cwd: home, home, roots: [{ uri: pathToFileURL(repoA).href }] });
    try {
        await srv.handshake({ roots: { listChanged: true } });
        assert.match(textOf(await refsText(srv, 'alpha')), /References to alpha/);
        // (a) the call comes straight after the notification, while the client is still answering
        srv.state.roots = [{ uri: pathToFileURL(repoB).href }];
        srv.state.delay = 500;
        srv.notify('notifications/roots/list_changed');
        const at = await refsText(srv, 'beta');
        assert.match(textOf(at), /References to beta/);
        // (b) no usable folder any more: the message for that, not the old repository
        srv.state.roots = [];
        srv.state.delay = 0;
        srv.notify('notifications/roots/list_changed');
        const none = await refsText(srv, 'beta');
        assert.equal(none.isError, true);
        assert.match(textOf(none), /no project folder to index/);
    } finally { srv.close(); }
});

test('a folder that cannot be opened says why, and is tried again by the next call', { skip: process.platform === 'win32' ? 'a folder is not closed with chmod there' : process.getuid?.() === 0 }, async () => {
    const closed = fs.realpathSync(makeRepo({ 'c.py': 'def gamma():\n    return 3\n' }));
    fs.chmodSync(closed, 0o555);
    const srv = startServer({ cwd: closed, home });
    try {
        await srv.handshake({});
        const bad = await refsText(srv, 'gamma');
        assert.equal(bad.isError, true);
        assert.doesNotMatch(textOf(bad), /no project folder to index/);
        assert.match(textOf(bad), /could not be opened/);
        fs.chmodSync(closed, 0o755);
        assert.match(textOf(await refsText(srv, 'gamma')), /References to gamma/);
    } finally { srv.close(); fs.chmodSync(closed, 0o755); rmrf(closed); }
});

test('hooks and the daemon never serve the home directory: the folder of the session is served instead', async () => {
    const { hookRoot } = await import('../src/cli/hook.mjs');
    const plugin = await import('../integrations/claude-code-local/hooks/gi-hook.mjs');
    const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gi-home-')));
    const HOME = process.platform === 'win32' ? 'USERPROFILE' : 'HOME', was = process.env[HOME];
    try {
        process.env[HOME] = h;
        const proj = path.join(h, 'proj');
        fs.mkdirSync(proj);
        // a session in the home directory, which is no repository: nothing to serve
        assert.equal(hookRoot(null, h), null);
        assert.equal(plugin.sessionRoot(h), null);
        // the home directory is a repository (dotfiles) and the session is in a folder without one: that folder
        fs.mkdirSync(path.join(h, '.git'));
        assert.equal(hookRoot(null, h), null);
        assert.equal(hookRoot(null, proj), proj);
        assert.equal(plugin.sessionRoot(proj), proj);
        assert.equal(hookRoot(h, proj), null, 'named with --repo, it is still the home directory');
        // a repository of its own inside it is served as itself
        fs.mkdirSync(path.join(proj, '.git'));
        assert.equal(hookRoot(null, path.join(proj, 'src')), proj);
        assert.equal(plugin.sessionRoot(path.join(proj, 'src')), proj);
        // end to end: the hook leaves nothing in the home directory, and the daemon does not start there
        fs.rmSync(path.join(proj, '.git'), { recursive: true });
        const env = { ...process.env, HOME: h, USERPROFILE: h };
        delete env.GRAPH_INDEXER_RESIDENT;
        const hook = spawnSync(process.execPath, [BIN, 'hook', 'session-start'], { input: JSON.stringify({ cwd: h, session_id: `home-${process.pid}`, source: 'startup' }), env, encoding: 'utf8', timeout: 20_000 });
        assert.equal(hook.status, 0);
        const daemon = spawnSync(process.execPath, [BIN, 'daemon', '--repo', h], { env, encoding: 'utf8', timeout: 20_000 });
        assert.equal(daemon.status, 0);
        assert.ok(!fs.existsSync(path.join(h, '.graph-indexer')), 'nothing is written in the home directory');
    } finally { process.env[HOME] = was; rmrf(h); }
});

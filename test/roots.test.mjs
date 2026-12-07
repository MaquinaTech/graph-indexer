/**
 * A server started without --repo indexes the folder the client says is open (MCP roots), not
 * wherever the client happened to start it, and never the home directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
            if (msg.method === 'roots/list') {
                asked.push(msg);
                send({ jsonrpc: '2.0', id: msg.id, result: { roots: state.roots ?? [] } });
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
    return { child, request, notify, handshake, asked, state, close: () => { child.stdin.end(); child.kill(); } };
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

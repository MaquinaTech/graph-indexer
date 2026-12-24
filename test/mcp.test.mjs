import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';
import { indexFile } from '../src/index/fingerprint.mjs';
import { askResident } from '../src/cli/resident.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');

function startServer(root, flags = [], cwd = undefined, env = undefined) {
    const child = spawn(process.execPath, [BIN, 'serve', ...(root ? ['--repo', root] : []), ...flags], { cwd, env: env && { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const pending = new Map();
    // a server that dies answers what it was asked with an error, so the test fails instead of hanging
    const exited = new Promise((resolve) => child.once('exit', (code) => {
        for (const settle of pending.values()) settle({ error: { code: -1, message: `server exited (${code})` } });
        pending.clear();
        resolve(code);
    }));
    let buf = '';
    const stray = [];
    child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            const msg = JSON.parse(line); // every stdout line must be valid JSON-RPC
            if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } else stray.push(msg);
        }
    });
    let id = 0;
    const request = (method, params) => new Promise((resolve) => {
        const rid = ++id;
        pending.set(rid, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rid, method, params }) + '\n');
    });
    const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    // stops the server and waits for it to exit: on Windows its repository cannot be removed while it holds the index open
    const close = () => { child.stdin.end(); child.kill(); return exited; };
    return { child, request, notify, stray, close };
}

const REPO = {
    'lib/math.js': `/** Adds two numbers. */\nfunction add(a, b) { return a + b; }\nfunction twice(x) { return add(x, x); }\nmodule.exports = { add, twice };\n`,
    'lib/app.js': `const { twice } = require('./math');\nfunction main() { return twice(21); }\nmain();\n`,
};

let root, srv;
test.before(() => { root = makeRepo(REPO); srv = startServer(root); });
test.after(async () => { await srv.close(); rmrf(root); });

test('handshake negotiates a supported version and carries instructions', async () => {
    const r = await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(r.result.protocolVersion, '2025-06-18');
    assert.ok(r.result.capabilities.tools);
    assert.ok(r.result.instructions.length > 100 && r.result.instructions.length <= 2048);
    srv.notify('notifications/initialized');
    const unknownVersion = await srv.request('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
    assert.equal(unknownVersion.result.protocolVersion, '2025-11-25');
});

test('tools/list exposes the read-only tools and the one that edits, with short descriptions', async () => {
    const r = await srv.request('tools/list', {});
    const names = r.result.tools.map(t => t.name);
    assert.deepEqual(names, ['explore', 'search_code', 'search_text', 'read_code', 'find_references', 'call_graph', 'change_impact', 'check_changes', 'outline', 'rename_symbol']);
    // loaded up front by clients that defer MCP tools: the call that opens a task, and exact uses
    assert.deepEqual(r.result.tools.filter(t => t._meta?.['anthropic/alwaysLoad']).map(t => t.name), ['find_references']);
    for (const t of r.result.tools) {
        // a client asks before it runs a tool that is not read-only: only the rename is declared so
        assert.equal(t.annotations.readOnlyHint, t.name !== 'rename_symbol', t.name);
        assert.equal(t.annotations.destructiveHint, t.name === 'rename_symbol', t.name);
        assert.ok(t.description.length <= 2048, t.name);
        assert.equal(t.inputSchema.type, 'object');
    }
});

test('stateless 2026-07-28 discovery and per-request version checks', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const d = await srv.request('server/discover', { _meta: meta });
    assert.ok(d.result.supportedVersions.includes('2026-07-28'));
    assert.ok(d.result.instructions);
    assert.equal(typeof d.result.ttlMs, 'number');
    const l = await srv.request('tools/list', { _meta: meta });
    assert.equal(l.result.cacheScope, 'private');
    // results of that version say they are complete; Claude Code ignores tools listed without it
    assert.equal(d.result.resultType, 'complete');
    assert.equal(l.result.resultType, 'complete');
    const c = await srv.request('tools/call', { _meta: meta, name: 'find_references', arguments: { symbol: 'add' } });
    assert.equal(c.result.resultType, 'complete');
    // the handshake generation is unchanged
    const h = await srv.request('tools/list', {});
    assert.equal(h.result.resultType, undefined);
    const bad = await srv.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } });
    assert.equal(bad.error.code, -32022);
    assert.deepEqual(bad.error.data.requested, '2030-01-01');
});

test('tools/call returns text results and reports errors in-band', async () => {
    const refs = await srv.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
    const text = refs.result.content[0].text;
    assert.match(text, /References to add \(function\) lib\/math\.js:2/);
    assert.match(text, /lib\/math\.js[\s\S]*3\s+call\s+in twice/);
    const cg = await srv.request('tools/call', { name: 'call_graph', arguments: { symbol: 'twice', direction: 'callers' } });
    assert.match(cg.result.content[0].text, /← main {2}lib\/app\.js:2/);
    const missing = await srv.request('tools/call', { name: 'get_symbol', arguments: {} });
    assert.equal(missing.result.isError, true);
    const unknown = await srv.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknown.error.code, -32602);
    const nf = await srv.request('tools/call', { name: 'get_symbol', arguments: { symbol: 'doesNotExist' } });
    assert.match(nf.result.content[0].text, /No symbol named "doesNotExist"/);
    // read_code: a definition and a range in one call, each with where the names it uses are defined
    const rd = await srv.request('tools/call', { name: 'read_code', arguments: { targets: ['twice', 'lib/app.js:2-2'] } });
    const rt = rd.result.content[0].text;
    assert.match(rt, /twice — function/);
    assert.match(rt, /Defined elsewhere \(used above\):\n {2}add {2}lib\/math\.js:2 {2}function add\(a, b\) — Adds two numbers\./);
    assert.match(rt, /lib\/app\.js:2-2 — in main/);
    assert.doesNotMatch(rt.slice(rt.indexOf('lib/app.js:2-2')), /Defined elsewhere/, 'twice was read above in the same answer');
    const range = await srv.request('tools/call', { name: 'read_code', arguments: { targets: ['lib/app.js:2-2'] } });
    assert.match(range.result.content[0].text, /twice {2}lib\/math\.js:3 {2}function twice\(x\)/);
});

test('unknown methods yield JSON-RPC errors and nothing else is written to stdout', async () => {
    const r = await srv.request('does/not/exist', {});
    assert.equal(r.error.code, -32601);
    const p = await srv.request('ping', {});
    assert.deepEqual(p.result, {});
    assert.deepEqual(srv.stray, []);
});

const RENAME_REPO = {
    'src/cart.ts': `export class Cart {\n  total(): number { return 0; }\n}\n`,
    'src/checkout.ts': `import { Cart } from './cart';\nexport function checkout(c: Cart) { return c.total(); }\n`,
    'src/other.ts': `export class Invoice {\n  total(): number { return 1; }\n}\nexport class Bill {}\nexport const due = (i: Invoice) => i.total();\n`,
};
const text = (r) => r.result.content[0].text;

test('rename_symbol lists the edits, and writes them only when asked to apply', async () => {
    const dir = makeRepo(RENAME_REPO);
    const s = startServer(dir);
    const read = (rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
    try {
        await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const listed = text(await s.request('tools/call', { name: 'rename_symbol', arguments: { symbol: 'Cart.total', new_name: 'sum' } }));
        assert.match(listed, /Rename Cart\.total → sum: 2 edits in 2 files, not written \(call rename_symbol again with apply: true to write them\)/, listed);
        assert.equal(read('src/cart.ts'), RENAME_REPO['src/cart.ts']);
        assert.equal(read('src/checkout.ts'), RENAME_REPO['src/checkout.ts']);
        // only the boolean asks for the edits to be written: the string a careless client sends does not
        for (const apply of ['false', 'true', 1]) {
            const unsure = text(await s.request('tools/call', { name: 'rename_symbol', arguments: { symbol: 'Cart.total', new_name: 'sum', apply } }));
            assert.match(unsure, /not written/, unsure);
            assert.equal(read('src/cart.ts'), RENAME_REPO['src/cart.ts']);
        }
        const done = text(await s.request('tools/call', { name: 'rename_symbol', arguments: { symbol: 'Cart.total', new_name: 'sum', apply: true } }));
        assert.match(done, /Renamed Cart\.total → sum: 2 edits written in 2 files\./, done);
        assert.match(read('src/cart.ts'), /sum\(\): number/);
        assert.match(read('src/checkout.ts'), /return c\.sum\(\);/);
        // the method of the same name on another class is not this one
        assert.equal(read('src/other.ts'), RENAME_REPO['src/other.ts']);
        // the next answer comes from the index of the files as written
        const refs = text(await s.request('tools/call', { name: 'find_references', arguments: { symbol: 'Cart.sum' } }));
        assert.match(refs, /src\/checkout\.ts[\s\S]*2\s+call\s+in checkout/, refs);
        // a name that is taken is refused, and nothing is written
        const taken = text(await s.request('tools/call', { name: 'rename_symbol', arguments: { symbol: 'Invoice', new_name: 'Bill', apply: true } }));
        assert.match(taken, /Not renamed: Bill is already taken/, taken);
        assert.equal(read('src/other.ts'), RENAME_REPO['src/other.ts']);
        const missing = await s.request('tools/call', { name: 'rename_symbol', arguments: { symbol: 'Cart.sum' } });
        assert.equal(missing.result.isError, true);
        assert.deepEqual(s.stray, []);
    } finally { await s.close(); rmrf(dir); }
});

test('a server started read-only lists the edits of a rename and writes none', async () => {
    const dir = makeRepo(RENAME_REPO);
    const s = startServer(dir, ['--read-only']);
    try {
        await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const tool = (await s.request('tools/list', {})).result.tools.find(t => t.name === 'rename_symbol');
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
        assert.deepEqual(Object.keys(tool.inputSchema.properties), ['symbol', 'new_name', 'min_confidence']);
        assert.match(tool.description, /without writing them \(this server is read-only\)/);
        const out = text(await s.request('tools/call', { name: 'rename_symbol', arguments: { symbol: 'Cart.total', new_name: 'sum', apply: true } }));
        assert.match(out, /2 edits in 2 files, not written \(this server is read-only, so nothing was written\)/, out);
        for (const [rel, src] of Object.entries(RENAME_REPO)) assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), src);
    } finally { await s.close(); rmrf(dir); }
});

test('a list longer than a call takes is cut, and the answer says so; a call in flight when the client closes is answered', async () => {
    const root = makeRepo(REPO), s = startServer(root);
    try {
        await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const r = await s.request('tools/call', { name: 'change_impact', arguments: { symbols: [...Array(150)].map((_, i) => (i ? `n${i}` : 'add')) } });
        assert.match(r.result.content[0].text, /only the first \d+ of the 150 symbols were looked at/);
        const last = s.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
        s.child.stdin.end();
        assert.match((await last).result.content[0].text, /References to add/);
        await new Promise((resolve) => { if (s.child.exitCode != null) resolve(); else s.child.once('exit', resolve); });
    } finally { s.child.kill(); rmrf(root); }
});

test('the handshake is answered while another process holds the index, and the tools wait for it', async () => {
    const dir = makeRepo(REPO);
    assert.equal(spawnSync(process.execPath, [BIN, 'index', '--repo', dir]).status, 0);
    // another session's server writing the index: before, opening it held the handshake and then
    // killed the server with "database is locked"
    const other = new DatabaseSync(indexFile(dir));
    other.exec("BEGIN IMMEDIATE; INSERT OR REPLACE INTO meta(key, value) VALUES ('held', '1')");
    const s = startServer(dir);
    try {
        const t0 = Date.now();
        const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.ok(init.result.capabilities.tools);
        assert.ok((await s.request('tools/list', {})).result.tools.length > 0);
        assert.ok(Date.now() - t0 < 3000, `handshake took ${Date.now() - t0} ms`);
        const call = s.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
        setTimeout(() => { other.exec('COMMIT'); other.close(); }, 500);
        const out = text(await call);
        assert.match(out, /lib\/math\.js/, out);
        assert.deepEqual(s.stray, []);
    } finally { if (other.isOpen) other.close(); await s.close(); rmrf(dir); }
});

test('a call made while another process writes the index is not answered from before the last edits', async () => {
    const dir = makeRepo(REPO);
    assert.equal(spawnSync(process.execPath, [BIN, 'index', '--repo', dir]).status, 0);
    const s = startServer(dir);
    let other = null;
    try {
        await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const refs = () => s.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
        assert.doesNotMatch(text(await refs()), /late\.js/);
        other = new DatabaseSync(indexFile(dir));
        other.exec("BEGIN IMMEDIATE; INSERT OR REPLACE INTO meta(key, value) VALUES ('held', '1')");
        writeFile(dir, 'src/late.js', "import { add } from '../lib/math.js';\nexport const twice = (x) => add(x, x);\n");
        // "Complete: every call is bound" without the call just written would be a false answer
        const held = await refs();
        assert.equal(held.result.isError, true, text(held));
        assert.match(text(held), /another process is writing the index.*try again/s);
        assert.doesNotMatch(text(held), /Complete/);
        other.exec('ROLLBACK'); other.close();
        assert.match(text(await refs()), /src\/late\.js/);
    } finally { if (other?.isOpen) other.close(); await s.close(); rmrf(dir); }
});

test('an index that could not be opened before the first call is opened by it; calls made together are all told why it cannot', async () => {
    const dir = makeRepo(REPO);
    const blocker = path.join(dir, '.graph-indexer');   // a file where the index's folder goes
    fs.writeFileSync(blocker, '');
    const s = startServer(dir);
    try {
        await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const refs = () => s.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
        for (const r of await Promise.all([refs(), refs(), refs()])) {
            assert.equal(r.result.isError, true);
            assert.match(text(r), /could not be opened/);
        }
        fs.rmSync(blocker);
        const out = await refs();
        assert.ok(!out.result.isError, text(out));
        assert.match(text(out), /lib\/math\.js/);
    } finally { await s.close(); rmrf(dir); }

    // the opening that fails is the one started by itself, before any call
    const later = makeRepo(REPO);
    const file = path.join(later, '.graph-indexer');
    fs.writeFileSync(file, '');
    const t = startServer(later);
    try {
        let log = '';
        const failed = new Promise((resolve) => t.child.stderr.on('data', (d) => { log += d; if (/opening the index failed/.test(log)) resolve(); }));
        await t.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        await failed;
        fs.rmSync(file);
        const out = await t.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
        assert.ok(!out.result.isError, text(out));
        assert.match(text(out), /lib\/math\.js/);
    } finally { await t.close(); rmrf(later); }
});

test('started with --workspace in a folder of projects, it serves each checkout, named by `repo`', async () => {
    // a task's clones and a workspace's links: before, outside a checkout there was nothing to serve
    const ws = makeRepo({ 'notes.md': '# task\n' }, { git: false });
    const linked = makeRepo(REPO);
    const clone = makeRepo({ 'src/geo.py': 'def area(w, h):\n    return w * h\n\ndef square(s):\n    return area(s, s)\n' });
    fs.mkdirSync(path.join(ws, 'clones'));
    fs.renameSync(clone, path.join(ws, 'clones', 'geo'));
    const links = process.platform !== 'win32';
    if (links) fs.symlinkSync(linked, path.join(ws, 'math'), 'dir');
    const s = startServer(null, ['--workspace'], ws);
    try {
        const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.match(init.result.instructions, /^Every tool takes `repo`/);
        assert.match(init.result.instructions, /clones\/geo/);
        assert.ok(init.result.instructions.length <= 2048);
        const names = links ? ['clones/geo', 'math'] : ['clones/geo'];
        const refsTool = (await s.request('tools/list', {})).result.tools.find(t => t.name === 'find_references');
        // the checkouts are listed in the instructions, not in each tool
        assert.equal(refsTool.inputSchema.properties.repo.type, 'string');
        assert.equal(refsTool.inputSchema.properties.repo.enum, undefined);
        assert.deepEqual(refsTool.inputSchema.required, ['repo', 'symbol']);
        assert.match(init.result.instructions, new RegExp(`\\(${names.length}\\): ${names.join(', ')}\\.\n`));
        const geo = text(await s.request('tools/call', { name: 'find_references', arguments: { repo: 'clones/geo', symbol: 'area' } }));
        assert.match(geo, /src\/geo\.py[\s\S]*in square/, geo);
        if (links) {
            const math = text(await s.request('tools/call', { name: 'find_references', arguments: { repo: 'math', symbol: 'add' } }));
            assert.match(math, /lib\/math\.js/, math);
            // the checkout keeps its own index, the one its own sessions use
            assert.ok(fs.existsSync(indexFile(linked)));
        }
        const none = await s.request('tools/call', { name: 'find_references', arguments: { symbol: 'add' } });
        assert.equal(none.result.isError, true);
        assert.match(text(none), /Missing required argument\(s\): repo\. The checkouts in this folder: clones\/geo/);
        const wrong = await s.request('tools/call', { name: 'find_references', arguments: { repo: 'geo', symbol: 'add' } });
        assert.equal(wrong.result.isError, true);
        assert.match(text(wrong), /No checkout named "geo" here\. The checkouts in this folder: clones\/geo/);
        // the folder answers `ping`, so the search hook can tell that graph-indexer serves it
        let pong = null;
        for (let i = 0; i < 50 && !pong; i++) {
            pong = await askResident(ws, { op: 'ping', any: true }, { version: 'test' });
            if (!pong) await new Promise((r) => setTimeout(r, 100));
        }
        if (process.platform !== 'win32') assert.equal(pong?.pid, s.child.pid);
        assert.deepEqual(s.stray, []);
    } finally { await s.close(); rmrf(ws); rmrf(linked); }
});

test('--workspace: tools/list is the same size with 300 checkouts as with one; the instructions and a call without `repo` name them', async () => {
    const folder = (n) => {
        const ws = makeRepo({}, { git: false });
        for (let i = 0; i < n; i++) fs.mkdirSync(path.join(ws, `client-${i % 20}`, `project-${String(i).padStart(3, '0')}`, '.git'), { recursive: true });
        return ws;
    };
    const listed = async (ws) => {
        const s = startServer(null, ['--workspace'], ws);
        try {
            const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
            const tools = JSON.stringify((await s.request('tools/list', {})).result.tools);
            const none = text(await s.request('tools/call', { name: 'outline', arguments: {} }));
            return { instructions: init.result.instructions, tools, none };
        } finally { await s.close(); rmrf(ws); }
    };
    const one = await listed(folder(1)), many = await listed(folder(300));
    // before, every tool carried an enum of the checkouts: about 53,000 characters with 300 short names, 122,000 with longer ones
    assert.equal(many.tools, one.tools);
    assert.ok(many.tools.length < 13_000, String(many.tools.length));
    assert.ok(many.instructions.length <= 2048);
    assert.match(many.instructions, /^Every tool takes `repo`: the checkout to ask, by its folder here \(300\): client-0\/project-000, /);
    assert.match(many.instructions, /, … \(a call without `repo` lists all 300\)\.\n/);
    const all = many.none.match(/The checkouts in this folder: (.*)\.$/)?.[1].split(', ');
    assert.equal(all?.length, 300, many.none);
    assert.ok(all.includes('client-19/project-299'));
    assert.doesNotMatch(many.none + many.instructions, /holds more/, 'exactly 300: none left out');
});

test('--workspace: a link to the home directory is not served, even when it is a git repository', { skip: process.platform === 'win32' && 'links need privileges on Windows' }, async () => {
    const home = makeRepo({ 'secret.js': 'export function diary() {}\n' });
    const ws = makeRepo({}, { git: false });
    const app = makeRepo({ 'src/app.js': 'export function main() {}\n' });
    fs.symlinkSync(home, path.join(ws, 'home'), 'dir');
    fs.symlinkSync(app, path.join(ws, 'app'), 'dir');
    const s = startServer(null, ['--workspace'], ws, { HOME: home, USERPROFILE: home });
    let log = '';
    s.child.stderr.on('data', (d) => { log += d; });
    try {
        const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.match(init.result.instructions, /by its folder here \(1\): app\.\n/);
        const out = await s.request('tools/call', { name: 'find_references', arguments: { repo: 'home', symbol: 'diary' } });
        assert.equal(out.result.isError, true);
        assert.match(text(out), /No checkout named "home" here\. The checkouts in this folder: app\./);
        assert.match(text(await s.request('tools/call', { name: 'find_references', arguments: { repo: 'app', symbol: 'main' } })), /src\/app\.js/);
        assert.match(log, /home is the home directory or above it: not served/);
        assert.equal(fs.existsSync(path.join(home, '.graph-indexer')), false);
    } finally { await s.close(); rmrf(ws); rmrf(home); rmrf(app); }
});

test('--workspace: with more checkouts than it serves, the instructions, the error and the log say so', async () => {
    const ws = makeRepo({}, { git: false });
    for (let i = 0; i < 305; i++) fs.mkdirSync(path.join(ws, `p${String(i).padStart(3, '0')}`, '.git'), { recursive: true });
    const s = startServer(null, ['--workspace'], ws);
    let log = '';
    s.child.stderr.on('data', (d) => { log += d; });
    try {
        const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.match(init.result.instructions, /^Every tool takes `repo`: the checkout to ask, by its folder here \(the first 300 in name order; the folder holds more, which are not served\): p000, p001, /);
        assert.match(init.result.instructions, /, … \(a call without `repo` lists all 300\)\.\n/);
        assert.ok(init.result.instructions.length <= 2048);
        const none = text(await s.request('tools/call', { name: 'outline', arguments: {} }));
        assert.match(none, /^Missing required argument\(s\): repo\. The first 300 checkouts in this folder, in name order: p000, .*, p299\. It holds more, which are not served\.$/);
        assert.doesNotMatch(none, /p300/);
        // one it does not serve is not said not to be there
        const left = text(await s.request('tools/call', { name: 'outline', arguments: { repo: 'p304' } }));
        assert.match(left, /^No checkout named "p304" among the first 300 in this folder; it holds more, which are not served, and "p304" may be one of them\. The first 300 checkouts/);
        assert.match(log, /more than 300 checkouts in this folder: only the first 300, in name order, are served/);
    } finally { await s.close(); rmrf(ws); }
});

test('--workspace: a checkout cloned after the start is found when a call names it; a link to the home directory made since is not', async () => {
    const ws = makeRepo({}, { git: false }), home = makeRepo({ 'secret.js': 'export function diary() {}\n' });
    fs.renameSync(makeRepo({ 'src/one.js': 'export function first() {}\n' }), path.join(ws, 'one'));
    const links = process.platform !== 'win32';
    const s = startServer(null, ['--workspace'], ws, { HOME: home, USERPROFILE: home });
    let log = '';
    s.child.stderr.on('data', (d) => { log += d; });
    try {
        const init = await s.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.match(init.result.instructions, /by its folder here \(1\): one\.\n/);
        fs.renameSync(makeRepo({ 'src/two.js': 'export function second() {}\nsecond();\n' }), path.join(ws, 'two'));
        if (links) fs.symlinkSync(home, path.join(ws, 'home'), 'dir');
        const two = await s.request('tools/call', { name: 'find_references', arguments: { repo: 'two', symbol: 'second' } });
        assert.ok(!two.result.isError, text(two));
        assert.match(text(two), /src\/two\.js/);
        const out = await s.request('tools/call', { name: 'find_references', arguments: { repo: 'home', symbol: 'diary' } });
        assert.equal(out.result.isError, true);
        assert.match(text(out), /^No checkout named "home" here\. The checkouts in this folder: one, two\.$/);
        if (links) assert.match(log, /home is the home directory or above it: not served/);
        assert.equal(fs.existsSync(path.join(home, '.graph-indexer')), false);
    } finally { await s.close(); rmrf(ws); rmrf(home); }
});

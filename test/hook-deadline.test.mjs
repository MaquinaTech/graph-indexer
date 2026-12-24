/**
 * An update stopped half way, and one a hook leaves at its deadline, end with the index a fresh
 * build of the same tree would give (runHook in src/cli/hook.mjs, resolve_pending in
 * src/index/indexer.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { dump, compare, divergent } from '../bench/eval-incremental.mjs';
import { hookDeadline, gitBudget, residentWait } from '../src/cli/hook.mjs';
import { indexFile } from '../src/index/fingerprint.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'graph-indexer.mjs');
const LOCAL = { ...process.env, GRAPH_INDEXER_RESIDENT: '0', CLAUDE_CODE_ENTRYPOINT: 'cli' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const FILES = {
    'src/a.ts': 'export function load(id: number) { return id; }\nexport class Repo {\n  get(id: number) { return load(id); }\n}\n',
    'src/b.ts': "import { load, Repo } from './a';\nexport function run() { return new Repo().get(load(1)); }\n",
    'src/c.ts': 'export const c = 1;\n',
};

/** Edits that reach other files' references: a rename, a new caller, a deleted file. */
function edit(root) {
    writeFile(root, 'src/a.ts', 'export function fetchOne(id: number) { return id; }\nexport class Repo {\n  get(id: number) { return fetchOne(id); }\n}\n');
    writeFile(root, 'src/d.ts', "import { fetchOne, Repo } from './a';\nexport function more() { return new Repo().get(fetchOne(2)); }\n");
    fs.rmSync(path.join(root, 'src/c.ts'));
}

/**
 * Update the index of `root` in `db` in another process, and kill it (SIGKILL) once the first
 * parsed files are written, before their references are resolved: what a deadline's kill did.
 */
function killMidway(root, db) {
    const src = (f) => JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', f)).href);
    const script = `import { Store } from ${src('store/db.mjs')};
import { Indexer } from ${src('index/indexer.mjs')};
const store = new Store(process.argv[1]);
await new Indexer({ root: process.argv[2], store }).sync({ onProgress: () => process.kill(process.pid, 'SIGKILL') });
process.exit(3); // not killed: the test would prove nothing`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, db, root], { encoding: 'utf8' });
    assert.notEqual(r.status, 3, 'the update was not stopped');
}

function freshDump(root, dir) {
    const db = path.join(dir, 'fresh.db');
    const store = new Store(db);
    return new Indexer({ root, store }).sync().then(() => { const d = dump(store); store.close(); return d; });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

test('an update killed half way is finished by the next one, as a fresh build', async () => {
    const root = makeRepo(FILES, { git: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-kill-'));
    const db = path.join(dir, 'index.db');
    try {
        let store = new Store(db);
        await new Indexer({ root, store }).sync();
        store.close();
        edit(root);
        killMidway(root, db);
        store = new Store(db);
        try {
            assert.equal(store.getMeta('resolve_pending'), '1');
            const fresh = await freshDump(root, dir);
            assert.ok(divergent(compare(dump(store), fresh)) > 0, 'stopped after its references were resolved');
            await new Indexer({ root, store }).sync();
            assert.equal(divergent(compare(dump(store), fresh)), 0);
            assert.equal(store.getMeta('resolve_pending'), '0');
        } finally { store.close(); }
    } finally { rmrf(root); rmrf(dir); }
});

test('a hook past its deadline returns, its child finishes the update, and the next call waits for it', async () => {
    const root = makeRepo(FILES);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-kill-'));
    const db = indexFile(root);
    let pid = null;
    try {
        let store = new Store(db);
        await new Indexer({ root, store }).sync();
        store.close();
        edit(root);
        killMidway(root, db); // the whole repository is to be resolved again at the next open
        // another process holds the index, so the hook's child waits on SQLite (up to 5 s) and the
        // 3 s deadline comes first
        const { DatabaseSync } = await import('node:sqlite');
        const lock = new DatabaseSync(db);
        lock.exec('BEGIN EXCLUSIVE');
        const payload = JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'Who calls `fetchOne`?' });
        const hook = () => {
            const t0 = Date.now();
            const r = spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: payload, encoding: 'utf8', env: LOCAL });
            return { ...r, ms: Date.now() - t0 };
        };
        // what the next call says is checked, so it has a deadline a loaded machine does not reach:
        // its wait, and then its own child's open and lookup, may take more than 3 s while the
        // whole suite runs
        const hookLater = () => new Promise((resolve) => {
            const t0 = Date.now();
            const c = spawn(process.execPath, [BIN, 'hook', 'prompt'], { env: { ...LOCAL, GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' } });
            let stdout = '';
            c.stdout.setEncoding('utf8');
            c.stdout.on('data', (d) => { stdout += d; });
            c.on('close', (status) => resolve({ status, stdout, ms: Date.now() - t0 }));
            c.stdin.end(payload);
        });
        let locked = true;
        const unlock = () => { if (locked) { locked = false; lock.exec('ROLLBACK'); lock.close(); } };
        const mark = path.join(root, '.graph-indexer', 'hook-child.pid');
        try {
            const first = hook();
            assert.equal(first.status, 0);
            assert.equal(first.stdout, '');
            assert.ok(first.ms < 4500, `returned in ${first.ms} ms, past the 3 s deadline`);
            pid = Number(fs.readFileSync(mark, 'utf8'));
            assert.ok(alive(pid), 'the child was stopped at the deadline');
            // a call while it finishes waits for it instead of starting a second update (the lock
            // is let go well within SQLite's 5 s busy timeout, which the child waits on), and
            // answers from the index it brought up to date
            const second = hookLater();
            setTimeout(unlock, 300);
            const r = await second;
            assert.equal(r.status, 0);
            assert.match(r.stdout, /References to fetchOne/, `nothing after ${r.ms} ms`);
            assert.ok(!alive(pid), 'it answered before the child finished');
        } finally { unlock(); }
        for (let i = 0; i < 300 && alive(pid); i++) await sleep(100);
        assert.ok(!alive(pid), 'the child did not finish in 30 s');
        assert.ok(!fs.existsSync(path.join(root, '.graph-indexer', 'hook-child.pid')), 'the child left its mark behind');
        store = new Store(db);
        try {
            assert.equal(store.getMeta('resolve_pending'), '0');
            assert.equal(divergent(compare(dump(store), await freshDump(root, dir))), 0);
        } finally { store.close(); }
    } finally {
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
        rmrf(root); rmrf(dir);
    }
});

test('a mark is trusted only while its pid runs a hook\'s child, and for minutes at most', async () => {
    const root = makeRepo(FILES);
    const mark = path.join(root, '.graph-indexer', 'hook-child.pid');
    // a live process that is not a hook's child: a pid the system gave to something else
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    const hook = () => {
        const t0 = Date.now();
        // a deadline a loaded machine does not reach: a mark wrongly trusted would be waited on instead
        const r = spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'Who calls `load`?' }), encoding: 'utf8', env: { ...LOCAL, GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' } });
        return { ...r, ms: Date.now() - t0 };
    };
    try {
        const store = new Store(indexFile(root));
        await new Indexer({ root, store }).sync();
        store.close();
        const marked = (pid, ageMs = 0) => {
            fs.writeFileSync(mark, String(pid));
            const t = new Date(Date.now() - ageMs);
            fs.utimesSync(mark, t, t);
        };
        const answers = (why) => {
            const r = hook();
            assert.match(r.stdout, /References to load/, why);
            assert.ok(!fs.existsSync(mark), `${why}: the mark was kept`);
        };
        // Windows has no cheap way to read a process's command line: there only the window holds
        if (process.platform !== 'win32') { marked(other.pid); answers('a reused pid'); }
        marked(other.pid, 3 * 60_000);
        answers('a mark older than the window');
        for (const pid of ['0', '', 'x']) { marked(pid); answers(`a mark of "${pid}"`); }
    } finally {
        other.kill();
        await new Promise(r => (other.exitCode !== null ? r() : other.once('exit', r)));
        rmrf(root);
    }
});

test('a mark is trusted for as long as its child runs where its command line can be read', { skip: process.platform === 'win32' }, async () => {
    const root = makeRepo(FILES);
    const mark = path.join(root, '.graph-indexer', 'hook-child.pid');
    // a live process that runs hook-local.mjs, as a child that has been updating a large index for minutes
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'hook-local.mjs'], { stdio: 'ignore' });
    const hook = (deadline) => spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'Who calls `load`?' }), encoding: 'utf8', env: { ...LOCAL, GRAPH_INDEXER_HOOK_DEADLINE_MS: deadline } });
    try {
        const store = new Store(indexFile(root));
        await new Indexer({ root, store }).sync();
        store.close();
        fs.writeFileSync(mark, String(child.pid));
        const t = new Date(Date.now() - 121_000);
        fs.utimesSync(mark, t, t);
        // the hook waits for it until its deadline, and neither takes its mark down nor starts a second update
        const r = hook('1500');
        assert.equal(r.status, 0);
        assert.equal(r.stdout, '', 'it answered next to a child still at work');
        assert.equal(fs.readFileSync(mark, 'utf8'), String(child.pid), 'the mark of a live child was taken down');
        child.kill();
        await new Promise(r => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
        assert.match(hook('60000').stdout, /References to load/, 'once it is gone');
        assert.ok(!fs.existsSync(mark));
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        rmrf(root);
    }
});

test('GRAPH_INDEXER_HOOK_DEADLINE_MS sets every hook\'s deadline', () => {
    assert.equal(hookDeadline('prompt', {}), 3000);
    assert.equal(hookDeadline('post-tool', {}), 4000);
    assert.equal(hookDeadline('prompt', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '8000' }), 8000);
    assert.equal(hookDeadline('post-tool', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '8000' }), 8000);
    for (const v of ['', '0', '-1', '2.5', 'x']) assert.equal(hookDeadline('post-tool', { GRAPH_INDEXER_HOOK_DEADLINE_MS: v }), 4000, v);
    // past 2^31 - 1 ms setTimeout fires at once, and every hook would say nothing
    assert.equal(hookDeadline('prompt', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '3000000000' }), 2 ** 31 - 1);
    assert.equal(gitBudget({ GRAPH_INDEXER_HOOK_DEADLINE_MS: '3000000000' }), 2 ** 31 - 1 - 1000);
});

test('GRAPH_INDEXER_HOOK_DEADLINE_MS gives the wait for a resident the same margins before it', () => {
    assert.equal(residentWait('stop', {}), 2800);
    assert.equal(residentWait('prompt', {}), 2000);
    assert.equal(residentWait('post-tool', {}), 2000);
    assert.equal(residentWait('stop', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' }), 59800);
    assert.equal(residentWait('prompt', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' }), 59000);
    assert.equal(residentWait('post-tool', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' }), 58000);
    assert.equal(residentWait('stop', { GRAPH_INDEXER_HOOK_DEADLINE_MS: '1000' }), 2800, 'never less than without it');
});

test('GRAPH_INDEXER_HOOK_DEADLINE_MS gives git more time too, never less than the 2 s it has without it', () => {
    assert.equal(gitBudget({}), 2000);
    assert.equal(gitBudget({ GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' }), 59000);
    assert.equal(gitBudget({ GRAPH_INDEXER_HOOK_DEADLINE_MS: '8000' }), 7000);
    assert.equal(gitBudget({ GRAPH_INDEXER_HOOK_DEADLINE_MS: '1500' }), 2000);
    for (const v of ['', '0', '-1', '2.5', 'x']) assert.equal(gitBudget({ GRAPH_INDEXER_HOOK_DEADLINE_MS: v }), 2000, v);
});

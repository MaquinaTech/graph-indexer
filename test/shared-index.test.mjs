/**
 * One index, several processes: an MCP server, the hooks of a session, a command in a terminal. Each opens the same file, and
 * what one is doing must never leave another with an index that is wrong, that cannot be opened, or that takes longer to answer
 * than whoever asked will wait.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeRepo, writeFile, rmrf, commitAll } from './helpers.mjs';
import { Store, SCHEMA_VERSION } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { syncHistory } from '../src/index/history.mjs';
import { CodeIntel } from '../src/query/intel.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '../bin/graph-indexer.mjs');
const src = (rel) => pathToFileURL(path.join(here, '../src', rel)).href;
const unix = process.platform === 'win32' ? { skip: 'uses a shell script or a named pipe' } : {};
const dbOf = (root) => path.join(root, '.graph-indexer', 'index.db');
const realGit = process.platform === 'win32' ? 'git' : execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
/** A folder with a `git` that runs `before` (shell) and then the real one; the PATH that finds it first. */
function shim(root, before) {
    const dir = path.join(root, '..', path.basename(root) + '-bin');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${before}\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    return { dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` };
}

test('a commit whose history takes long to read does not silence the hooks', unix, async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export function f(a: number) { return a; }\n', 'src/b.ts': "import { f } from './a';\nexport const x = f(1);\n" });
    const slow = shim(root, 'case " $* " in *" log "*) sleep 8;; esac');
    t.after(() => { rmrf(root); rmrf(slow.dir); });
    spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0' } });
    execFileSync('git', ['-C', root, 'commit', '-q', '--allow-empty', '-m', 'moves HEAD']);
    writeFile(root, 'src/a.ts', 'export function f(a: number, b: number) { return a + b; }\n');
    const r = spawnSync(process.execPath, [BIN, 'hook', 'post-tool'], {
        input: JSON.stringify({ session_id: 's', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/a.ts') } }),
        env: { ...process.env, PATH: slow.PATH, GRAPH_INDEXER_RESIDENT: '0', CLAUDE_PROJECT_DIR: '' }, encoding: 'utf8',
    });
    assert.match(r.stdout, /f now takes 2 argument/, `nothing said: ${r.stderr}`);
});

test('a process that stays answers first and reads the history after', unix, async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export function f(a: number) { return a; }\n' });
    t.after(() => rmrf(root));
    const intel = new CodeIntel({ root, watch: true });
    t.after(() => intel.close());
    let walked = 0;
    await intel.open();
    assert.equal(intel.store.getMeta('hist_head'), null, 'the first answer did not wait for the history');
    while (!intel.store.getMeta('hist_head') && walked++ < 200) await new Promise(r => setTimeout(r, 25));
    assert.ok(intel.store.getMeta('hist_head'), 'the history was read afterwards');
});

test('two updates at once: neither leaves uses bound to what the other replaced', unix, async (t) => {
    const files = {
        'src/a.ts': 'export function load(n: number) { return n; }\n',
        'src/b.ts': "import { load, fetchOne } from './a';\nexport const x = load(1);\nexport const y = fetchOne(2);\n",
        'src/c.ts': 'export const c = 1;\n',
    };
    const root = makeRepo(files);
    const other = path.join(root, '..', path.basename(root) + '-other.mjs');
    // another process that does not wait for its turn, and dies with its files written and nothing resolved
    fs.writeFileSync(other, `import { Store } from '${src('store/db.mjs')}'; import { Indexer } from '${src('index/indexer.mjs')}';
const store = new Store(${JSON.stringify(dbOf(root))}); store.lockUpdate = async () => () => {};
await new Indexer({ root: ${JSON.stringify(root)}, store, history: false }).sync({ onProgress: () => process.kill(process.pid, 'SIGKILL') });\n`);
    const flag = path.join(root, '..', path.basename(root) + '-ran');
    const s = shim(root, `case " $* " in *" --others "*) if [ ! -e '${flag}' ]; then touch '${flag}'; '${process.execPath}' '${other}'; echo 'export const c = 333;' > '${root}/src/c.ts'; fi;; esac`);
    t.after(() => { rmrf(root); rmrf(s.dir); rmrf(other); rmrf(flag); });
    fs.writeFileSync(flag, '');
    const run = () => spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: { ...process.env, PATH: s.PATH, GRAPH_INDEXER_RESIDENT: '0' }, encoding: 'utf8' });
    run();
    writeFile(root, 'src/a.ts', 'export function fetchOne(n: number) { return n; }\n');
    fs.rmSync(flag);
    run();  // while this one lists the files the other one runs, and dies; and then a third file changes
    assert.ok(fs.existsSync(flag), 'the other process ran');
    run();
    const store = new Store(dbOf(root));
    t.after(() => store.close());
    assert.deepEqual(store.all('SELECT r.name, s.qname AS to_ FROM refs r LEFT JOIN symbols s ON s.id = r.dst_id WHERE r.dst_id IS NOT NULL AND s.id IS NULL').map(r => ({ ...r })), [], 'bound to a definition that is gone');
    assert.equal(store.get("SELECT count(*) AS n FROM refs r JOIN symbols s ON s.id = r.dst_id WHERE s.qname = 'fetchOne' AND r.kind = 'call'").n, 1);
    assert.equal(store.getMeta('resolve_pending'), '0');
});

test('updates take turns, and one whose process died does not hold up the next', async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export const a = 1;\n' });
    t.after(() => rmrf(root));
    const [one, two] = [new Store(dbOf(root)), new Store(dbOf(root))];
    t.after(() => { one.close(); two.close(); });
    const free = await one.lockUpdate();
    let got = false;
    const waiting = two.lockUpdate().then((f) => { got = true; return f; });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(got, false, 'the second waits');
    free();
    (await waiting)();
    // held by a process that is killed
    const child = spawn(process.execPath, ['--input-type=module', '-e', `import { Store } from '${src('store/db.mjs')}';
const s = new Store(${JSON.stringify(dbOf(root))}); await s.lockUpdate(); console.log('held'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise(r => child.stdout.once('data', r));
    const t0 = Date.now();
    setTimeout(() => child.kill('SIGKILL'), 200);
    (await one.lockUpdate())();
    assert.ok(Date.now() - t0 >= 150 && Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('several processes that find an index of another version: each opens the new one', async (t) => {
    for (let round = 0; round < 3; round++) {
        const root = makeRepo({ 'src/a.ts': 'export function f() {}\n', 'src/b.ts': "import { f } from './a';\nf();\n" });
        t.after(() => rmrf(root));
        const old = new Store(dbOf(root));
        old.setMeta('schema_version', String(SCHEMA_VERSION - 1));
        old.close();
        const runs = await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve) => {
            const p = spawn(process.execPath, [BIN, 'index', '--repo', root], { env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0' } });
            let err = '';
            p.stderr.on('data', d => { err += d; });
            p.on('close', (status) => resolve({ status, err }));
        })));
        assert.deepEqual(runs.filter(r => r.status !== 0).map(r => r.err), []);
        const store = new Store(dbOf(root));
        assert.equal(store.get("SELECT count(*) AS n FROM refs WHERE kind = 'call' AND dst_id IS NOT NULL").n, 1);
        store.close();
    }
});

test('a history that could not be read is read later, and again when a shallow clone gets the rest', async (t) => {
    const from = makeRepo({ 'src/a.ts': 'export function one() { return 1; }\n' });
    for (const n of [2, 3]) { writeFile(from, 'src/a.ts', `export function one() { return ${n}; }\n`); commitAll(from, `make one return ${n}`); }
    const root = path.join(from, '..', path.basename(from) + '-clone');
    execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(from).href, root]);
    t.after(() => { rmrf(from); rmrf(root); });
    const store = new Store(dbOf(root));
    t.after(() => store.close());
    const ix = new Indexer({ root, store, history: false });
    await ix.sync();
    const commits = () => Number(store.getMeta('hist_commits') ?? 0);
    await syncHistory(ix, { budgetMs: 1, maxSteps: -1 });
    assert.equal(commits(), 0);
    assert.equal(await syncHistory(ix), null, 'not at once');
    assert.equal(commits(), 0);
    await syncHistory(ix, { retryMs: 0 });
    assert.equal(commits(), 1);
    execFileSync('git', ['-C', root, 'fetch', '-q', '--unshallow']);
    await syncHistory(ix);
    assert.equal(commits(), 3);
});

test("the history does not depend on the user's diff settings", async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n' });
    writeFile(root, 'src/a.ts', 'export function one() {\n  return 1;\n}\nexport function two() {\n  return 22;\n}\n');
    commitAll(root, 'double what two returns');
    t.after(() => rmrf(root));
    const docs = async (name) => {
        const store = new Store(path.join(root, '.graph-indexer', name + '.db'));
        await new Indexer({ root, store }).sync();
        const rows = store.all('SELECT qname, commits FROM hist_docs ORDER BY qname').map(r => `${r.qname} ${r.commits}`);
        store.close();
        return rows;
    };
    const plain = await docs('plain');
    execFileSync('git', ['-C', root, 'config', 'diff.orderFile', '/nope']);
    execFileSync('git', ['-C', root, 'config', 'diff.renameLimit', '1']);
    process.env.GIT_DIFF_OPTS = '-u5';
    t.after(() => { delete process.env.GIT_DIFF_OPTS; });
    assert.ok(plain.length);
    assert.deepEqual(await docs('settings'), plain);
});

test('a repository whose config never ends is indexed without git', unix, async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export function f() {}\nf();\n' });
    t.after(() => rmrf(root));
    execFileSync('mkfifo', [path.join(root, 'never')]);
    fs.appendFileSync(path.join(root, '.git/config'), `[include]\n\tpath = ${path.join(root, 'never')}\n`);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0' }, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /1 files/);
    assert.ok(Date.now() - t0 < 30_000, `${Date.now() - t0} ms`);
});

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
import { indexFile } from '../src/index/fingerprint.mjs';
import { callTool } from '../src/mcp/tools.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '../bin/graph-indexer.mjs');
const src = (rel) => pathToFileURL(path.join(here, '../src', rel)).href;
const unix = process.platform === 'win32' ? { skip: 'uses a shell script or a named pipe' } : {};
const dbOf = indexFile;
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
    execFileSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'moves HEAD']);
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
    const [one, two] = [new Store(dbOf(root)), new Store(dbOf(root))];
    t.after(() => { one.close(); two.close(); rmrf(root); }); // (closed first: Windows does not remove an open file)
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

test('several processes that create the same index at once: each opens it', async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export function f() {}\n' });
    t.after(() => rmrf(root));
    for (let round = 0; round < 5; round++) {
        const file = path.join(root, `new-${round}`, 'index.db'), at = Date.now() + 400;
        const code = `import { Store } from '${src('store/db.mjs')}'; while (Date.now() < ${at}); new Store(${JSON.stringify(file)}).close();`;
        const runs = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
            const p = spawn(process.execPath, ['--input-type=module', '-e', code]);
            let err = '';
            p.stderr.on('data', d => { err += d; });
            p.on('close', (status) => resolve({ status, err }));
        })));
        assert.deepEqual(runs.filter(r => r.status !== 0).map(r => r.err), []);
    }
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
    const store = new Store(dbOf(root));
    t.after(() => { store.close(); rmrf(from); rmrf(root); });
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

const answer = async (intel, name, args) => { await intel.ensureFresh(); return (await import('../src/mcp/tools.mjs')).callTool(intel, name, args); };
const noDaemon = { ...process.env, GRAPH_INDEXER_RESIDENT: '0' };
const users = (n) => Object.fromEntries([...Array(n)].map((_, i) => [`u${i}.ts`, `import { target } from './a';\nexport function use${i}() { return target(${i}); }\n`]));

test('an update another process commits while the index is read into memory is not half seen', async (t) => {
    const root = makeRepo({ 'a.ts': 'export function first() { return 1; }\n', 'b.ts': "import { first } from './a';\nexport function user() { return first(); }\n" });
    spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: noDaemon });
    const all = Store.prototype.all;
    t.after(() => { Store.prototype.all = all; });
    let armed = true;
    Store.prototype.all = function (sql, ...p) {
        const r = all.call(this, sql, ...p);
        if (armed && /^SELECT s\.id, s\.file_id, s\.name/.test(sql)) { // the symbols have been read, and not the rest
            armed = false;
            writeFile(root, 'a.ts', 'export function first() { return 1; }\nexport function added() { return 2; }\n');
            spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: noDaemon });
        }
        return r;
    };
    const intel = new CodeIntel({ root });
    t.after(() => { intel.close(); rmrf(root); });
    await intel.open();
    assert.equal(armed, false);
    writeFile(root, 'b.ts', "import { added } from './a';\nexport function user() { return added(); }\n");
    await intel.ix.syncPaths(['b.ts']);
    assert.match(await answer(intel, 'find_references', { symbol: 'added' }), /1 in 1 file \(1 exact\)/);
});

test('an index that another version replaced is rebuilt before it is answered from', async (t) => {
    const root = makeRepo({ 'a.ts': 'export function target(x: number) { return x; }\n', ...users(5) });
    const intel = new CodeIntel({ root });
    t.after(() => { intel.close(); rmrf(root); });
    await intel.open();
    // what another version leaves: its own fingerprint over an index it has emptied and not filled yet
    const other = new Store(dbOf(root));
    other.reset();
    other.setMeta('fingerprint', 'of another version');
    other.close();
    assert.match(await answer(intel, 'find_references', { symbol: 'target' }), /5 in 5 files \(5 exact\)/);
    const again = new Store(dbOf(root));
    again.reset();
    again.setMeta('fingerprint', 'of another version');
    again.close();
    writeFile(root, 'a.ts', 'export function target(x: number) { return x; }\nexport function second() { return target(1); }\n');
    await intel.revalidate(['a.ts']);
    assert.match(await answer(intel, 'find_references', { symbol: 'target' }), /6 in 6 files \(6 exact\)/, 'the same when what came first was an edited file');
});

test('what a stopped process left half made is finished before it is answered from', unix, async (t) => {
    const root = makeRepo({ 'a.ts': 'export function target(x: number) { return x; }\n', ...users(3) });
    const intel = new CodeIntel({ root, watch: true });
    t.after(() => { intel.close(); rmrf(root); });
    await intel.open();
    writeFile(root, 'a.ts', 'export function target(x: number) { return helper(x); }\nexport function helper(x: number) { return x; }\n');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const { CodeIntel } = await import(${JSON.stringify(src('query/intel.mjs'))}); const { Store } = await import(${JSON.stringify(src('store/db.mjs'))});
        const tx = Store.prototype.tx;
        Store.prototype.tx = function (f) { const r = tx.call(this, f); process.kill(process.pid, 'SIGKILL'); return r; };
        await new CodeIntel({ root: ${JSON.stringify(root)}, history: false }).open();`], { encoding: 'utf8' });
    assert.equal(r.signal, 'SIGKILL', r.stderr);
    assert.match(await answer(intel, 'find_references', { symbol: 'helper' }), /1 in 1 file \(1 exact\)/);
});

test('a question asked right after an edit is answered from the edited files', async (t) => {
    const root = makeRepo({ 'src/a.ts': 'export function target(x: number) { return x; }\n', 'src/b.ts': 'export const k = 1;\n' });
    const intel = new CodeIntel({ root, watch: true });
    t.after(() => { intel.close(); rmrf(root); });
    await intel.open();
    await intel.ensureFresh();
    writeFile(root, 'src/b.ts', "import { target } from './a';\nexport const k = target(1);\n");
    assert.match(await answer(intel, 'find_references', { symbol: 'target' }), /1 in 1 file/);
    writeFile(root, 'src/new/c.ts', "import { target } from '../a';\nexport const m = target(2);\n");
    assert.match(await answer(intel, 'find_references', { symbol: 'target' }), /2 in 2 files/);
    fs.unlinkSync(path.join(root, 'src/b.ts'));
    assert.match(await answer(intel, 'find_references', { symbol: 'target' }), /1 in 1 file/);
});

test('a damaged index is written again', async (t) => {
    const root = makeRepo({ 'a.ts': 'export function target(x: number) { return x; }\n', ...users(40) });
    t.after(() => rmrf(root));
    const build = () => spawnSync(process.execPath, [BIN, 'refs', 'target', '--repo', root], { env: noDaemon, encoding: 'utf8' });
    assert.match(build().stdout, /40 in 40 files/);
    const db = dbOf(root), whole = fs.readFileSync(db);
    const cases = { garbage: Buffer.from('garbage'.repeat(900)), truncated: whole.subarray(0, whole.length >> 1), overwritten: Buffer.concat([whole.subarray(0, 4096), Buffer.alloc(whole.length - 4096, 7)]) };
    for (const [name, bytes] of Object.entries(cases)) {
        for (const s of ['-wal', '-shm']) fs.rmSync(db + s, { force: true });
        fs.writeFileSync(db, bytes);
        const r = build();
        assert.match(r.stdout, /40 in 40 files/, `${name}: ${r.stderr}`);
    }
});

test('an update waits for one that is still writing, however long it takes', async (t) => {
    const root = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    fs.mkdirSync(path.dirname(dbOf(root)), { recursive: true });
    const a = new Store(dbOf(root)), b = new Store(dbOf(root));
    t.after(() => { a.close(); b.close(); rmrf(root); });
    const free = await a.lockUpdate();
    let got = null;
    const waiting = b.lockUpdate(200).then((f) => { got = f; });
    for (let i = 0; i < 12; i++) { a.setMeta('tick', String(i)); await new Promise(r => setTimeout(r, 60)); }
    assert.equal(got, null, 'it went on while the other was writing');
    await new Promise(r => setTimeout(r, 600));
    assert.ok(got, 'one that writes nothing more is not waited for');
    free(); await waiting;
});

test('two versions on one repository each keep their index, and one no version writes is removed', { skip: process.platform === 'win32' ? 'uses links' : false }, async (t) => {
    const root = makeRepo({ 'a.ts': 'export function target(x: number) { return x; }\n', ...users(20) }), other = fs.mkdtempSync(path.join(root, '..', 'gi-other-'));
    t.after(() => { rmrf(root); rmrf(other); });
    for (const d of ['src', 'bin', 'package.json']) fs.cpSync(path.join(here, '..', d), path.join(other, d), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join(here, '../vendor')), path.join(other, 'vendor'));
    fs.appendFileSync(path.join(other, 'src/index/modules.mjs'), '// another version\n');
    const ask = (bin) => { const r = spawnSync(process.execPath, [bin, 'refs', 'target', '--repo', root], { env: noDaemon, encoding: 'utf8' }); assert.match(r.stdout, /20 in 20 files/, r.stderr); };
    ask(BIN);
    const mine = fs.statSync(dbOf(root)).ino, dir = path.dirname(dbOf(root)), old = path.join(dir, 'index.db'), recent = path.join(dir, 'index-00000000.db');
    for (const f of [old, old + '-wal', recent]) fs.writeFileSync(f, 'x');
    for (const f of [old, old + '-wal']) fs.utimesSync(f, new Date(Date.now() - 9 * 86_400_000), new Date(Date.now() - 9 * 86_400_000));
    ask(path.join(other, 'bin/graph-indexer.mjs')); ask(BIN);
    assert.equal(fs.statSync(dbOf(root)).ino, mine);
    const names = fs.readdirSync(dir).filter(n => n.endsWith('.db'));
    assert.equal(names.length, 3, names.join(' '));
    assert.ok(!names.includes('index.db') && names.includes('index-00000000.db'));
});

test('damage that only an update or a question meets: the index is written again', async (t) => {
    const root = makeRepo({ 'a.ts': 'export function target(x: number) { return x; }\n', ...users(150) });
    t.after(() => rmrf(root));
    const run = (...a) => spawnSync(process.execPath, [BIN, ...a, '--repo', root], { env: noDaemon, encoding: 'utf8' });
    run('index');
    const db = dbOf(root), whole = fs.readFileSync(db), n = whole.length / 4096;
    for (let k = 0; k < 10; k++) {
        const at = 1 + Math.floor(k * (n - 1) / 10), bytes = Buffer.from(whole);
        bytes.fill(7, at * 4096, (at + Math.max(1, Math.floor(n / 30))) * 4096);
        for (const s of ['-wal', '-shm']) fs.rmSync(db + s, { force: true });
        fs.writeFileSync(db, bytes);
        writeFile(root, 'a.ts', `// ${k}\nexport function target(x: number) { return x; }\n`);
        const refs = run('refs', 'target'), search = run('search', 'target');
        assert.match(refs.stdout, /150 in 150 files/, `page ${at} of ${n}: ${refs.stderr}`);
        assert.match(search.stdout, /a\.ts/, `page ${at} of ${n}: ${search.stderr}`);
    }
});

test('a manifest edited in place counts at the next question', async (t) => {
    const config = (d) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': [`${d}/*`] } } });
    const root = makeRepo({ 'tsconfig.json': config('one'), 'one/a.ts': 'export function target() { return 1; }\n', 'two/a.ts': 'export function target() { return 2; }\n', 'use.ts': "import { target } from '@/a';\nexport const x = target();\n" });
    const intel = new CodeIntel({ root, watch: true });
    t.after(() => { intel.close(); rmrf(root); });
    await intel.open();
    const uses = async (f) => { await intel.ensureFresh(); return /1 in 1 file/.test(await callTool(intel, 'find_references', { symbol: `${f}/a.ts:target` })); };
    assert.ok(await uses('one'));
    writeFile(root, 'tsconfig.json', config('two'));
    assert.ok(await uses('two'));
});

test('a sync that changes nothing writes nothing, and the history is read with nothing held', async (t) => {
    const root = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    const a = new CodeIntel({ root }), b = new CodeIntel({ root });
    t.after(() => { a.close(); b.close(); rmrf(root); });
    await a.open(); await b.open();
    const seen = b.store.get('PRAGMA data_version').data_version;
    await a.ix.sync();
    assert.equal(b.store.get('PRAGMA data_version').data_version, seen);
});

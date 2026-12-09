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
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { dump, compare, divergent } from '../bench/eval-incremental.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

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

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { Store } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { makeRepo, rmrf } from './helpers.mjs';

const indexes = (store) => store.all("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name");

test('a cold build leaves the same indexes as the schema declares', async () => {
    const root = makeRepo({ 'a.ts': 'export const a = 1;\n', 'b.ts': "import { a } from './a';\nexport const b = a;\n" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-bulk-'));
    try {
        const store = new Store(path.join(dir, 'x.db'));
        const declared = indexes(store);
        store.bulk(true);
        assert.ok(indexes(store).length < declared.length, 'bulk mode leaves late indexes out');
        store.bulk(false);
        assert.deepEqual(indexes(store), declared);
        // and a build through the indexer ends with them in place
        const ix = new Indexer({ root, store });
        await ix.sync();
        assert.deepEqual(indexes(store), declared);
        assert.equal(store.get('SELECT count(*) AS c FROM refs WHERE dst_id IS NOT NULL').c > 0, true);
        store.close();
    } finally { rmrf(root); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a value use starts among the unbound references and ends where its target is', async () => {
    const root = makeRepo({ 'a.ts': 'export const bar = 1;\n', 'b.ts': "import { bar } from './a';\nexport function go(f: Function) { return f(bar, missing); }\n" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-bulk-'));
    try {
        const store = new Store(path.join(dir, 'x.db'));
        await new Indexer({ root, store }).sync();
        const where = (table, name) => store.get(`SELECT count(*) AS c FROM ${table} WHERE name = ? AND kind IN ('value', 'read')`, name).c;
        assert.equal(where('refs', 'bar'), 1);
        assert.equal(where('refs_unbound', 'bar'), 0);
        assert.equal(where('refs_unbound', 'missing'), 1);
        assert.equal(where('refs', 'missing'), 0);
        store.close();
    } finally { rmrf(root); fs.rmSync(dir, { recursive: true, force: true }); }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { Store } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { dump, compare, divergent } from '../bench/eval-incremental.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

// Several files call one name that no import leads to. Resolution answers "which definitions of that name
// can a call reach" once for all of them, and each file still has to be resolved again when a definition appears.
test('files that call one global name all bind to a definition that appears later', async () => {
    const root = makeRepo({ 'a.js': 'function one() { helper(); }\n', 'b.js': 'function two() { helper(); }\n', 'c.js': 'function three() { helper(); }\n' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-global-'));
    try {
        const store = new Store(path.join(dir, 'x.db'));
        const ix = new Indexer({ root, store });
        await ix.sync();
        const bound = () => store.get("SELECT count(*) AS c FROM refs WHERE name = 'helper' AND dst_id IS NOT NULL").c;
        assert.equal(bound(), 0);
        writeFile(root, 'util.js', 'function helper() { return 1; }\n');
        await ix.syncPaths(['util.js']);
        assert.equal(bound(), 3);
        fs.rmSync(path.join(root, 'util.js'));
        await ix.syncPaths(['util.js']);
        assert.equal(bound(), 0);
        const fresh = new Store(path.join(dir, 'f.db'));
        await new Indexer({ root, store: fresh }).sync();
        assert.equal(divergent(compare(dump(store), dump(fresh))), 0);
        store.close(); fresh.close();
    } finally { rmrf(root); fs.rmSync(dir, { recursive: true, force: true }); }
});

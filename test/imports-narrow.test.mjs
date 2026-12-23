import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { Store } from '../src/store/db.mjs';
import { Indexer } from '../src/index/indexer.mjs';
import { ModuleResolver } from '../src/index/modules.mjs';
import { dump, compare, divergent } from '../bench/eval-incremental.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

const FILES = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['src/lib/*'] } } }),
    'src/a.ts': "import { later } from './later';\nimport { util } from './util';\nimport { g } from '@lib/greet';\nimport React from 'react';\nexport const a = later + util + g;\n",
    'src/b.ts': "import { util } from './util';\nimport { dirOnly } from './dir';\nexport const b = util + dirOnly;\n",
    'src/util.ts': 'export const util = 1;\n',
    'src/dir/other.ts': 'export const other = 0;\n',
    'src/lib/greet.ts': 'export const g = 2;\n',
    'src/c.css': '@import "theme";\n',
    'tools/x.py': 'from . import y\n',
};

/** Which import texts were resolved while `fn` ran. */
async function resolvedDuring(fn) {
    const seen = [];
    const original = ModuleResolver.prototype.resolveImport;
    ModuleResolver.prototype.resolveImport = function (lang, from, imp) { seen.push(imp.source); return original.call(this, lang, from, imp); };
    try { await fn(); } finally { ModuleResolver.prototype.resolveImport = original; }
    return seen;
}

const importsOf = (store, file) => store.all('SELECT i.source, i.target_path FROM imports i JOIN files f ON f.id = i.file_id WHERE f.path = ? ORDER BY i.rowid', file);

async function freshDump(root) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-fresh-'));
    try {
        const store = new Store(path.join(dir, 'f.db'));
        await new Indexer({ root, store }).sync();
        const d = dump(store);
        store.close();
        return d;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a created or deleted file re-resolves only the imports that can reach it, and the index equals a fresh one', async () => {
    const root = makeRepo(FILES);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-narrow-'));
    try {
        const store = new Store(path.join(dir, 'x.db'));
        const ix = new Indexer({ root, store });
        await ix.sync();
        assert.equal(importsOf(store, 'src/a.ts')[0].target_path, null, 'nothing to lead to yet');
        // the first update after opening looks at every import; the ones after it only at those that can lead to the file
        writeFile(root, 'src/warm.ts', 'export const w = 1;\n');
        await ix.syncPaths(['src/warm.ts']);

        // an import of the new file
        writeFile(root, 'src/later.ts', 'export const later = 3;\n');
        let seen = await resolvedDuring(() => ix.syncPaths(['src/later.ts']));
        assert.equal(importsOf(store, 'src/a.ts')[0].target_path, 'src/later.ts');
        // relative imports of other files and of other languages are left alone; packages and aliases are not
        assert.ok(seen.includes('./later'));
        assert.ok(!seen.includes('./util') && !seen.includes('./dir') && !seen.includes('theme') && !seen.includes('.'), seen.join(' '));
        assert.deepEqual(divergent(compare(dump(store), await freshDump(root))), 0);

        // a directory's index file
        writeFile(root, 'src/dir/index.ts', 'export const dirOnly = 4;\n');
        seen = await resolvedDuring(() => ix.syncPaths(['src/dir/index.ts']));
        assert.equal(importsOf(store, 'src/b.ts')[1].target_path, 'src/dir/index.ts');
        assert.ok(!seen.includes('./util') && !seen.includes('./later'), seen.join(' '));
        assert.deepEqual(divergent(compare(dump(store), await freshDump(root))), 0);

        // an alias target comes into being
        writeFile(root, 'src/lib/greet2.ts', 'export const g2 = 5;\n');
        await ix.syncPaths(['src/lib/greet2.ts']);
        assert.deepEqual(divergent(compare(dump(store), await freshDump(root))), 0);

        // and goes: the import that led to it leads nowhere
        fs.rmSync(path.join(root, 'src/later.ts'));
        seen = await resolvedDuring(() => ix.syncPaths(['src/later.ts']));
        assert.equal(importsOf(store, 'src/a.ts')[0].target_path, null);
        assert.ok(!seen.includes('./util'), seen.join(' '));
        assert.deepEqual(divergent(compare(dump(store), await freshDump(root))), 0);

        // a file that gives a directory its first file leaves nothing out: every import is looked at
        writeFile(root, 'tools/new/z.py', 'x = 1\n');
        seen = await resolvedDuring(() => ix.syncPaths(['tools/new/z.py']));
        assert.ok(seen.includes('./util'), 'a new directory can lead anywhere');
        assert.deepEqual(divergent(compare(dump(store), await freshDump(root))), 0);
        store.close();
    } finally { rmrf(root); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a package import is worked out once for every file that names it in a scope', () => {
    const root = makeRepo({ 'package.json': '{"name":"app"}', 'src/a.ts': '', 'src/b.ts': '', 'lib/index.ts': '' }, { git: false });
    try {
        const m = new ModuleResolver(root, ['src/a.ts', 'src/b.ts', 'lib/index.ts']);
        const one = m.resolve('typescript', 'src/a.ts', 'app/lib');
        assert.equal(one, m.resolve('typescript', 'src/b.ts', 'app/lib'));
        assert.deepEqual(one, { file: 'lib/index.ts' });
        // the answer follows the file set (a package of the repository entered at a place not found is still not one from outside)
        m.removeFile('lib/index.ts');
        assert.deepEqual(m.resolve('typescript', 'src/a.ts', 'app/lib'), { dir: '.' });
    } finally { rmrf(root); }
});

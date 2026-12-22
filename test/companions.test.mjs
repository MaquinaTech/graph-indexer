/**
 * What a finished change leaves out: the files that go with the changed ones in the history, the documents that
 * describe them, and the hook that says so when an agent is about to stop.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { recentChanges, usualCompanions, usualLines, testsUsual, kindOfFile, byText } from '../src/query/companions.mjs';
import { documentsOf, documentLines, describes } from '../src/query/documents.mjs';
import { makeRepo, writeFile, commitAll, fillerCommits, rmrf } from './helpers.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');
const LOCAL = { ...process.env, GRAPH_INDEXER_RESIDENT: '0' };

/** A repository where messages live in two catalogs that change together, and the changelog follows the server. */
function shop({ commits = 8 } = {}) {
    const root = makeRepo({
        'src/server/cart.js': 'export function total(items) {\n  return items.length;\n}\n',
        'src/server/mail.js': 'export function send(to) {\n  return to;\n}\n',
        'src/ui/page.js': 'export function page() {\n  return 1;\n}\n',
        'locales/en.json': '{ "a0": "x" }\n', 'locales/ja.json': '{ "a0": "x" }\n',
        'CHANGELOG.md': '# Changelog\n',
        'docs/carts.md': '# Shop\n\nHow the shop works, in short.\n\n## Carts\n\nA cart holds up to `MAX_ITEMS` items; `cartTotal` adds the tax before the discount is taken.\n\n## Mail\n\nMail leaves through the relay.\n',
        'docs/deploy.md': '# Deploying\n\nBuild the image and push it to the registry with the usual credentials.\n',
        'README.md': '# Shop\n\nA small shop. See the guides under docs.\n',
        'README.ja.md': '# Shop\n\nA small shop, cart and cartTotal, in Japanese.\n',
    });
    for (let i = 1; i <= commits; i++) {
        writeFile(root, 'src/server/cart.js', `export function total(items) {\n  return items.length + ${i};\n}\n`);
        fs.appendFileSync(path.join(root, 'CHANGELOG.md'), `- ${i}\n`);
        if (i % 4 === 0) writeFile(root, 'src/ui/page.js', `export function page() {\n  return ${i};\n}\n`);
        commitAll(root, `server ${i}`);
        writeFile(root, 'locales/en.json', `{ "a${i}": "x" }\n`);
        writeFile(root, 'locales/ja.json', `{ "a${i}": "x" }\n`);
        commitAll(root, `words ${i}`);
    }
    return root;
}

test('recentChanges: files per commit under the names they have today, tool-written files and huge commits left out', () => {
    const root = shop({ commits: 2 });
    try {
        fs.renameSync(path.join(root, 'locales/ja.json'), path.join(root, 'locales/jp.json'));
        commitAll(root, 'rename');
        writeFile(root, 'package-lock.json', '{}\n');
        writeFile(root, 'src/server/cart.js', 'export function total() {}\n');
        commitAll(root, 'lock');
        for (let i = 0; i < 40; i++) writeFile(root, `gen/${i}.js`, `export const x${i} = ${i};\n`);
        commitAll(root, 'many');
        const h = recentChanges(root);
        assert.deepEqual(h[0].files, [{ status: 'M', path: 'src/server/cart.js' }], 'the commit over 40 files is no custom, and nobody writes a lock file by hand');
        assert.ok(h.some(c => c.files.length === 2 && c.files.some(f => f.path === 'locales/jp.json') && c.files.some(f => f.path === 'locales/en.json')), 'an old name counts for the file it became');
        assert.ok(!h.some(c => c.files.some(f => f.path === 'locales/ja.json')));
    } finally { rmrf(root); }
});

test('the languages of one text: known by their names, one place whatever their number, and told in one line', () => {
    const texts = (...paths) => [...byText(paths)].map(([text, some]) => [text, some.length]);
    assert.deepEqual(texts('i18n/de.json', 'i18n/pt-BR.json', 'i18n/index.json'), [['i18n/*.json', 2], ['i18n/index.json', 1]]);
    assert.deepEqual(texts('lib/app_en.arb', 'lib/app_pt_BR.arb', 'README.ja.md', 'README.zh-CN.md', 'README.md'), [['lib/app_*.arb', 2], ['README.*.md', 2], ['README.md', 1]]);
    assert.deepEqual(texts('locales/en/a.json', 'locales/pt-BR/a.json', 'locales/en/b.json'), [['locales/*/a.json', 2], ['locales/*/b.json', 1]]);
    assert.deepEqual(texts('res/values/strings.xml', 'res/values-es/strings.xml', 'res/values-pt-rBR/strings.xml', 'res/values-night/colors.xml'), [['res/values/strings.xml', 1], ['res/*/strings.xml', 2], ['res/values-night/colors.xml', 1]]);
    assert.deepEqual(texts('tsconfig.app.json', 'tsconfig.node.json', 'docker-compose.dev.yml', 'config/db.yml').map(x => x[1]), [1, 1, 1, 1], 'three letters are not a language');

    const LANGUAGES = 'ar bg bn ca cs da de el en es fi fr he hi hu id it ja ko nl pl pt-BR ro ru sk sv th tr uk vi'.split(' ');
    const words = (n) => Object.fromEntries(LANGUAGES.map(l => [`i18n/${l}.json`, `{ "n": ${n} }\n`]));
    const root = makeRepo({ 'src/page.js': 'export const n = 0;\n', ...words(0) });
    try {
        for (let i = 1; i <= 6; i++) {
            for (const [p, text] of Object.entries({ 'src/page.js': `export const n = ${i};\n`, ...words(i) })) writeFile(root, p, text);
            commitAll(root, `words ${i}`);
        }
        const left = usualCompanions([{ status: 'M', path: 'src/page.js' }, { status: 'M', path: 'i18n/en.json' }], recentChanges(root), () => true);
        assert.equal(left.length, 29, 'commits of 31 files count: they are two places');
        assert.match(usualLines(left).join('\n'), /^i18n\/\*\.json \(29 files: ar, bg, bn…\): changed in 6 of the last 6 commits that changed [^\n]+$/);
    } finally { rmrf(root); }
});

test('usualCompanions: what most of the recent commits to the same file changed too, with its count', () => {
    const root = shop();
    try {
        const h = recentChanges(root), exists = (p) => fs.existsSync(path.join(root, p));
        const catalog = usualCompanions([{ status: 'M', path: 'locales/en.json' }], h, exists);
        assert.deepEqual(catalog.map(c => [c.path, c.how, c.with, c.together, c.of]), [['locales/ja.json', 'file', 'locales/en.json', 8, 8]]);
        assert.match(usualLines(catalog)[0], /^locales\/ja\.json: changed in 8 of the last 8 commits that changed locales\/en\.json \(the latest: [0-9a-f]{9}\)$/);
        // both changed: nothing is missing
        assert.deepEqual(usualCompanions([{ status: 'M', path: 'locales/en.json' }, { status: 'M', path: 'locales/ja.json' }], h, exists), []);
        // a file with no history of its own goes by its directory
        const log = usualCompanions([{ status: 'M', path: 'src/server/mail.js' }], h, exists);
        assert.deepEqual(log.map(c => [c.path, c.how, c.with]), [['CHANGELOG.md', 'dir', 'src/server']]);
        // two of eight is no custom
        assert.ok(!usualCompanions([{ status: 'M', path: 'CHANGELOG.md' }], h, exists).some(c => c.path === 'src/ui/page.js'));
        // a file that is gone is not asked for
        fs.rmSync(path.join(root, 'locales/ja.json'));
        assert.deepEqual(usualCompanions([{ status: 'M', path: 'locales/en.json' }], h, exists), []);
    } finally { rmrf(root); }
});

test('usualCompanions: too few commits say nothing', () => {
    const root = shop({ commits: 4 });
    try { assert.deepEqual(usualCompanions([{ status: 'M', path: 'locales/en.json' }], recentChanges(root), () => true), []); } finally { rmrf(root); }
});

test('documentsOf: the document that describes the change, at the passage that does, and never its translation or a log', () => {
    const root = shop({ commits: 1 });
    try {
        writeFile(root, 'src/server/cart.js', 'const MAX_ITEMS = 20;\nexport function cartTotal(items, discount) {\n  return items.slice(0, MAX_ITEMS).length - discount;\n}\n');
        const documents = ['docs/carts.md', 'docs/deploy.md', 'README.md', 'README.ja.md', 'CHANGELOG.md'];
        const [first, ...rest] = documentsOf(root, [{ status: 'M', path: 'src/server/cart.js' }], { history: recentChanges(root), documents, message: 'The cart now takes the discount before the tax, and holds twenty items at most.' });
        assert.equal(first.path, 'docs/carts.md');
        assert.equal(first.line, 5);
        assert.equal(first.heading, 'Carts');
        assert.deepEqual(first.names.sort(), ['MAX_ITEMS', 'cartTotal']);
        assert.ok(!rest.some(d => /ja|CHANGELOG/.test(d.path)));
        // already part of the change, or a change of documents only: nothing to say
        assert.ok(!documentsOf(root, [{ status: 'M', path: 'src/server/cart.js' }, { status: 'M', path: 'docs/carts.md' }], { history: [], documents, message: 'cart discount tax items' }).some(d => d.path === 'docs/carts.md'));
        assert.deepEqual(documentsOf(root, [{ status: 'M', path: 'README.md' }], { history: [], documents }), []);
    } finally { rmrf(root); }
});

test('documentsOf: a catalog of thousands of keys rewritten along with the code does not hold the agent up', () => {
    const keys = Array.from({ length: 30_000 }, (_, i) => `screen${i}.titleText${i}`);
    const files = { 'src/cart.js': 'export const cartTotal = 1;\n', 'en.json': JSON.stringify(Object.fromEntries(keys.map(k => [k, 'x'])), null, 1) + '\n' };
    for (let i = 0; i < 40; i++) files[`docs/d${i}.md`] = `# D${i}\n\n${'Words about the shop, its relay and its workers. '.repeat(2000)}\n`;
    files['docs/cart.md'] = '# Cart\n\nThe `cartTotal` of a cart is worked out before the tax.\n';
    const root = makeRepo(files);
    try {
        writeFile(root, 'en.json', files['en.json'].replaceAll('"x"', '"y"'));
        writeFile(root, 'src/cart.js', 'export const cartTotal = 2;\n');
        const t0 = Date.now();
        const docs = documentsOf(root, [{ status: 'M', path: 'en.json' }, { status: 'M', path: 'src/cart.js' }], { message: 'The cart total before tax', history: [], documents: Object.keys(files).filter(f => f.endsWith('.md')) });
        assert.ok(Date.now() - t0 < 4000, `${Date.now() - t0} ms`);
        assert.equal(docs[0]?.path, 'docs/cart.md');
        assert.deepEqual(docs[0].names, ['cartTotal'], 'the names of code come before those of data');
    } finally { rmrf(root); }
});

test('kinds of files', () => {
    assert.deepEqual(['src/a.ts', 'src/a.test.ts', 'tests/fixtures/x.json', 'pkg/a_test.go', 'docs/a.md', 'i18n/en.po', 'src/test_utils/README.md'].map(kindOfFile), ['code', 'test', 'test', 'test', 'doc', 'data', 'doc']);
    assert.deepEqual(['docs/a.md', 'README.zh-CN.md', 'docs/ja/a.md', 'CHANGELOG.md', 'docs/release-notes.mdx', 'src/a.ts'].map(describes), [true, false, false, false, false, false]);
});

const hook = (root, event, input) => {
    const r = spawnSync(process.execPath, [BIN, 'hook', event], { input: JSON.stringify({ cwd: root, ...input }), encoding: 'utf8', env: LOCAL });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout) : null;
};

test('usualCompanions: the last commits decide, not an old custom', () => {
    const f = (path) => ({ status: 'M', path }), commit = (...files) => ({ sha: 'c'.repeat(40), files }), exists = () => true;
    const old = Array.from({ length: 40 }, () => commit(f('src/a.js'), f('LOG.md')));
    assert.equal(usualCompanions([f('src/a.js')], old, exists).length, 1);
    assert.equal(usualCompanions([f('src/a.js')], [...Array.from({ length: 30 }, () => commit(f('src/a.js'))), ...old], exists).length, 0);
});

test('usualLines: a rule about a directory says of which kind of file it counts the commits', () => {
    const f = (path, status = 'M') => ({ status, path }), commit = (...files) => ({ sha: 'b'.repeat(40), files });
    // code under lib/ goes with the log, its data does not
    const h = [...Array.from({ length: 6 }, (_, i) => commit(f(`lib/m${i}.js`), f('LOG.md'))), ...Array.from({ length: 6 }, (_, i) => commit(f(`lib/d${i}.json`)))];
    const both = usualLines(usualCompanions([f('lib/x.js'), f('lib/x.json')], h, () => true));
    assert.deepEqual(both, ['LOG.md: changed in 6 of the last 6 commits that changed code under lib/ (the latest: bbbbbbbbb)']);
    const added = usualLines(usualCompanions([f('lib/x.js', 'A')], [...Array.from({ length: 6 }, (_, i) => commit(f(`lib/m${i}.js`, 'A'), f('LOG.md')))], () => true));
    assert.deepEqual(added, ['LOG.md: changed in 6 of the last 6 commits that added code under lib/ (the latest: bbbbbbbbb)']);
});

/** A session in `root`: its hooks, and what the one at the end says (null: nothing). */
function session(root) {
    const id = { session_id: `review-${process.pid}-${Math.random().toString(36).slice(2)}` };
    return {
        start: (more = {}) => assert.equal(hook(root, 'session-start', { ...id, hook_event_name: 'SessionStart', source: 'startup', ...more }), null, 'nothing is said at the start'),
        stop: (more = {}) => hook(root, 'stop', { ...id, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.', ...more })?.hookSpecificOutput.additionalContext ?? null,
    };
}
const cart = (body) => `export function total(items) {\n  return ${body};\n}\n`;

test('hook stop: what the session left out, against where it started', () => {
    const root = shop(), a = session(root);
    try {
        spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: LOCAL });
        // what was already changed when the session began is not the session's
        writeFile(root, 'src/server/mail.js', 'export function send(to) {\n  return [to];\n}\n');
        a.start();
        assert.equal(a.stop(), null, 'the session changed nothing');
        writeFile(root, 'src/server/cart.js', cart('7'));
        assert.equal(a.stop({ stop_hook_active: true }), null, 'an agent already going on because of a hook is let go');
        assert.equal(a.stop({ last_assistant_message: 'The total is fixed. Should it include the tax?' }), null, 'a question is not the end');
        const said = a.stop({ last_assistant_message: 'The cart total takes the tax now.' });
        assert.match(said, /1\. The request, sentence by sentence, against what you changed: is anything missing/);
        assert.match(said, /CHANGELOG\.md: changed in 8 of the last 8 commits that changed src\/server\/cart\.js/);
        assert.match(said, /Counted over commits of at most 25 files/);
        assert.equal(a.stop(), null, 'the same change is not looked at again');
        writeFile(root, 'src/server/cart.js', cart('8'));
        assert.equal(a.stop(), null, 'edited again: what was named is not named again');
        // committed by the agent: still this session's change, no longer in a bare git diff
        writeFile(root, 'locales/en.json', '{ "b": "y" }\n');
        commitAll(root, 'agent');
        writeFile(root, 'src/new.js', 'export const x = 1;\n');
        const later = a.stop();
        assert.match(later, /locales\/ja\.json: changed in 8 of the last 8/);
        assert.doesNotMatch(later, /CHANGELOG/);
    } finally { rmrf(root); }
});

test('hook stop: what is changed already, by whoever, is not said to be missing', () => {
    const root = shop();
    try {
        spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: LOCAL });
        // the user had edited the other catalog and the changelog when the agent changed the first one
        writeFile(root, 'locales/ja.json', '{ "mine": "z" }\n');
        writeFile(root, 'CHANGELOG.md', '# Changelog\n- mine\n');
        const a = session(root);
        a.start();
        writeFile(root, 'locales/en.json', '{ "mine": "y" }\n');
        writeFile(root, 'src/server/cart.js', cart('9'));
        assert.doesNotMatch(a.stop(), /ja\.json|CHANGELOG/);
    } finally { rmrf(root); }
});

test('hook stop: a session that goes on after compaction keeps what it said, a resumed one starts from what it finds', () => {
    const root = shop();
    try {
        spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: LOCAL });
        const a = session(root);
        a.start();
        writeFile(root, 'src/server/cart.js', cart('1'));
        assert.match(a.stop(), /CHANGELOG/);
        a.start({ source: 'compact' });
        writeFile(root, 'src/server/cart.js', cart('2'));
        assert.equal(a.stop(), null);
        // between the end of a session and its resumption the user worked on it
        writeFile(root, 'src/server/mail.js', 'export function send(to) {\n  return 5;\n}\n');
        writeFile(root, 'locales/en.json', '{ "user": "u" }\n');
        a.start({ source: 'resume' });
        assert.equal(a.stop(), null);
        writeFile(root, 'src/server/mail.js', 'export function send(to) {\n  return 6;\n}\n');
        assert.equal(a.stop(), null, 'the changelog was named before the pause, and the catalog is the user\'s');
        a.start({ source: 'clear' });
        writeFile(root, 'src/server/mail.js', 'export function send(to) {\n  return 7;\n}\n');
        assert.match(a.stop(), /CHANGELOG/);
    } finally { rmrf(root); }
});

test('hook stop: the general reminder is for a repository whose history is too short to name anything', () => {
    const files = { 'a.js': 'export const a = 1;\n' }, young = makeRepo(files), known = makeRepo(files);
    try {
        fillerCommits(known, 100);
        const [little, much] = [young, known].map(root => {
            const a = session(root);
            a.start();
            writeFile(root, 'a.js', 'export const a = 2;\n');
            return a.stop();
        });
        for (const said of [little, much]) { assert.match(said, /1\. The request, sentence by sentence/); assert.doesNotMatch(said, /point to/); }
        assert.match(little, /2\. What goes with the change: tests for the new behaviour; the documents/);
        assert.match(much, /2\. What goes with the change: any document you have opened that it leaves out of date\.\n/);
        assert.doesNotMatch(much, /tests|translations/);
    } finally { rmrf(young); rmrf(known); }
});

test('hook stop: a change with no code says nothing, and what the change broke is told once, wherever it moves', () => {
    const root = makeRepo({ 'a.ts': 'export function f(a: number) { return a; }\n', 'b.ts': "import { f } from './a';\nexport const x = f(1);\n", 'notes.md': '# Notes\n' }), a = session(root);
    try {
        spawnSync(process.execPath, [BIN, 'index', '--repo', root], { env: LOCAL });
        a.start();
        writeFile(root, 'notes.md', '# Notes\n\nMore.\n');
        assert.equal(a.stop(), null);
        writeFile(root, 'a.ts', 'export function f(a: number, b: number) { return a + b; }\n');
        assert.match(a.stop(), /Still broken by the change:\n- f now takes 2 argument\(s\) \(was 1\); 1 of its 1 call sites no longer fit: b\.ts:2/);
        writeFile(root, 'b.ts', "import { f } from './a';\n// one line more\nexport const x = f(1);\n");
        assert.equal(a.stop(), null, 'not at the end of every turn');
    } finally { rmrf(root); }
});

test('documentLines: a heading stays inside its quotes', () => {
    const [line] = documentLines([{ path: 'docs/a.md', line: 3, heading: 'Total” now `run` "this"\tand   that '.repeat(4), names: [] }]);
    assert.match(line, /^docs\/a\.md:3 “[^”"`]{1,60}”$/);
});

test('testsUsual: told where changes to the code come with tests, by the file or, with little history, its directory', () => {
    const f = (path, status = 'M') => ({ status, path });
    const commit = (...files) => ({ sha: 'a'.repeat(40), files });
    const exists = () => true;
    // eight commits to a.js, seven of them with a test; b.js next to it is new to the history
    const h = [...Array.from({ length: 7 }, (_, i) => commit(f('src/a.js'), f(i % 2 ? 'test/a.test.js' : 'test/flow.test.js'))), commit(f('src/a.js')), commit(f('README.md')), ...Array.from({ length: 6 }, () => commit(f('ui/page.js')))];
    assert.deepEqual(testsUsual([f('src/a.js')], h, exists), { with: 'src/a.js', how: 'file', together: 7, of: 8, sha: 'a'.repeat(40), tests: ['test/flow.test.js', 'test/a.test.js'] });
    const beside = testsUsual([f('src/b.js', 'A')], h, exists);
    assert.deepEqual([beside.how, beside.with, beside.together, beside.of], ['dir', 'src', 7, 8]);
    assert.equal(testsUsual([f('src/a.js'), f('test/new.test.js', 'A')], h, exists), null, 'it has one');
    assert.equal(testsUsual([f('src/a.js'), f('test/a.test.js', 'D')], h, exists), null, 'it took one out');
    assert.equal(testsUsual([f('ui/page.js')], h, exists), null, 'not the custom there');
    assert.equal(testsUsual([f('ui/page.js')], [commit(f('ui/page.js'), f('test/ui.test.js')), ...h.slice(-6)], exists), null, 'one in seven is no custom');
    assert.equal(testsUsual([f('docs/x.md')], h, exists), null, 'no code');
    assert.equal(testsUsual([f('src/a.js')], h.slice(0, 3), exists), null, 'too little history');
});

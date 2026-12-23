import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { spawnSync } from 'node:child_process';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

const REPO = {
    'src/auth/jwt.ts': `/** Verify a JSON Web Token signature and expiry. */\nexport function verifyToken(token: string, secret: string): boolean {\n  const [h, p, s] = token.split('.');\n  return checkSignature(h + '.' + p, s, secret) && !isExpired(p);\n}\nfunction checkSignature(data: string, sig: string, secret: string) { return true; }\nfunction isExpired(payload: string) { return false; }\n`,
    'src/http/retry.ts': `/** Retry a request with exponential backoff. */\nexport async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {\n  let delay = 100;\n  for (let i = 0; ; i++) {\n    try { return await fn(); } catch (e) { if (i >= attempts) throw e; await sleep(delay); delay *= 2; }\n  }\n}\nfunction sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }\n`,
    'src/http/retry.test.ts': `import { withRetry } from './retry';\ntest('retries', async () => { await withRetry(async () => 1); });\n`,
    'examples/demo.ts': `export function verifyTokenDemo() { return 1; }\n`,
};

let root, intel;
test.before(async () => { root = makeRepo(REPO); intel = new CodeIntel({ root }); await intel.open(); });
test.after(() => { intel.close(); rmrf(root); });

const top = (q, opts) => intel.search.search(q, opts).results.map(r => intel.sym(r.id).qname);

test('identifier queries rank the exact symbol first', () => {
    assert.equal(top('verifyToken')[0], 'verifyToken');
    assert.equal(top('withRetry')[0], 'withRetry');
});

test('natural-language queries find behaviour through docs, bodies and concepts', () => {
    assert.equal(top('validate a jwt')[0], 'verifyToken');
    assert.ok(top('validate a jwt signature').slice(0, 2).includes('verifyToken'));
    assert.equal(top('exponential backoff when a request fails')[0], 'withRetry');
});

test('tests and examples are demoted unless asked for', () => {
    assert.notEqual(top('verify token')[0], 'verifyTokenDemo');
    assert.ok(top('retry test').some(q => q.startsWith('test') || q === 'withRetry'));
});

test('path and kind filters narrow results', () => {
    assert.deepEqual([...new Set(intel.search.search('function', { path: 'src/http/' }).results.map(r => intel.sym(r.id).path))].every(p => p.startsWith('src/http/')), true);
});

test('search_code tool output lists location, signature and matching lines', async () => {
    const text = await callTool(intel, 'search_code', { query: 'retry with backoff', limit: 3 });
    assert.match(text, /withRetry — function · src\/http\/retry\.ts:2-7/);
    assert.match(text, /async function withRetry<T>/);
});

test('outline renders a file and a repository map within budget', async () => {
    const file = await callTool(intel, 'outline', { path: 'src/auth/jwt.ts' });
    assert.match(file, /2-5 +function verifyToken\(token: string, secret: string\): boolean/);
    const map = await callTool(intel, 'outline', { max_tokens: 300 });
    assert.ok(map.length <= 300 * 4 + 200);
    assert.match(map, /Repository map/);
});

test('a map leaves no file out when they all fit: each with its main definitions, tests and documentation counted', async () => {
    assert.equal(await callTool(intel, 'outline', {}), [
        'Repository map: every indexed file that holds code, with its main definitions (1 test file is left out)',
        'examples/demo.ts: verifyTokenDemo',
        'src/auth/jwt.ts: verifyToken, checkSignature, isExpired', // what the file gives to others first; equals as written
        'src/http/retry.ts: withRetry, sleep',
    ].join('\n'));
    assert.equal(await callTool(intel, 'outline', { path: 'src/http/' }), 'Map of src/http/: every indexed file that holds code, with its main definitions (1 test file is left out)\nsrc/http/retry.ts: withRetry, sleep');
    // around a focus the map is still the most central symbols, with their signatures
    assert.match(await callTool(intel, 'outline', { focus: 'retry with backoff' }), /most central symbols first, focused on "retry with backoff"\nsrc\/http\/retry\.ts\n +2 async function withRetry<T>/);

    const fns = (f) => Array.from({ length: 20 }, (_, i) => `export function ${f}Step${String(i).padStart(2, '0')}(x) { return x + ${i}; }`).join('\n') + '\n';
    const files = {
        'README.md': '# Thing\n\nWhat it is.\n', 'docs/guide.md': '# Guide\n\n## Install\n\nHow.\n',
        'src/auth/login.js': fns('login'), 'src/authz/policy.js': fns('policy'), 'src/store/rows.js': fns('rows'), 'src/store/empty.js': '// nothing is defined here yet\n',
        'src/store/rows.test.js': `import { rowsStep00 } from './rows.js';\ntest('rows', () => rowsStep00(1));\n`,
    };
    const root2 = makeRepo(files);
    const other = new CodeIntel({ root: root2 });
    try {
        await other.open();
        const map = await callTool(other, 'outline', { max_tokens: 120 });
        const lines = map.split('\n');
        assert.equal(lines[0], 'Repository map: every indexed file that holds code, with its main definitions (1 test file and 2 documentation files are left out)');
        assert.deepEqual(lines.slice(1).map(l => l.split(':')[0]), ['src/auth/login.js', 'src/authz/policy.js', 'src/store/empty.js', 'src/store/rows.js']);
        assert.ok(map.length <= 120 * 4, String(map.length));
        // the budget is spent in rounds: no file has two names more than another that had as many to give
        const given = lines.slice(1).filter(l => l.includes(': ')).map(l => l.split(': ')[1].split(', '));
        assert.equal(given.length, 3);
        assert.ok(Math.max(...given.map(g => g.length)) - Math.min(...given.map(g => g.length)) <= 1, JSON.stringify(given.map(g => g.length)));
        assert.ok(given.every(g => g.length >= 5 && g.length < 15), 'some names of every file, and not all of them');
        assert.deepEqual(given[0].slice(0, 2), ['loginStep00', 'loginStep01']);
        // a directory is its own files: `src/auth` is not `src/authz`
        assert.deepEqual((await callTool(other, 'outline', { path: 'src/auth' })).split('\n').slice(1).map(l => l.split(':')[0]), ['src/auth/login.js']);
        assert.doesNotMatch(await callTool(other, 'outline', { path: 'src/auth', focus: 'policy step' }), /authz/);
        // where there is no code to list, the map is what it was: documentation by its sections
        assert.match(await callTool(other, 'outline', { path: 'docs' }), /^Map of docs\/ \(most central symbols first\)\ndocs\/guide\.md\n/);
        // and when the paths alone do not fit, the map is by directory: none is left out, and what a line cannot name is counted
        assert.equal(await callTool(other, 'outline', { max_tokens: 30 }), [
            'Repository map: 4 files that hold code, by directory; what changes most often and is used most is named first. 1 test file and 2 documentation files are left out. `outline` with a directory as path lists it.',
            './ (4): …',
        ].join('\n'));
    } finally { other.close(); rmrf(root2); }
});

test('a map by directory when the files do not all fit: where every file is, the directories that hold the work opened first', async () => {
    const java = (pkg, name, body = '') => `package ${pkg};\npublic class ${name} {\n${body}}\n`;
    const users = (v) => java('org.acme.http.routes', 'Users', `  public int list() {\n    return ${v};\n  }\n`);
    const root4 = makeRepo({
        'build.sh': 'echo build\n',
        'app/src/main/java/org/acme/core/Engine.java': java('org.acme.core', 'Engine', '  public int run() { return new Clock().now(); }\n'),
        'app/src/main/java/org/acme/core/Clock.java': java('org.acme.core', 'Clock', '  public int now() { return 1; }\n'),
        ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`app/src/main/java/org/acme/core/Extra${i}.java`, java('org.acme.core', `Extra${i}`)])),
        'app/src/main/java/org/acme/http/Server.java': java('org.acme.http', 'Server', '  public int serve() { return new org.acme.core.Engine().run(); }\n'),
        'app/src/main/java/org/acme/http/routes/Users.java': users(1),
        'app/src/main/java/org/acme/http/routes/Orders.java': java('org.acme.http.routes', 'Orders'),
        'app/src/test/java/org/acme/core/EngineTest.java': java('org.acme.core', 'EngineTest', '  @Test public void runs() { new Engine().run(); }\n'),
        'tools/gen/main.go': 'package main\nfunc main() {}\n',
        'README.md': '# Acme\n',
    });
    const head = 'Repository map: 17 files that hold code, by directory; what changes most often and is used most is named first. 1 test file and 1 documentation file are left out. `outline` with a directory as path lists it.';
    const map = async (args) => { const it = new CodeIntel({ root: root4 }); try { await it.open(); return await callTool(it, 'outline', args); } finally { it.close(); } };
    try {
        // every file fits: the map of every file, as before
        assert.match(await map({ max_tokens: 300 }), /^Repository map: every indexed file that holds code/);
        // they do not: a line per directory, the directories that only lead to `org/acme` written as one name; what
        // other files use comes first (Engine, which the server and a test use, then Clock, which Engine does)
        const wide = await map({ max_tokens: 150 });
        assert.equal(wide, [
            head,
            './: build.sh',
            'app/src/main/java/org/acme/core/ (12): Engine.java, Clock.java, Extra0.java, Extra1.java, Extra2.java, Extra3.java, Extra4.java, Extra5.java, Extra6.java, Extra7.java, Extra8.java, Extra9.java',
            'app/src/main/java/org/acme/http/: Server.java',
            'app/src/main/java/org/acme/http/routes/ (2): Orders.java, Users.java',
            'tools/gen/: main.go',
        ].join('\n'));
        // less room: the directory that holds less stays one line, naming those under it with how many files each holds,
        // and a line that could not name everything says so
        const tighter = await map({ max_tokens: 120 });
        assert.equal(tighter, [
            head,
            './: build.sh',
            'app/src/main/java/org/acme/core/ (12): Engine.java, Clock.java, Extra0.java, Extra1.java, Extra2.java, Extra3.java, Extra4.java, Extra5.java, Extra6.java, Extra7.java, Extra8.java, …',
            'app/src/main/java/org/acme/http/ (3): routes/ 2, …',
            'tools/gen/: main.go',
        ].join('\n'));
        assert.ok(tighter.length <= 480);
        assert.equal(await map({ max_tokens: 100 }), [head, './: build.sh', 'app/src/main/java/org/acme/ (15): core/ 12, http/ 3', 'tools/gen/: main.go'].join('\n'));
        assert.equal(await map({ max_tokens: 80 }), [head, './ (17): app/src/main/java/org/acme/ 15, build.sh, tools/gen/ 1'].join('\n'));
        // the map of a directory is made the same way
        assert.equal(await map({ path: 'app/src/main/java/org/acme/http', max_tokens: 40 }),
            'Map of app/src/main/java/org/acme/http/: 3 files that hold code, by directory; what changes most often and is used most is named first. `outline` with a directory as path lists it.\napp/src/main/java/org/acme/http/ (3): …');
        // what the history changed is the work: two commits on Users.list, and it is named before the file beside it
        for (const v of [2, 3]) {
            writeFile(root4, 'app/src/main/java/org/acme/http/routes/Users.java', users(v));
            for (const a of [['add', '-A'], ['commit', '-qm', `list the users of page ${v}`]]) assert.equal(spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: root4 }).status, 0);
        }
        assert.match(await map({ max_tokens: 150 }), /^app\/src\/main\/java\/org\/acme\/http\/routes\/ \(2\): Users\.java, Orders\.java$/m);
    } finally { rmrf(root4); }
});

test('symbols nothing tells apart are equally central: which was indexed first says nothing about them', async () => {
    const root3 = makeRepo({
        'a/first.js': 'export function alpha() { return 1; }\nexport function beta() { return 2; }\n',
        'm/user.js': `import { beta } from '../a/first.js';\nexport function uses() { return beta(); }\n`,
        'z/last.js': 'export function gamma() { return 3; }\nexport function delta() { return 4; }\n',
    });
    const it = new CodeIntel({ root: root3 });
    try {
        await it.open();
        const central = it.centrality();
        const of = (name) => central.get(it.store.get('SELECT id FROM symbols WHERE name = ?', name).id);
        assert.equal(of('alpha'), of('gamma'));
        assert.equal(of('gamma'), of('delta'));
        assert.ok(of('beta') > of('alpha'), 'what something calls is more central than what nothing does');
        // and where the scores are equal, a map names a file's definitions as they are written
        assert.match(await callTool(it, 'outline', {}), /^z\/last\.js: gamma, delta$/m);
    } finally { it.close(); rmrf(root3); }
});

test('a long function that holds the words of a described change is not buried under short ones, and a file past its cap is not sent last', async () => {
    // one long function mentions every word of the query once, among much else; short functions repeat one word each
    const filler = (p) => Array.from({ length: 23 }, (_, i) => `  const ${p}${i} = compute${i}(input, ${i});`).join('\n');
    const long = `export function handleUpload(input) {\n${filler('step')}\n  if (!input.boundary) throw new Error('multipart payload without a boundary marker');\n${filler('later')}\n  return input;\n}\n`;
    const short = ['multipart', 'payload', 'boundary', 'marker'].map((w, i) => [`src/w${i}.ts`, `export function pick${i}(x) { return x.${w}; }\nexport function other${i}(x) { return x; }\n`]);
    // a file with five functions about one subject, and one weaker match in each of six other files
    const five = Array.from({ length: 5 }, (_, i) => `/** Evict expired sessions from the store, pass ${i}. */\nexport function evictSessions${i}(store) { return store.sessions.filter(s => !s.expired); }\n`).join('');
    const other = Array.from({ length: 6 }, (_, i) => [`src/misc/m${i}.ts`, `export function touch${i}(store) { return store.sessions; }\n`]);
    const repo = makeRepo({ 'src/upload.ts': long, 'src/sessions.ts': five, ...Object.fromEntries(short), ...Object.fromEntries(other) });
    const it = new CodeIntel({ root: repo });
    try {
        await it.open();
        const names = (q) => it.search.search(q, { limit: 10 }).results.map(r => it.sym(r.id).qname);
        assert.equal(names('multipart payload when the boundary marker is missing')[0], 'handleUpload');
        const sessions = names('evict the expired sessions from the store');
        assert.equal(sessions.slice(0, 5).filter(n => n.startsWith('evictSessions')).length, 5, sessions.join(' '));
    } finally { it.close(); rmrf(repo); }
});

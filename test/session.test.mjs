/**
 * What a session itself changed (src/cli/session.mjs): against how it found the repository, whatever else moved in it. And the
 * hook that, when it changed code, asks the agent to go over it before it stops.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { noteStart, changedInSession, isCode, onlyLooked } from '../src/cli/session.mjs';
import { askResident } from '../src/cli/resident.mjs';
import { makeRepo, writeFile, commitAll, rmrf } from './helpers.mjs';

// git is given a minute, not a hook's 2 s: on a loaded runner (Windows) a slow git would read as "nothing changed"
const later = () => Date.now() + 60_000;
const WHO = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'merge.conflictStyle=merge'];
/** A repository on branch `work`, one commit past `main`, and git in it. */
function scene() {
    const root = makeRepo({ 'long.js': `one\n${'x\n'.repeat(20)}last\n`, 'a.js': 'a\n', 'b.js': 'b\n', 'c.js': 'c\n', 'a.test.js': 't\n', 'notes.md': 'n\n' });
    const git = (...a) => { const r = spawnSync('git', [...WHO, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}${r.stdout}`); return r.stdout.trim(); };
    const commit = (file, text, message = file) => { writeFile(root, file, text); git('add', '-A'); git('commit', '-q', '-m', message); };
    git('branch', '-M', 'main');
    git('checkout', '-q', '-b', 'work');
    writeFile(root, 'long.js', `one before the session\n${'x\n'.repeat(20)}last\n`);
    commit('b.js', 'b before the session\n');
    return { root, git, commit, write: (f, t) => writeFile(root, f, t), changes: async (start) => (await changedInSession(root, start, later())).sort() };
}
/** Somebody else commits `files` to main, in a working tree of their own. */
function mainMoves(s, files = { 'c.js': 'c of somebody else\n' }) {
    const theirs = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-theirs-'));
    try {
        s.git('worktree', 'add', '-q', '--force', theirs, 'main');
        for (const [f, text] of Object.entries(files)) writeFile(theirs, f, text);
        s.git('-C', theirs, 'add', '-A'); s.git('-C', theirs, 'commit', '-q', '-m', 'theirs');
        s.git('worktree', 'remove', '--force', theirs);
    } finally { rmrf(theirs); }
}

test('a session: what it wrote and committed, not what was edited before it', async () => {
    const s = scene();
    try {
        s.write('notes.md', 'edited before\n'); s.write('draft.js', 'new before\n');
        const start = await noteStart(s.root, later());
        assert.deepEqual(await s.changes(start), []);
        s.write('a.js', 'a now\n'); s.write('new.js', 'x\n');
        s.git('add', 'a.js'); // staged or not is the same
        assert.deepEqual(await s.changes(start), ['a.js', 'new.js']);
        s.write('notes.md', 'edited by both\n'); fs.rmSync(path.join(s.root, 'c.js')); fs.rmSync(path.join(s.root, 'draft.js'));
        assert.deepEqual(await s.changes(start), ['a.js', 'c.js', 'new.js', 'notes.md']);
        s.git('add', '-A'); s.git('commit', '-q', '-m', 'mine'); s.git('commit', '-q', '--amend', '-m', 'mine, said better');
        assert.deepEqual(await s.changes(start), ['a.js', 'c.js', 'new.js', 'notes.md']);
        s.write('a.js', 'a\n'); // put back as it was
        assert.ok(!(await s.changes(start)).includes('a.js'));
    } finally { rmrf(s.root); }
});

test('a session: moves of HEAD bring the work of others, and lose none of its own', async () => {
    const moves = {
        'a new branch after a commit': (s) => { s.commit('a.js', 'mine\n'); s.git('checkout', '-q', '-b', 'later'); },
        'a stash and back': (s) => { s.commit('a.js', 'mine\n'); s.write('b.js', 'more\n'); s.git('stash', '-q'); s.git('stash', 'pop', '-q'); s.git('checkout', '-q', '--', 'b.js'); },
        'a rebase onto the work of others': (s) => { s.commit('a.js', 'mine\n'); mainMoves(s); s.git('rebase', '-q', 'main'); },
        'a pull with rebase': (s) => { s.commit('a.js', 'mine\n'); mainMoves(s); s.git('pull', '-q', '--rebase', '.', 'main'); },
        'a merge': (s) => { s.commit('a.js', 'mine\n'); mainMoves(s); s.git('merge', '-q', '--no-edit', 'main'); },
        'a pull with a merge': (s) => { s.commit('a.js', 'mine\n'); mainMoves(s); s.git('pull', '-q', '--no-rebase', '--no-edit', '.', 'main'); },
        'a merge resolved by hand': (s) => {
            s.commit('a.js', 'mine\n'); mainMoves(s, { 'b.js': 'b of somebody else\n', 'c.js': 'c of somebody else\n' });
            assert.notEqual(spawnSync('git', [...WHO, 'merge', '-q', 'main'], { cwd: s.root }).status, 0);
            s.git('checkout', '-q', '--ours', 'b.js'); s.git('add', '-A'); s.git('commit', '-q', '-m', 'merge');
        },
        'a commit undone and made again': (s) => { s.commit('a.js', 'mine, first\n'); s.git('reset', '-q', '--soft', 'HEAD~1'); s.commit('a.js', 'mine\n'); },
    };
    for (const [name, move] of Object.entries(moves)) {
        const s = scene();
        try {
            const start = await noteStart(s.root, later());
            move(s);
            assert.deepEqual(await s.changes(start), ['a.js'], name);
        } finally { rmrf(s.root); }
    }
});

test('a session that changed nothing is not given the work of others', async () => {
    const moves = {
        'another branch': (s) => { s.git('checkout', '-q', 'main'); },
        'a branch named like a step of a rebase': (s) => { s.git('branch', 'x(pick)', 'main'); s.git('checkout', '-q', 'x(pick)'); },
        'a rebase that joins, in one file, commits made before with those of others': (s) => { mainMoves(s, { 'long.js': `one\n${'x\n'.repeat(20)}last of somebody else\n` }); s.git('rebase', '-q', '--autostash', 'main'); },
        'a rebase of commits made before': (s) => { mainMoves(s); s.git('rebase', '-q', '--autostash', 'main'); },
        'a pull': (s) => { s.git('checkout', '-q', '-b', 'behind', 'main'); mainMoves(s); s.git('checkout', '-q', 'behind'); s.git('pull', '-q', '.', 'main'); },
        'a stash of what the user had edited, and back': (s) => { s.git('stash', '-q'); s.git('stash', 'pop', '-q'); },
        "a user's commit taken apart": (s) => { s.git('stash', '-q'); s.git('reset', '-q', 'HEAD~1'); },
        'a stash and back where git writes the ends of the lines its own way': (s) => { s.git('config', 'core.autocrlf', 'true'); s.git('stash', '-q'); s.git('stash', 'pop', '-q'); },
        'a detached commit': (s) => { s.git('checkout', '-q', '--detach', 'main'); },
        'a worktree inside this one': (s) => { s.git('worktree', 'add', '-q', path.join(s.root, 'inside'), 'main'); },
    };
    for (const [name, move] of Object.entries(moves)) {
        const s = scene();
        try {
            s.write('notes.md', 'the user was here\n');
            const start = await noteStart(s.root, later());
            move(s);
            assert.deepEqual(await s.changes(start), [], name);
        } finally { rmrf(s.root); }
    }
});

test('a session whose start cannot be known is not followed', async () => {
    const s = scene(), other = makeRepo({ 'a.js': 'a\n' }), unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-unborn-'));
    try {
        const start = await noteStart(s.root, later());
        s.commit('a.js', 'mine\n');
        assert.deepEqual(await changedInSession(s.root, null, later()), []);
        assert.deepEqual(await changedInSession(other, start, later()), [], 'it moved to another repository');
        const clone = path.join(other, 'clone');
        s.git('clone', '-q', s.root, clone); writeFile(clone, 'b.js', 'of the user, in the clone\n');
        assert.deepEqual(await changedInSession(clone, start, later()), [], 'and to a clone of this one');
        rmrf(clone);
        fs.rmSync(path.join(s.root, '.git/logs'), { recursive: true });
        assert.deepEqual(await s.changes(start), [], 'no log of HEAD');
        spawnSync('git', ['init', '-q', unborn]);
        assert.equal(await noteStart(unborn, later()), null);
        for (let i = 0; i < 301; i++) fs.writeFileSync(path.join(other, `f${i}.js`), 'x');
        assert.equal(await noteStart(other, later()), null, 'too much was edited before it');
    } finally { rmrf(s.root); rmrf(other); rmrf(unborn); }
});

test('onlyLooked: a transcript whose calls read and searched, and nothing else', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-transcript-')), file = path.join(dir, 't.jsonl');
    const line = (name) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input: { file_path: 'a.js' } }] } });
    const said = (...names) => { fs.writeFileSync(file, names.map(line).join('\n') + '\n'); return onlyLooked(file); };
    try {
        assert.equal(said('Read', 'Grep'), true);
        assert.equal(said('Read', 'Edit'), false);
        assert.equal(said('Bash'), false);
        assert.equal(said('mcp__x__write'), false);
        assert.equal(said('mcp__graph-indexer__search_code', 'mcp__plugin_graph-indexer_graph-indexer__find_references', 'Skill', 'TaskCreate', 'BashOutput'), true, 'its own reading tools and the harmless ones look');
        assert.equal(said('mcp__graph-indexer__search_code', 'mcp__graph-indexer__rename_symbol'), false, 'it may write');
        fs.writeFileSync(file, '{"some":"other format","tool":"Edit"}\n');
        assert.equal(onlyLooked(file), false);
        assert.equal(onlyLooked(path.join(dir, 'none')), false);
        assert.equal(onlyLooked(undefined), false);
    } finally { rmrf(dir); }
});

test('isCode: neither tests, nor documents, data or pictures, whatever the language', () => {
    const is = (...paths) => paths.map(isCode);
    assert.deepEqual(is('src/a.ts', 'src/page.vue', 'styles/a.css', 'Dockerfile', 'src/test_utils/a.py'), [true, true, true, true, true]);
    assert.deepEqual(is('src/a.test.ts', 'tests/fixtures/x.json', 'pkg/a_test.go', 'docs/a.md', 'README.rst', 'i18n/en.po', 'package.json', 'Cargo.lock', 'go.sum', 'res/values-es/strings.xml', 'assets/logo.png'), Array(11).fill(false));
    // what a machine leaves, and the files with no behaviour
    assert.deepEqual(is('.DS_Store', 'out.log', 'nohup.out', 'core.db', '__pycache__/a.pyc', 'src/a.js.orig', '.gitignore', 'LICENSE', 'CHANGELOG', 'CHANGELOG.md', '.env', 'app/.env.local'), Array(12).fill(false));
    assert.deepEqual(is('Dockerfile', 'Makefile', 'db/schema.sql', 'src/environment.ts', 'src/changelog.ts', '.github/scripts/run.sh'), Array(6).fill(true));
});

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');
/**
 * A session's hooks in `root`: `start`, which says nothing, and `stop`, what it says when the agent is about to finish (null: nothing).
 * (A long deadline: on a loaded machine a `stop` past its 3 s says nothing, which these tests would read as a wrong answer.)
 * `env`: more of the hooks' environment.
 */
function hooks(root, env = {}) {
    const id = `reminder-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const hook = (event, name, more) => {
        const r = spawnSync(process.execPath, [BIN, 'hook', event], { input: JSON.stringify({ cwd: root, session_id: id, hook_event_name: name, ...more }), encoding: 'utf8', env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0', GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000', ...env } });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
    };
    return {
        start: (source = 'startup') => assert.equal(hook('session-start', 'SessionStart', { source }), null),
        stop: (more = {}) => { const said = hook('stop', 'Stop', { stop_hook_active: false, last_assistant_message: 'Done.', ...more }); if (said) assert.equal(said.hookEventName, 'Stop'); return said?.additionalContext ?? null; },
    };
}

test('hook stop: a session that changed code is asked to go over it, and only that one', () => {
    const root = makeRepo({ 'cart.js': 'export const n = 1;\n', 'mail.js': 'export const m = 1;\n', 'notes.md': '# Notes\n' }), a = hooks(root);
    const transcript = path.join(root, '.git', 't.jsonl');
    try {
        writeFile(root, 'mail.js', 'export const m = 2;\n'); // the user's, from before
        a.start();
        assert.equal(a.stop(), null, 'it changed nothing');
        writeFile(root, 'notes.md', '# Notes\n\nMore.\n');
        assert.equal(a.stop(), null, 'nor any code');
        writeFile(root, 'cart.js', 'export const n = 2;\n');
        fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }) + '\n');
        assert.equal(a.stop({ transcript_path: transcript }), null, 'it only read: the user went on working');
        assert.equal(a.stop({ stop_hook_active: true }), null, 'it is already going on because of a hook');
        assert.equal(a.stop({ last_assistant_message: 'The total is fixed. Should it include the tax?' }), null, 'a question is not the end');
        for (const asked of ['どちらにしますか？', 'Which one?\n1. a\n2. b', 'Which one?\n\n- a\n- b\n', 'Should I use `retry`?`', 'Seguimos con «esto»?»', 'Shall I go on? 🙂', 'هل تريد المتابعة؟']) {
            assert.equal(a.stop({ last_assistant_message: asked }), null, `a question: ${asked}`);
        }
        commitAll(root, 'by the agent');
        const said = a.stop();
        assert.match(said, /^Before you finish\. Go over the change as a maintainer of this repository would:\n1\. The request, sentence by sentence/);
        assert.match(said, /\n2\. What goes with the change: tests for the new behaviour; the documents, translations, changelogs and configuration that speak of what changed\.\n/);
        assert.match(said, /Then end with the summary of the whole change\.$/, 'whole');
    } finally { rmrf(root); }
});

test('hook stop: once a session, which goes on when it is compacted, and starts from what it finds when resumed or cleared', () => {
    const root = makeRepo({ 'cart.js': 'export const n = 0;\n' }), a = hooks(root), b = hooks(root);
    let n = 0;
    const edit = () => writeFile(root, 'cart.js', `export const n = ${++n};\n`);
    try {
        a.start(); edit(); a.start('compact');
        assert.ok(a.stop(), 'what it changed before it was compacted is its change');
        for (const source of ['compact', 'resume']) { a.start(source); edit(); assert.equal(a.stop(), null, `said already, before: ${source}`); }
        a.start('clear');
        assert.equal(a.stop(), null, 'what was there when it was cleared is not its change');
        edit();
        assert.ok(a.stop(), 'a cleared session is another');
        b.start(); edit(); b.start('resume');
        assert.equal(b.stop(), null, 'nor what the user did before it was resumed');
        edit();
        assert.ok(b.stop());
    } finally { rmrf(root); }
});

test('hook stop: said by one hook only when several run at once, as the ones of `init` and of the plugin do', async () => {
    const root = makeRepo({ 'cart.js': 'export const n = 0;\n' }), id = `at-once-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const hook = (event, more) => new Promise((resolve) => {
        // (a long deadline: five at once on a loaded runner can pass the 3 s, and then none says anything)
        const child = spawn(process.execPath, [BIN, 'hook', event], { env: { ...process.env, GRAPH_INDEXER_RESIDENT: '0', GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' }, stdio: ['pipe', 'pipe', 'ignore'] });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.on('close', () => resolve(out.trim()));
        child.stdin.end(JSON.stringify({ cwd: root, session_id: id, ...more }));
    });
    try {
        for (const source of ['startup', 'clear']) {
            await hook('session-start', { hook_event_name: 'SessionStart', source });
            writeFile(root, 'cart.js', `export const n = '${source}';\n`);
            const said = await Promise.all(Array.from({ length: 5 }, () => hook('stop', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' })));
            assert.equal(said.filter(Boolean).length, 1, source);
        }
    } finally { rmrf(root); }
});

/** A directory with a `git` that waits `seconds` before it runs the real one, first on a PATH. */
function slowGit(dir, seconds) {
    const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\nsleep ${seconds}\nexec ${real} "$@"\n`, { mode: 0o755 });
    return `${dir}${path.delimiter}${process.env.PATH}`;
}

test('hooks: when git is slow they end within their time and say nothing, session start and stop alike', { skip: process.platform === 'win32' }, () => {
    const root = makeRepo({ 'cart.js': 'export const n = 1;\n' }), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-slow-git-'));
    try {
        const env = { ...process.env, GRAPH_INDEXER_RESIDENT: '0', PATH: slowGit(bin, 1.5) };
        const id = `slow-${process.pid}`;
        const run = (event, name) => {
            const t = Date.now();
            const r = spawnSync(process.execPath, [BIN, 'hook', event], { input: JSON.stringify({ cwd: root, session_id: id, hook_event_name: name, stop_hook_active: false, last_assistant_message: 'Done.' }), encoding: 'utf8', env });
            return { ms: Date.now() - t, r };
        };
        for (const [event, name] of [['session-start', 'SessionStart'], ['stop', 'Stop']]) {
            const { ms, r } = run(event, name);
            assert.equal(r.status, 0);
            assert.equal(r.stdout, '', `${event} says nothing`);
            assert.ok(ms < 4000, `${event} took ${ms} ms`);
        }
    } finally { rmrf(root); rmrf(bin); }
});

test('hook stop: with GRAPH_INDEXER_HOOK_DEADLINE_MS set, git has that time too, and a slow one still gets its reminder', { skip: process.platform === 'win32' }, () => {
    const root = makeRepo({ 'cart.js': 'export const n = 1;\n' }), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-slow-git-'));
    try {
        // each call 0.4 s slower: the git work of `stop` takes past the 2 s it has without the variable
        const a = hooks(root, { PATH: slowGit(bin, 0.4) });
        a.start();
        writeFile(root, 'cart.js', 'export const n = 2;\n');
        assert.ok(a.stop(), 'the reminder, once git has answered');
    } finally { rmrf(root); rmrf(bin); }
});

test('hook stop: with GRAPH_INDEXER_HOOK_DEADLINE_MS set, a resident\'s git has that time too', { skip: process.platform === 'win32' }, async () => {
    const root = makeRepo({ 'cart.js': 'export const n = 1;\n' }), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-slow-git-'));
    const PATH = slowGit(bin, 0.4);
    // the resident runs without the variable: the time it gives git is the one the hook sends
    const env = { ...process.env, PATH };
    delete env.GRAPH_INDEXER_HOOK_DEADLINE_MS;
    const daemon = spawn(process.execPath, [BIN, 'daemon', '--repo', root], { stdio: 'ignore', env });
    try {
        const version = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), '..', 'package.json'), 'utf8')).version;
        for (let i = 0; i < 300 && !(await askResident(root, { op: 'ping' }, { version })); i++) await new Promise(r => setTimeout(r, 100));
        // only the resident answers: no fallback to the hook's own git
        const a = hooks(root, { PATH, GRAPH_INDEXER_RESIDENT: 'require' });
        a.start();
        writeFile(root, 'cart.js', 'export const n = 2;\n');
        assert.ok(a.stop(), 'the reminder, once the resident\'s git has answered');
    } finally {
        const gone = new Promise(r => (daemon.exitCode !== null ? r() : daemon.once('exit', r)));
        daemon.kill('SIGTERM');
        await gone;
        rmrf(root); rmrf(bin);
    }
});

test('hook stop: a deadline past what a timer can wait is the longest one, not none', () => {
    const root = makeRepo({ 'cart.js': 'export const n = 1;\n' }), a = hooks(root, { GRAPH_INDEXER_HOOK_DEADLINE_MS: '3000000000' });
    try {
        a.start();
        writeFile(root, 'cart.js', 'export const n = 2;\n');
        assert.ok(a.stop());
    } finally { rmrf(root); }
});

test('hooks: the process that answers them goes on answering while their git runs', { skip: process.platform === 'win32' }, async () => {
    const { handleHook } = await import('../src/cli/hook.mjs');
    const root = makeRepo({ 'cart.js': 'export const n = 1;\n' }), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-slow-git-'));
    const was = process.env.PATH;
    try {
        process.env.PATH = slowGit(bin, 0.4);
        let last = Date.now(), worst = 0;
        const tick = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; }, 20);
        await handleHook('session-start', { session_id: `loop-${process.pid}`, source: 'startup' }, { root, acquire: async () => null });
        clearInterval(tick);
        assert.ok(worst < 300, `the event loop was held for ${worst} ms`);
    } finally { process.env.PATH = was; rmrf(root); rmrf(bin); }
});

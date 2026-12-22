/**
 * What a session itself changed (src/cli/session.mjs): against how it found the repository, whatever else moved in it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { noteStart, sessionChanges, onlyLooked } from '../src/cli/session.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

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
    return { root, git, commit, write: (f, t) => writeFile(root, f, t), changes: async (start) => { const { files, present, base } = await sessionChanges(root, start); return { files: files.map(f => `${f.status} ${f.path}`).sort(), present: [...present].sort(), base }; } };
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
        const start = noteStart(s.root);
        assert.deepEqual((await s.changes(start)).files, []);
        s.write('a.js', 'a now\n'); s.write('new.js', 'x\n');
        s.git('add', 'a.js'); // staged or not is the same
        let now = await s.changes(start);
        assert.deepEqual(now.files, ['A new.js', 'M a.js']);
        assert.deepEqual(now.present, ['a.js', 'draft.js', 'new.js', 'notes.md'], 'what others changed is changed too');
        s.write('notes.md', 'edited by both\n'); fs.rmSync(path.join(s.root, 'c.js')); fs.rmSync(path.join(s.root, 'draft.js'));
        assert.deepEqual((await s.changes(start)).files, ['A new.js', 'D c.js', 'M a.js', 'M notes.md']);
        s.git('add', '-A'); s.git('commit', '-q', '-m', 'mine'); s.git('commit', '-q', '--amend', '-m', 'mine, said better');
        now = await s.changes(start);
        assert.deepEqual(now.files, ['A new.js', 'D c.js', 'M a.js', 'M notes.md']);
        assert.equal(now.base, start.head);
        s.write('a.js', 'a\n'); // put back as it was
        assert.ok(!(await s.changes(start)).files.includes('M a.js'));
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
            const start = noteStart(s.root);
            move(s);
            const now = await s.changes(start);
            assert.deepEqual(now.files, ['M a.js'], name);
            // the commit to set it against: the start, unless HEAD went somewhere else on the way
            if (/new branch|stash|undone/.test(name)) assert.equal(now.base, start.head, name);
            else assert.notEqual(now.base, start.head, name);
            assert.deepEqual(s.git('diff', '--name-only', now.base).split('\n').filter(f => f === 'c.js'), [], `${name}: what others did is not in the diff`);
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
        'a detached commit': (s) => { s.git('checkout', '-q', '--detach', 'main'); },
    };
    for (const [name, move] of Object.entries(moves)) {
        const s = scene();
        try {
            s.write('notes.md', 'the user was here\n');
            const start = noteStart(s.root);
            move(s);
            assert.deepEqual((await s.changes(start)).files, [], name);
        } finally { rmrf(s.root); }
    }
});

test('a session whose start cannot be known is not followed', async () => {
    const s = scene(), other = makeRepo({ 'a.js': 'a\n' }), unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-unborn-'));
    try {
        const start = noteStart(s.root);
        s.commit('a.js', 'mine\n');
        assert.deepEqual((await sessionChanges(s.root, null)).files, []);
        assert.deepEqual((await sessionChanges(other, start)).files, [], 'it moved to another repository');
        const clone = path.join(other, 'clone');
        s.git('clone', '-q', s.root, clone); writeFile(clone, 'b.js', 'of the user, in the clone\n');
        assert.deepEqual((await sessionChanges(clone, start)).files, [], 'and to a clone of this one');
        rmrf(clone);
        fs.rmSync(path.join(s.root, '.git/logs'), { recursive: true });
        assert.deepEqual((await s.changes(start)).files, [], 'no log of HEAD');
        spawnSync('git', ['init', '-q', unborn]);
        assert.equal(noteStart(unborn), null);
        for (let i = 0; i < 301; i++) fs.writeFileSync(path.join(other, `f${i}.js`), 'x');
        assert.equal(noteStart(other), null, 'too much was edited before it');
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
        fs.writeFileSync(file, '{"some":"other format","tool":"Edit"}\n');
        assert.equal(onlyLooked(file), false);
        assert.equal(onlyLooked(path.join(dir, 'none')), false);
        assert.equal(onlyLooked(undefined), false);
    } finally { rmrf(dir); }
});

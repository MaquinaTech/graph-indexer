/**
 * What a session itself changed in a repository. A session starts on a commit, with files somebody may have
 * edited already, and until it ends others go on working: the user, another session, a pull. What the hook at the end of
 * a change says is only true of the session's own work, so the start is noted (`noteStart`) and the change is told
 * from it: the files the session committed, by the log of HEAD, and the ones not committed yet, each only if it holds
 * something else than when the session started. Where that cannot be told, the answer is that nothing was changed.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitSync } from '../util/git.mjs';
import { DATA_DIR_NAME } from '../util/paths.mjs';
import { unsafeName } from '../util/safe-text.mjs';

const MAX_EDITED = 300;          // files edited before the session, over which it is not followed
const MAX_READ = 8 * 1024 * 1024; // of a file; a larger one is told by its size and time
const MOVES = 400;               // of HEAD, newest first

const out = (r) => (r.status === 0 ? String(r.stdout ?? '') : null);
const git = (root, ...args) => out(gitSync(root, args, { timeout: 4000, maxBuffer: 1 << 26 }));
const names = (text) => (text ?? '').split('\0').filter(p => p && !unsafeName(p) && !p.startsWith(DATA_DIR_NAME + '/'));
const headOf = (root) => git(root, 'rev-parse', '--verify', '-q', 'HEAD')?.trim() || null;
const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** What a file holds, as something to compare: '' when there is none. */
function contentOf(root, rel) {
    const file = path.join(root, rel);
    try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink()) return `link ${fs.readlinkSync(file)}`;
        if (!st.isFile() || st.size > MAX_READ) return `${st.size} ${st.mtimeMs}`;
        return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
    } catch { return ''; }
}

/** The files that are not as HEAD has them, new ones included. null: git cannot say. */
function editedFiles(root) {
    const changed = git(root, 'diff', '--relative', '--name-only', '--no-renames', '-z', 'HEAD', '--');
    const added = git(root, 'ls-files', '-z', '--others', '--exclude-standard');
    return changed == null || added == null ? null : [...new Set([...names(changed), ...names(added)])];
}

/** Where a session starts from: the commit, and what the files already edited hold. null when it cannot be followed. */
export function noteStart(root) {
    const head = headOf(root), edited = head && editedFiles(root);
    if (!edited || edited.length > MAX_EDITED) return null;
    return { root: realPath(root), head, edited: Object.fromEntries(edited.map(p => [p, contentOf(root, p)])) };
}

/** A commit by who wrote it, when and its subject: what a rebase keeps. */
const WRITTEN = '%at%x00%an%x00%s';
const REPLAYED = new Set(['pick', 'squash', 'fixup', 'reword', 'edit', 'continue']);

/**
 * How HEAD came from the session's start to where it is, by its log: the commits made on the way (`own`, newest first), and
 * `base`, the commit the last move that was none of them left it on (a checkout, a pull, a merge, a reset), or the start.
 * null: the start is not in the log.
 */
function movesSince(root, start, head) {
    if (head === start.head) return { base: head, own: [] };
    const log = git(root, 'reflog', 'show', '-n', String(MOVES), `--format=%H%x00%gs%x00${WRITTEN}%x01`, 'HEAD');
    if (!log) return null;
    const moves = log.split('\x01').map(l => l.replace(/^\n/, '').split('\0')).filter(m => m.length === 5).map(([sha, what, ...by]) => ({ sha, what, by: by.join('\0') }));
    let before = null; // the commits there were when the session started: a rebase makes them again
    const theirs = (by) => (before ??= new Set((git(root, 'log', '-n', '1000', `--format=${WRITTEN}`, start.head) ?? '').split('\n'))).has(by);
    const own = [];
    let base = null;
    for (const [i, { sha, what, by }] of moves.entries()) {
        if (sha === start.head) return { base: base ?? sha, own };
        if (sha === moves[i + 1]?.sha) continue; // it stayed where it was: a new branch, a stash, the end of a rebase
        const step = /^(?:rebase|pull)\b[^:]*\((\w+)\)/.exec(what)?.[1];
        const made = step ? REPLAYED.has(step) && !theirs(by) : /^(commit( \((initial|amend)\))?|cherry-pick|revert):/.test(what);
        if (made) own.push(sha); else base ??= sha;
    }
    return null;
}

/**
 * The session's own change, against how it found the repository.
 * @returns {{ base: string, files: { path: string, status: 'A'|'M'|'D', untracked: boolean }[], present: Set<string> }}
 *   `base`: the commit to set the change against; `present`: every file that is changed now, whoever did it
 */
export async function sessionChanges(root, start) {
    const none = { base: 'HEAD', files: [], present: new Set() };
    if (!start?.head || !start.edited || start.root !== realPath(root)) return none;
    const head = headOf(root), moves = head && movesSince(root, start, head);
    if (!moves) return none;
    const { changedFiles } = await import('../query/check.mjs');
    const now = changedFiles(root, 'HEAD');
    if (!now) return none;
    const present = new Set([...now.keys()].filter(p => !p.startsWith(DATA_DIR_NAME + '/')));
    if (moves.own.length) {
        const here = new Set((git(root, 'rev-list', '-n', '5000', 'HEAD', `^${start.head}`) ?? '').split('\n')); // not the ones a rebase or an amend made again
        for (const sha of moves.own) if (here.has(sha)) for (const p of names(git(root, 'diff-tree', '-r', '--root', '--no-commit-id', '--relative', '--name-only', '--no-renames', '-z', sha))) present.add(p);
    }
    if (!present.size) return { ...none, base: moves.base };
    // only what is not as the session found it: a file edited before by what it held, the others by the commit it started on
    const differs = new Set(names(git(root, 'diff', '--relative', '--name-only', '--no-renames', '-z', start.head, '--')));
    const there = new Set(names(git(root, 'ls-tree', '-r', '-z', '--name-only', start.head, '--', ...[...present].slice(0, 2000))));
    const files = [];
    for (const p of present) {
        const was = Object.hasOwn(start.edited, p) ? start.edited[p] : null, holds = contentOf(root, p);
        const untracked = !!now.get(p)?.untracked;
        if (was != null ? holds === was : !differs.has(p) && !(untracked && !there.has(p))) continue;
        files.push({ path: p, status: holds === '' ? 'D' : (was != null ? was !== '' : there.has(p)) ? 'M' : 'A', untracked });
    }
    return { base: moves.base, files, present };
}

// calls that change no file
const LOOKS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode']);
/** Whether a session's transcript has no call that could have changed a file: what is new in the tree is then somebody else's work. */
export function onlyLooked(transcript) {
    try {
        if (!transcript || fs.statSync(transcript).size > 64 * 1024 * 1024) return false;
        const text = fs.readFileSync(transcript, 'utf8');
        const calls = [...text.matchAll(/"type":"tool_use"(?:,"[a-z_]+":"[^"]{0,200}"){0,3}?,"name":"([^"]{1,200})"/g)].map(m => m[1]);
        // (a transcript written in another way than this expects says nothing)
        return text.includes('"type":"assistant"') && calls.length === text.split('"type":"tool_use"').length - 1 && calls.every(n => LOOKS.has(n));
    } catch { return false; }
}

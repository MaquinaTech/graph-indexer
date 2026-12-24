/**
 * What a session itself changed in a repository. A session starts on a commit, with files somebody may have
 * edited already, and until it ends others go on working: the user, another session, a pull. An agent is asked to go over
 * its own work and nobody else's, so the start is noted (`noteStart`) and the change is told
 * from it: the files the session committed, by the log of HEAD, and the ones not committed yet, each only if it holds
 * something else than when the session started. Where that cannot be told, the answer is that nothing was changed.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gitUntil } from '../util/git.mjs';
import { DATA_DIR_NAME } from '../util/paths.mjs';
import { unsafeName } from '../util/safe-text.mjs';

const MAX_EDITED = 300;          // files edited before the session, over which it is not followed
const MAX_READ = 8 * 1024 * 1024; // of a file; a larger one is told by its size and time
const MOVES = 400;               // of HEAD, newest first

/** The time all the git work of one hook has (the host waits for the hook): each call gets what is left, and past it git says nothing. */
export const GIT_BUDGET_MS = 2000;
const git = gitUntil;
// (`dir/` is another repository inside this one: a worktree, a clone)
const names = (text) => (text ?? '').split('\0').filter(p => p && !p.endsWith('/') && !unsafeName(p) && !p.startsWith(DATA_DIR_NAME + '/'));
const headOf = async (root, until) => (await git(root, until, 'rev-parse', '--verify', '-q', 'HEAD'))?.trim() || null;
const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** What a file holds, as something to compare: '' when there is none. Not how its lines end: git writes that its own way on Windows (core.autocrlf) when it puts a file back. */
function contentOf(root, rel) {
    const file = path.join(root, rel);
    try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink()) return `link ${fs.readlinkSync(file)}`;
        if (!st.isFile() || st.size > MAX_READ) return `${st.size} ${st.mtimeMs}`;
        return crypto.createHash('sha1').update(fs.readFileSync(file, 'latin1').replaceAll('\r\n', '\n'), 'latin1').digest('hex');
    } catch { return ''; }
}

/** The files that are not as HEAD has them, new ones included. null: git cannot say. */
async function editedFiles(root, until) {
    const changed = await git(root, until, 'diff', '--relative', '--name-only', '--no-renames', '-z', 'HEAD', '--');
    const added = await git(root, until, 'ls-files', '-z', '--others', '--exclude-standard');
    return changed == null || added == null ? null : [...new Set([...names(changed), ...names(added)])];
}

/** Where a session starts from: the commit, and what the files already edited hold. null when it cannot be followed. */
export async function noteStart(root, until = Date.now() + GIT_BUDGET_MS) {
    const head = await headOf(root, until), edited = head && await editedFiles(root, until);
    if (!edited || edited.length > MAX_EDITED) return null;
    return { root: realPath(root), head, edited: Object.fromEntries(edited.map(p => [p, contentOf(root, p)])) };
}

/** A commit by who wrote it, when and its subject: what a rebase keeps. */
const WRITTEN = '%at%x00%an%x00%s';
const REPLAYED = new Set(['pick', 'squash', 'fixup', 'reword', 'edit', 'continue']);

/**
 * The commits made between the session's start and where HEAD is, by HEAD's log: not the ones a checkout, a pull, a merge or a
 * reset left it on. null: the start is not in the log.
 */
async function commitsSince(root, until, start, head) {
    if (head === start.head) return [];
    const log = await git(root, until, 'reflog', 'show', '-n', String(MOVES), `--format=%H%x00%gs%x00${WRITTEN}%x01`, 'HEAD');
    if (!log) return null;
    const moves = log.split('\x01').map(l => l.replace(/^\n/, '').split('\0')).filter(m => m.length === 5).map(([sha, what, ...by]) => ({ sha, what, by: by.join('\0') }));
    // the commits there were when the session started: a rebase makes them again
    let before = null;
    if (moves.some(m => /^(?:rebase|pull)\b[^:]*\(\w+\)/.test(m.what))) before = new Set((await git(root, until, 'log', '-n', '1000', `--format=${WRITTEN}`, start.head) ?? '').split('\n'));
    const theirs = (by) => before.has(by);
    const own = [];
    for (const [i, { sha, what, by }] of moves.entries()) {
        if (sha === start.head) return own;
        if (sha === moves[i + 1]?.sha) continue; // it stayed where it was: a new branch, a stash, the end of a rebase
        const step = /^(?:rebase|pull)\b[^:]*\((\w+)\)/.exec(what)?.[1];
        if (step ? REPLAYED.has(step) && !theirs(by) : /^(commit( \((initial|amend)\))?|cherry-pick|revert):/.test(what)) own.push(sha);
    }
    return null;
}

/** The files the session itself changed: they do not hold what they did when it started (`start`, from noteStart). */
export async function changedInSession(root, start, until = Date.now() + GIT_BUDGET_MS) {
    if (!start?.head || !start.edited || start.root !== realPath(root)) return [];
    const head = await headOf(root, until), own = head && await commitsSince(root, until, start, head), edited = own && await editedFiles(root, until);
    if (!edited) return [];
    const files = new Set(edited);
    if (own.length) {
        const here = new Set((await git(root, until, 'rev-list', '-n', '5000', 'HEAD', `^${start.head}`) ?? '').split('\n')); // not the ones a rebase or an amend made again
        for (const sha of own) if (here.has(sha)) for (const p of names(await git(root, until, 'diff-tree', '-r', '--root', '--no-commit-id', '--relative', '--name-only', '--no-renames', '-z', sha))) files.add(p);
    }
    if (!files.size) return [];
    // a file edited before the session is told by what it held; the others, by the commit it started on
    const diff = await git(root, until, 'diff', '--relative', '--name-only', '--no-renames', '-z', start.head, '--');
    const tree = diff == null ? null : await git(root, until, 'ls-tree', '-r', '-z', '--name-only', start.head, '--', ...[...files].slice(0, 2000));
    if (tree == null) return []; // git did not say in time: not every file is held for a change
    const differs = new Set(names(diff)), there = new Set(names(tree));
    return [...files].filter(p => (Object.hasOwn(start.edited, p) ? contentOf(root, p) !== start.edited[p] : differs.has(p) || (!there.has(p) && contentOf(root, p) !== '')));
}

const TEST = /(^|\/)(tests?|__tests__|specs?|e2e|testdata|fixtures?|__snapshots__|testutil)(\/|$)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|(Test|Tests|Spec)\.(java|kt|cs|swift|scala)$/;
const DOC = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const DATA = /\.(json|jsonc|ya?ml|toml|po|pot|strings|xcstrings|arb|resx|properties|ini|cfg|tsv|csv|lockb?|sum|snap)$|(?:^|\/)res\/values[^/]*\/[^/]+\.xml$/i;
const MEDIA = /\.(png|jpe?g|gif|svg|ico|icns|webp|avif|mp4|webm|mp3|wav|woff2?|ttf|otf|pdf|zip|gz)$/i;
// what a machine or a tool leaves, and the files every repository has that hold no behaviour (files git ignores are never listed at all)
const NOISE = /(^|\/)(\.DS_Store|Thumbs\.db|nohup\.out|__pycache__|\.gitignore|\.gitattributes|\.editorconfig|\.env(\.[^/]*)?|(LICEN[CS]E|CHANGELOG|CHANGES|COPYING|NOTICE|AUTHORS)([._-][^/]*)?)(\/|$)|\.(log|out|db|sqlite3?|pyc|pyo|orig|rej|bak|swp|tmp)$/;
/** Whether a file is code, whatever its language: not a test, a document, data, a picture or what a tool leaves. */
export const isCode = (p) => ![TEST, DOC, DATA, MEDIA, NOISE].some(re => re.test(p));

// calls that change no file
const LOOKS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'ToolSearch', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode', 'Skill', 'BashOutput', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate']);
// graph-indexer's own tools read (rename_symbol writes only when asked to apply, so it is not one)
export const looks = (name) => LOOKS.has(name) || /^mcp__[\w-]*graph-indexer[\w-]*__(?!rename_symbol$)\w+$/.test(name);
/** Whether a session's transcript has no call that could have changed a file: what is new in the tree is then somebody else's work. */
export function onlyLooked(transcript) {
    try {
        if (!transcript || fs.statSync(transcript).size > 64 * 1024 * 1024) return false;
        const text = fs.readFileSync(transcript, 'utf8');
        const calls = [...text.matchAll(/"type":"tool_use"(?:,"[a-z_]+":"[^"]{0,200}"){0,3}?,"name":"([^"]{1,200})"/g)].map(m => m[1]);
        // (a transcript written in another way than this expects says nothing)
        return text.includes('"type":"assistant"') && calls.length === text.split('"type":"tool_use"').length - 1 && calls.every(looks);
    } catch { return false; }
}

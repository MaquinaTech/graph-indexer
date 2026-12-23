/**
 * What a repository's history says about its code.
 *
 * A commit is a description, in the words of whoever made it, of a change to some lines. One walk
 * over the first-parent history, newest to oldest, tells which of today's lines each commit wrote
 * or rewrote, and so which functions each description is about: the words people used for a
 * function when they changed it. Search reads them as evidence about the function next to its own
 * text (src/search/search.mjs): a task is described in the language of changes, not of code.
 *
 * The walk keeps, for every file, a map from the line numbers of the version at the cursor to the
 * line numbers of the working tree, as a sorted list of segments
 *
 *     { s, e, d, k }   lines s..e at the cursor  ->  SAME: line d + (line - s), moved but not rewritten
 *                                                    WAS:  d + (line - s), an older text of those lines
 *                                                    NEAR: line d, an older text of what line d replaced
 *                                                    GONE: nothing, deleted since
 *
 * and steps it over each commit with the commit's hunks: untouched lines keep their image, the old
 * side of a rewrite inherits the image of what replaced it, deleted lines have none. For the lines
 * still standing this names the commit `git blame --first-parent` names, but for the cases below; it
 * also keeps every earlier commit that wrote a line since rewritten. The patches come from one
 * `git log -p -U0`, read as it is produced: about a second for 5,000 commits of a 1,650-file
 * repository, where a blame of each file takes a minute and a half.
 *
 * Where it is not blame. A file is followed through its renames as the commit's diff pairs them:
 * blame pairs one file at a time, so where a commit renames a file and adds a second one like it,
 * blame follows both into the old file and the walk only the renamed one (the second begins at that
 * commit). A file git is told not to compare (the `binary` or `-diff` attribute, as lock files often
 * are) has no line history. One that git compared as binary at some commit has none before that
 * commit: the walk reads what the commits' diffs say, and that one says only that the file changed.
 * And a file whose name is not UTF-8 has none at all: the index could not hold its name either.
 *
 * Uncommitted changes are stepped over first, as a commit that says nothing, so the lines are the
 * ones the index holds (a file moved without git being told is a new file until it is committed).
 * A merge on the first-parent line stands for everything it brought, and says what the first line
 * of its body says (a pull request's title) and what its subject says beyond naming branches. When
 * the root is a subdirectory of the repository, only the commits that changed it are walked, and a
 * file moved into it from outside has no history before the move.
 *
 * Nothing a person wrote travels with the patches: the stream that is parsed holds hashes and diffs,
 * and what each commit says is read apart (a message could otherwise pass for a diff). Of a line only
 * its start is read, and of a message its first lines. What the walk holds is what the index holds
 * (a file of a commit that the index does not know is not kept) plus the line ranges it records, and
 * it ends at fixed amounts of what it reads, records and re-maps (MAX_BYTES, MAX_RANGES, MAX_STEPS):
 * the same commits whoever runs it, the newest ones, each read whole. The clock is only a last resort.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gitSync, gitStream, gitAtLeast, diffPath } from '../util/git.mjs';
import { tokenString } from '../search/tokenize.mjs';

export const HISTORY_VERSION = 2;
const MAX_COMMITS = 5000;   // first-parent commits walked
const MAX_BYTES = 1 << 28;  // patch text read
const MAX_RANGES = 1 << 20; // hunks and line ranges recorded: the walk's memory (5,000 commits of networkx take a fifth of it)
const MAX_STEPS = 1 << 24;  // segments re-mapped: a file in many pieces changed by many commits costs pieces x commits (there, a fifteenth)
const RETRY_MS = 600_000;    // a history that could not be read is tried again after this long
const BUDGET_MS = 10000;    // the last resort, in time
const MESSAGES_MS = 5000;   // and for the pass that reads what the commits say
const LINE = 1 << 14;       // characters read of a line: its start says what it is, and no path is longer
const SAID = 300;           // characters kept of what a commit says (a subject is a line, not an essay)
const MAX_FILES = 30;       // a commit over more indexed files than this is about no function in particular
const PER_DOC = 40;         // commits kept per callable and focus class
/** How focused a commit is, by the indexed files it changed: one or two, a few, many. */
const FOCUS = [2, 6, MAX_FILES];
/** The kinds of symbol a commit is said to be about. */
export const CALLABLE = "('function','method','constructor')";

const SAME = 1, NEAR = 2, WAS = 3, GONE = 0;

function imageOf(segs, x) {
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (segs[mid].e < x) lo = mid + 1; else hi = mid; }
    const g = segs[lo];
    if (!g || x < g.s || x > g.e || g.k === GONE) return 0;
    return g.k === NEAR ? g.d : g.d + (x - g.s);
}
function push(out, g) {
    const l = out[out.length - 1];
    if (l && l.e + 1 === g.s && l.k === g.k && (g.k === GONE || (g.k === NEAR ? l.d === g.d : l.d + (l.e - l.s) + 1 === g.d))) { l.e = g.e; return; }
    out.push(g);
}
/** The part of the map over lines a..b, re-based so that a becomes p. */
function slice(segs, a, b, p, out, as = null) {
    if (b < a) return;
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (segs[mid].e < a) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < segs.length && segs[i].s <= b; i++) {
        const g = segs[i];
        const s = Math.max(g.s, a), e = Math.min(g.e, b);
        if (e < s) continue;
        push(out, { s: p + (s - a), e: p + (e - a), d: g.k === NEAR || g.k === GONE ? g.d : g.d + (s - g.s), k: as != null && g.k === SAME ? as : g.k });
    }
}
/** The map of the parent's version, from the map of the commit's version and the commit's hunks [os, ol, ns, nl]. */
function stepBack(segs, hunks) {
    const out = [];
    let p = 1, x = 1; // the next line not yet mapped of the parent's version, and its counterpart in the commit's
    for (const [os, ol, ns, nl] of hunks) {
        const pEnd = ol > 0 ? os - 1 : os;
        if (pEnd >= p) slice(segs, x, x + (pEnd - p), p, out);
        if (ol > 0) {
            if (nl > 0) {
                // the old lines are an earlier text of the lines that replaced them
                slice(segs, ns, ns + Math.min(ol, nl) - 1, os, out, WAS);
                if (ol > nl) { const d = imageOf(segs, ns + nl - 1); push(out, { s: os + nl, e: os + ol - 1, d, k: d ? NEAR : GONE }); }
            } else push(out, { s: os, e: os + ol - 1, d: 0, k: GONE });
        }
        p = ol > 0 ? os + ol : os + 1;
        x = nl > 0 ? ns + nl : ns + 1;
    }
    slice(segs, x, Infinity, p, out);
    return out;
}

/**
 * A stream handed over in chunks, as the pieces `sep` ends: `onPiece` gets the first `cap` characters of each,
 * however long it is (a line of a patch may be a whole minified file).
 */
function pieces(sep, onPiece, cap = LINE) {
    let head = null; // the start of a piece whose end has not come
    return {
        feed(chunk) {
            let from = 0;
            for (;;) {
                const i = chunk.indexOf(sep, from);
                if (i < 0) {
                    if (head == null) head = chunk.slice(from, from + cap);
                    else if (head.length < cap) head += chunk.slice(from, from + cap - head.length);
                    return;
                }
                const piece = head == null ? chunk.slice(from, Math.min(i, from + cap)) : head.length < cap ? head + chunk.slice(from, Math.min(i, from + cap - head.length)) : head;
                head = null;
                from = i + 1;
                onPiece(piece);
            }
        },
        end() { if (head) onPiece(head); head = null; },
    };
}

const utf8 = (s) => Buffer.from(s, 'latin1').toString('utf8');
/** A path of a diff header, which arrives as bytes. Null for /dev/null, for a name that could forge output and for one that is not UTF-8. */
const gitPath = (p, prefixed) => diffPath(p, prefixed, true);

/**
 * Walk the history of `root` from `rev`: one commit, so that every pass reads the same history (a commit made while
 * the walk runs is then one more uncommitted change, not a change read twice).
 * @param {Set<string>} files  the paths the index holds
 * @returns {Promise<{ commits: Array<{ sha, subject, body, merge, root, files }>, touches: Map<string, number[][]>, stopped: boolean, timedOut: boolean } | null>}
 *   commits: newest first; `body` is the first line of the message's body, `files` the indexed files changed
 *   touches: path -> [commit index, first line, last line, standing] in working-tree lines, newest commit first;
 *   `standing` is 1 when the commit wrote those lines as they are now (what `git blame --first-parent` names), 0
 *   when it wrote an earlier text of them or deleted lines next to them. `stopped`: the walk ended at one of its
 *   bounds, `timedOut`: at the clock. Null when git cannot be read
 */
export async function walkHistory(root, files, { rev = 'HEAD', max = MAX_COMMITS, budgetMs = BUDGET_MS, maxBytes = MAX_BYTES, maxRanges = MAX_RANGES, maxSteps = MAX_STEPS, signal = null } = {}) {
    const commits = [];
    const touches = new Map();
    // path at the cursor -> { head, segs }, or null: no counterpart in the working tree. A path the index does not hold
    // has none unless the map says so, and is not written down: the map holds the paths of the index and, for each, the
    // one earlier name the walk is at
    const state = new Map();
    const get = (p) => {
        if (state.has(p)) return state.get(p);
        if (!files.has(p)) return null;
        const st = { head: p, segs: [{ s: 1, e: Infinity, d: 1, k: SAME }] };
        state.set(p, st);
        return st;
    };
    const put = (p, st) => { if (st == null && !files.has(p)) state.delete(p); else state.set(p, st); };
    const known = (p) => p != null && (files.has(p) || state.has(p));
    let cur = null, file = null, header = '', remOld = 0, remNew = 0;
    let held = 0, steps = 0, over = false;
    // A file neither side of which is known changes nothing here, and is not kept: a commit may change a million
    const closeFile = () => { if (file && !known(file.a) && !known(file.b)) cur.files.pop(); file = null; };
    const flush = () => {
        if (!cur) return;
        closeFile();
        const c = cur.ci >= 0 ? commits[cur.ci] : null;
        // Every file is read as the commit has it before any is written as its parent has it, so the order of the
        // files in the diff never matters: git prints a path twice when what it is changes (a symbolic link replaced
        // by a file is a deletion, then a creation, of the same path)
        const gone = [], parent = [];
        for (const f of cur.files) {
            const st = f.b != null && !f.deleted ? get(f.b) : null;
            if (st && f.hunks.length) steps += st.segs.length;
            if (st && c) {
                c.files++;
                let list = touches.get(st.head);
                if (!list) touches.set(st.head, (list = []));
                const before = list.length;
                for (const [, ol, ns, nl] of f.hunks) {
                    if (nl > 0) {
                        const tmp = [];
                        slice(st.segs, ns, ns + nl - 1, ns, tmp);
                        for (const g of tmp) if (g.k !== GONE) list.push([cur.ci, g.d, g.k === NEAR ? g.d : g.d + (g.e - g.s), g.k === SAME ? 1 : 0]);
                    } else if (ol > 0) {
                        // only deletions: the commit is about the lines around them
                        for (const x of [ns, ns + 1]) { const d = x > 0 ? imageOf(st.segs, x) : 0; if (d) list.push([cur.ci, d, d, 0]); }
                    }
                }
                held += list.length - before;
            }
            // The parent's version. A name the commit gave to a file was not this file before it: an older file of
            // that name is another file. So is the file under a name that cannot be read (f.a null). And where git
            // compared the file as binary, which lines the commit changed is not known: nothing is said of it before
            if (f.b != null && (f.created || f.a !== f.b)) gone.push(f.b);
            if (f.a != null) parent.push([f.a, st && !f.created && !f.binary ? { head: st.head, segs: f.hunks.length ? stepBack(st.segs, f.hunks) : st.segs } : null]);
        }
        for (const p of gone) put(p, null);
        for (const [p, st] of parent) put(p, st);
        cur = null;
        if (held > maxRanges || steps > maxSteps) over = true;
    };
    const structural = (l) => {
        if (l.startsWith('diff --git ')) {
            closeFile();
            header = l;
            file = { a: null, b: null, created: false, deleted: false, binary: false, live: false, hunks: [] };
            cur.files.push(file);
            return;
        }
        if (!file) return;
        if (l.startsWith('@@ ')) {
            const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
            if (!m) return;
            const h = [+m[1], m[2] === undefined ? 1 : +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
            remOld = h[1]; remNew = h[3];
            // only the hunks of a file with a counterpart in the working tree are kept: the rest are counted through
            if (file.live) { file.hunks.push(h); if (++held > maxRanges) over = true; }
        }
        else if (l.startsWith('--- ')) { const p = gitPath(l.slice(4), true); if (p != null) file.a = p; else file.created = file.created || l.slice(4).startsWith('/dev/null'); }
        else if (l.startsWith('+++ ')) {
            const p = gitPath(l.slice(4), true);
            if (p != null) file.b = p; else file.deleted = file.deleted || l.slice(4).startsWith('/dev/null');
            // the state is still the commit's side of every file (flush writes the parent's side of all of them at once)
            file.live = file.b != null && !file.deleted && get(file.b) != null;
        }
        else if (l.startsWith('rename from ')) file.a = gitPath(l.slice(12), false);
        else if (l.startsWith('rename to ')) file.b = gitPath(l.slice(10), false);
        else if (l.startsWith('new file mode')) file.created = true;
        else if (l.startsWith('deleted file mode')) file.deleted = true;
        else if (l.startsWith('Binary files ') || l.startsWith('GIT binary patch')) {
            // compared as binary: no hunks, and no `---`/`+++` lines either. The path is in the header, twice
            file.binary = true;
            if (file.a != null || file.b != null) return; // a rename: its lines named both
            const rest = header.slice(11), half = (rest.length - 1) / 2;
            const p = Number.isInteger(half) && rest[half] === ' ' ? gitPath(rest.slice(0, half), true) : null;
            if (p != null && p === gitPath(rest.slice(half + 1), true)) { if (!file.created) file.a = p; if (!file.deleted) file.b = p; }
        }
    };
    const patchLine = (l) => {
        if (remOld > 0 || remNew > 0) { // inside a hunk: a removed line may itself begin with "-- " or "++ "
            const c0 = l.charCodeAt(0);
            if (c0 === 0x2d) remOld--; else if (c0 === 0x2b) remNew--; else if (c0 !== 0x5c) { remOld = 0; remNew = 0; structural(l); }
            return;
        }
        structural(l);
    };

    // Hunks with no context, whatever the configuration says (diff.interHunkContext would join two hunks that are
    // close and print the lines between them), and the same text whoever runs it: the hashes whole (their short form
    // grows with the repository) and git's own way of comparing (a user's diff.algorithm or diff.indentHeuristic
    // would move lines from one commit to another)
    const PATCH = ['-M', '-U0', '--inter-hunk-context=0', '--no-color', '--relative', '--full-index', '--diff-algorithm=myers', '--indent-heuristic'];
    const t0 = Date.now();
    // uncommitted changes first: a commit that says nothing
    cur = { ci: -1, files: [] };
    const dirtyLines = pieces('\n', (l) => { if (!over) patchLine(l); });
    const dirty = await gitStream(root, ['diff', ...PATCH, rev, '--'], // `--`: a file may be named as the commit is
        (chunk, stop) => { dirtyLines.feed(chunk); if (over) stop(); }, { timeoutMs: budgetMs, signal });
    if (!dirty.ok || dirty.stopped) return null;
    dirtyLines.end();
    flush();
    if (over) return null; // uncommitted changes past a bound: the lines of the working tree cannot be placed

    let bytes = 0;
    const lines = pieces('\n', (l) => {
        if (over) return;
        if (l.charCodeAt(0) !== 0x1e) { if (cur) patchLine(l); return; }
        // a commit: its hash and its parents'. Only that line begins with this byte: a line of a patch begins with a
        // word of git's or with the sign of a hunk line, and no message is in the stream
        flush();
        const [sha, ...ps] = l.slice(1).split(' ').filter(Boolean);
        commits.push({ sha, subject: '', body: '', merge: ps.length > 1, root: ps.length === 0, files: 0 });
        cur = { ci: commits.length - 1, files: [] };
        remOld = 0; remNew = 0;
    });
    // A merge is read as its diff against its first parent: asked for by name where git knows the option (2.31; a
    // log.diffMerges of the user's would otherwise decide), and with -m before that. --root: the first commit's diff
    // too, whatever log.showRoot says. The pathspec: in a subdirectory, only the commits that changed it
    const r = await gitStream(root, ['log', '--first-parent', gitAtLeast(2, 31) ? '--diff-merges=first-parent' : '-m', '--root', '-p', ...PATCH,
        '--format=%x1e%H %P', '-n', String(max), rev, '--', '.'],
    (chunk, stop) => {
        // no more than maxBytes are read, however they arrive: where the walk ends does not depend on the chunks
        const room = maxBytes - bytes;
        bytes += chunk.length;
        lines.feed(room < chunk.length ? chunk.slice(0, Math.max(0, room)) : chunk);
        if (over || bytes > maxBytes) stop();
    }, { timeoutMs: Math.max(1, budgetMs - (Date.now() - t0)), signal });
    if (!r.ok || signal?.aborted) return null;
    // stopped: the commit being read is incomplete (past a bound, it is the one that began after the last one kept)
    if (r.stopped) { if (cur && cur.ci >= 0) commits.pop(); cur = null; }
    else { lines.end(); flush(); }

    // commits without their words say nothing: as if git could not be read
    if (commits.length && !(await readMessages(root, commits, rev))) return null;
    return { commits, touches, stopped: r.stopped, timedOut: r.timedOut };
}

/** What each commit of the walk says: its subject and the first line of its body (of a merge, the pull request's title). False when it could not all be read. */
async function readMessages(root, commits, rev) {
    const by = new Map(commits.map(c => [c.sha, c]));
    const records = pieces('\0', (rec) => {
        const [sha, subject = '', body = ''] = rec.split('\x1f');
        const c = by.get(sha.trim());
        if (!c) return;
        c.subject = utf8(subject).slice(0, SAID);
        c.body = (utf8(body).split('\n').map(l => l.trim()).find(Boolean) ?? '').slice(0, SAID);
    }, 4096);
    const r = await gitStream(root, ['log', '--first-parent', '-z', '--encoding=UTF-8', '--format=%H%x1f%s%x1f%b', '-n', String(commits.length), rev, '--', '.'], records.feed, { timeoutMs: MESSAGES_MS });
    if (!r.ok || r.stopped) return false;
    records.end();
    return true;
}

/** What a commit says it did, without what only identifies it. */
export function describeCommit(c) {
    let s = c.subject;
    // A merge names branches: what it brought is in the first line of its body (a pull request's title), and of its
    // subject only what is not those names says something (the branch, or a subject written for it)
    if (c.merge) s = `${c.body} ${s.replace(/^Merge pull request #\d+ from [^/\s]+\//i, '').replace(/^Merge (?:remote-tracking )?branch '?([^'\s]+)'?.*$/i, '$1')}`;
    return s.replace(/\(#\d+\)|#\d+|\bgh-\d+\b/gi, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Bring the history documents up to date with HEAD. Cheap when HEAD has not moved: one `git rev-parse`.
 * @returns {Promise<null | { commits: number, docs: number, ms: number, stopped: boolean, moved: number }>} null when
 *   nothing was done; `moved`: files that changed while the history was read, left for the next sync
 */
export async function syncHistory(indexer, opts = {}) {
    const { store, root } = indexer;
    if (process.env.GI_HISTORY === '0') return null;
    const head = gitSync(root, ['rev-parse', '--git-path', 'shallow', 'HEAD^{commit}']);
    const [edge, sha] = head.status === 0 ? head.stdout.split(/\r?\n/) : [];
    if (!sha) return null;
    // (where a shallow clone's history ends is part of what was read: `git fetch --unshallow` moves it and not HEAD)
    let ends = '';
    try { ends = ':' + crypto.createHash('sha1').update(fs.readFileSync(path.resolve(root, edge))).digest('hex').slice(0, 12); } catch { /* not a shallow clone */ }
    const stamp = `${HISTORY_VERSION}:${sha}${ends}`;
    const seen = store.getMeta('hist_head');
    if (seen === stamp) return null;
    const t0 = Date.now();
    const { retryMs = RETRY_MS, write = (fn) => fn() } = opts;
    if (seen?.startsWith(stamp + '!') && t0 - Number(seen.slice(stamp.length + 1)) < retryMs) return null;
    const indexed = new Map(store.all('SELECT path, size, mtime_ms, hash FROM files').map(f => [f.path, f]));
    const W = await walkHistory(root, new Set(indexed.keys()), { ...opts, rev: sha });
    // The history could not be read (no git; a partial clone, whose missing objects are never fetched; uncommitted
    // changes too large or too slow to step over; the commits' messages), or the clock stopped the walk before it had
    // read a commit: not tried again for a while, unless HEAD moves, and what an earlier walk found stays. A walk the
    // clock stopped later is written like any other: it holds the newest commits of this HEAD, and what an older HEAD's
    // walk held beyond them would never be brought up to date
    if (opts.signal?.aborted) return null;
    if (!W || (W.timedOut && !W.commits.length)) { await write(() => store.setMeta('hist_head', `${stamp}!${Date.now()}`)); return null; }
    return write(() => (opts.signal?.aborted ? null : writeHistory(indexer, { W, indexed, stamp, seen, t0 })));
}

/** What a walk found, by callable: a document of what its commits say, and which commits those are. */
function writeHistory(indexer, { W, indexed, stamp, seen, t0 }) {
    const { store, root } = indexer;
    const { commits, touches } = W;
    // how focused each commit is; one over too many files, or with no parent (the first commit, or the edge of a
    // shallow clone, which seems to have written everything before it), describes no function
    const focus = commits.map(c => (c.root || c.files > MAX_FILES ? -1 : FOCUS.findIndex(n => c.files <= n)));
    const text = new Map();
    const textOf = (ci) => { let t = text.get(ci); if (t === undefined) text.set(ci, (t = tokenString(describeCommit(commits[ci])))); return t; };
    const unchanged = (f) => { try { const st = fs.statSync(path.join(root, f.path)); return st.size === f.size && Math.floor(st.mtimeMs) === f.mtime_ms; } catch { return false; } };

    const docs = [];
    let moved = 0;
    for (const [file, list] of touches) {
        const was = indexed.get(file);
        if (!was) continue;
        const syms = store.all(`SELECT s.qname, s.start_line AS a, s.end_line AS b, f.hash FROM symbols s JOIN files f ON f.id = s.file_id
            WHERE f.path = ? AND s.kind IN ${CALLABLE} ORDER BY s.start_line, s.end_line DESC`, file);
        if (!syms.length) continue;
        // The walk placed the commits on the lines of the file as git read it, and the callables are where the index
        // read them: the same lines only if the file is still, on disk and in the index, the one indexed before the
        // walk began. A file that changed meanwhile (an editor, a checkout or a rebase under way) is left out
        if (syms[0].hash !== was.hash || !unchanged(was)) { moved++; continue; }
        // The innermost callable of each line and, for each callable, the one that holds it: one pass over the lines
        // with the callables open at each. One that ends before the next one does holds none of it but a line
        const last = syms.reduce((m, s) => Math.max(m, s.b), 0);
        const inner = new Int32Array(last + 2).fill(-1);
        const up = new Int32Array(syms.length).fill(-1);
        const open = [];
        for (let l = 1, k = 0; l <= last; l++) {
            for (; k < syms.length && syms[k].a <= l; k++) {
                while (open.length && syms[open[open.length - 1]].b < syms[k].b) open.pop();
                if (open.length) up[k] = open[open.length - 1];
                open.push(k);
            }
            while (open.length && syms[open[open.length - 1]].b < l) open.pop();
            inner[l] = open.length ? open[open.length - 1] : -1;
        }
        const per = syms.map(() => null); // callable -> Set of commit indexes
        for (const [ci, a, b] of list) {
            if (focus[ci] < 0) continue;
            for (let l = Math.max(1, a), prev = -2; l <= b && l <= last; l++) {
                const i = inner[l];
                if (i === prev) continue;
                prev = i;
                // up to the first callable that holds the commit already: the ones around it then do too
                for (let j = i; j >= 0 && !per[j]?.has(ci); j = up[j]) (per[j] ??= new Set()).add(ci);
            }
        }
        const byName = new Map(); // overloads and re-declarations share a qualified name: one document
        syms.forEach((s, i) => { if (per[i]) { const set = byName.get(s.qname); if (set) for (const ci of per[i]) set.add(ci); else byName.set(s.qname, per[i]); } });
        for (const [qname, set] of byName) {
            const cols = [[], [], []];
            for (const ci of [...set].sort((x, y) => x - y)) { const col = cols[focus[ci]]; if (col.length < PER_DOC) col.push(textOf(ci)); }
            docs.push({ path: file, qname, commits: set.size, cols: cols.map(c => c.join(' . ')), set });
        }
    }
    // Files that changed under the walk have no document: the walk is made once more at the next sync, which will have
    // indexed them again, and no more than once for a HEAD (a file that never stays still would have it made for ever)
    const again = moved > 0 && seen !== `${stamp}?`;
    store.tx(() => {
        store.run('DELETE FROM hist_docs');
        store.run('DELETE FROM hist_touch');
        store.run("INSERT INTO hist_fts(hist_fts) VALUES ('delete-all')");
        let id = 0;
        for (const d of docs) {
            id++;
            store.run('INSERT INTO hist_docs(id, path, qname, commits) VALUES (?, ?, ?, ?)', id, d.path, d.qname, d.commits);
            d.cols.forEach((body, k) => { if (body) store.run('INSERT INTO hist_fts(rowid, body) VALUES (?, ?)', id * 4 + k, body); });
            for (const ci of d.set) store.run('INSERT INTO hist_touch(doc, c) VALUES (?, ?)', id, ci);
        }
        store.setMeta('hist_head', again ? `${stamp}?` : stamp);
        store.setMeta('hist_commits', String(commits.length));
    });
    indexer.version++;
    return { commits: commits.length, docs: docs.length, ms: Date.now() - t0, stopped: W.stopped, moved };
}

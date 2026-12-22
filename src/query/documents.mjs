/**
 * Which documents a change should have updated. A document describes behaviour in words, so no reference leads
 * from the code to it; what does is the document's own text, its path, and how often past commits changed it along
 * with the same files. A small linear model weighs the four, fitted on past commits of eleven repositories and judged
 * on the one left out each time: the document a commit did update comes first three times in four.
 *
 *   words    its closest passage by BM25 to the words that describe the change (the agent's closing message)
 *   first    whether that makes it the closest document of all, or the second, or the tenth
 *   names    the names it shares with the changed lines, by how few documents hold them
 *   paths    the words its path shares with the paths changed
 *   custom   the share of the recent commits to those files, or their directories, that changed it too
 *
 * The model says how likely a document is part of the change, and names the ones above `likely`: something for four in
 * five of the changes that did update a document and for one in three of the ones that did not. Whether a document
 * is out of date, only reading the passage tells.
 */
import path from 'node:path';
import { gitSync } from '../util/git.mjs';
import { readRepoFile } from '../util/paths.mjs';
import { kindOfFile, together } from './companions.mjs';

const WEIGHTS = { words: 1.93, first: 1.76, names: 0.17, paths: 0.56, custom: 6.85, bias: -6.61, likely: 0.15, max: 3 };
// a repository with little history: what the document says is all there is to go by, and names fewer
const BY_CONTENT = { words: 1.71, first: 3.25, names: 0.38, paths: 0.8, custom: 0, bias: -5.95, likely: 0.25, max: 1 };
export const KNOWN = 100;   // commits from which the history counts
const MAX_TEXT = 6_000_000; // characters of documentation read
const MAX_DIFF = 400_000;   // characters of changed lines read for names
const MAX_NAMES = 800;      // names looked up in the documents, those of code before those of data (a rewritten catalog has thousands)
const CUSTOM_MIN = 3;       // commits to a file or directory below which its custom is not known

const DOCUMENT = /\.(md|mdx|markdown)$/i;
const CHANGE_LOG = /(^|\/)(CHANGELOG|CHANGES|HISTORY|NEWS|RELEASES?|RELEASE[-_]NOTES)[^/]*$/i;
// a translation of another document: README.zh-CN.md, docs/ja/guide.md
const TRANSLATED = /\.[a-z]{2}(-[A-Za-z]{2,4})?\.(md|mdx|markdown)$|(^|\/)(zh|ja|ko|es|fr|de|pt|ru|it|tr|vi|ar|hi|pl|uk|id)([-_][A-Za-z]{2,4})?\//;

/** Whether a file is a document that describes the project: not a log of changes, nor a translation of another. */
export const describes = (p) => DOCUMENT.test(p) && !CHANGE_LOG.test(p) && !TRANSLATED.test(p) && kindOfFile(p) === 'doc';

const STOP = new Set(('the a an and or of to in for on with when so that it is are be this from at by as not no its if we i my our you your can could would should please make sure want need '
    + 'like have has had do does did then than but was were will just still now right only also them they there their which who what how why where into out up down over under before after while about more most less some any all each every other same new old').split(' '));
const ENDINGS = ['ings', 'ing', 'ies', 'ied', 'ed', 'es', 's', 'ly', 'er', 'ion', 'ions', 'ment'];
const stems = new Map();
function stem(w) {
    let s = stems.get(w);
    if (s === undefined) {
        const e = ENDINGS.find(x => w.endsWith(x) && w.length - x.length >= 4);
        s = e ? w.slice(0, -e.length) : w;
        if (stems.size > 100_000) stems.clear();
        stems.set(w, s);
    }
    return s;
}
/** The words of a text or of an identifier, in lower case, without endings. */
function words(text) {
    const out = [];
    for (const w of text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z][a-z0-9]+/g) ?? []) if (!STOP.has(w)) out.push(stem(w));
    return out;
}

/** The passages of a document: from each heading to the next, whatever its level. */
function passages(text) {
    const out = [], lines = text.split('\n');
    let from = 0, fence = false;
    const close = (to) => { const body = lines.slice(from, to).join('\n'); if (body.trim().length > 20) out.push({ line: from + 1, heading: lines[from].replace(/^#+\s*/, '').replace(/[`*]/g, '').trim(), text: body }); };
    for (let i = 0; i < lines.length; i++) {
        if (/^ {0,3}(```|~~~)/.test(lines[i])) fence = !fence;
        if (!fence && i > from && /^#{1,6} /.test(lines[i])) { close(i); from = i; }
    }
    close(lines.length);
    return out;
}

const NAME = /[A-Za-z_$][\w$]*(?:[-.][A-Za-z_$][\w$]*)*/g;
/** Written like the name of something in code: `sendToUser`, `EXA_API_KEY`, `max-tokens`, `agent.search`. */
const looksNamed = (w) => w.length >= 5 && w.length <= 80 && (/[a-z][A-Z]|[A-Za-z][_-][A-Za-z]|[A-Za-z]\d|\d[A-Za-z]|[a-z]\.[a-z]/.test(w) || /^[A-Z][A-Z0-9]{3,}$/.test(w));

/** The names in the lines a change adds and removes, in code and data files. */
function changedNames(root, base, changed) {
    const names = new Set();
    let left = MAX_DIFF;
    const read = (text) => { for (const m of text.slice(0, left).matchAll(NAME)) if (looksNamed(m[0])) names.add(m[0]); left -= text.length; };
    const paths = ['code', 'data'].flatMap(k => changed.filter(f => kindOfFile(f.path) === k).map(f => f.path));
    if (!paths.length) return names;
    for (const kind of ['code', 'data']) {
        const some = paths.filter(p => kindOfFile(p) === kind).slice(0, 200);
        const d = some.length && names.size < MAX_NAMES ? gitSync(root, ['diff', '--relative', '-U0', '--no-color', base, '--', ...some], { maxBuffer: 1 << 28 }) : null;
        if (d?.status === 0 && d.stdout) for (const line of d.stdout.split('\n')) if (left > 0 && /^[-+](?![-+]{2} )/.test(line)) read(line.slice(1));
    }
    for (const f of changed) if (f.untracked && left > 0 && paths.includes(f.path)) read(readRepoFile(root, f.path, 200_000) ?? '');
    return new Set([...names].slice(0, MAX_NAMES));
}

// path words that say where documentation or code lives, not what it is about
const PLACES = new Set(['src', 'internal', 'docs', 'doc', 'md', 'mdx', 'ts', 'js', 'py', 'go', 'rs', 'test', 'content', 'readme', 'index', 'lib', 'app', 'main', 'core']);
const pathWords = (p) => new Set(words(p.replace(/[/_.-]/g, ' ')).filter(w => !PLACES.has(w)));

/**
 * @param {string} root
 * @param {{ status: string, path: string, untracked?: boolean }[]} changed
 * @param {{ base?: string, message?: string, history: object[], documents: string[], max?: number }} opts
 *   `message`: the change in words; `history`: recentChanges(); `documents`: the repository's files that may be one
 * @returns {{ path: string, line: number, heading: string, names: string[], likely: number }[]} likeliest first, with
 *   the passage closest to the change
 */
export function documentsOf(root, changed, { base = 'HEAD', message = '', history, documents, max = null }) {
    const model = history.length >= KNOWN ? WEIGHTS : BY_CONTENT;
    const touched = new Set(changed.map(f => f.path));
    const code = changed.filter(f => kindOfFile(f.path) !== 'doc');
    if (!code.length) return [];
    const docs = [];
    let left = MAX_TEXT;
    for (const p of documents) {
        if (left <= 0) break;
        if (!describes(p) || touched.has(p)) continue;
        const text = readRepoFile(root, p, 1_000_000);
        if (!text) continue;
        left -= text.length;
        docs.push({ path: p, text, parts: passages(text), words: 0, names: [], part: null });
    }
    if (!docs.length) return [];

    // words: BM25 of each passage, as a share of what a passage holding all the words could get
    const query = new Set(words(message.slice(0, 6000)));
    const all = [];
    for (const d of docs) {
        const own = words(d.path);
        for (const part of d.parts) {
            const count = new Map();
            let n = 0;
            for (const w of [...words(part.text), ...words(part.heading), ...words(part.heading), ...own]) { n++; if (query.has(w)) count.set(w, (count.get(w) ?? 0) + 1); }
            all.push({ d, part, count, n });
        }
    }
    const holding = new Map();
    for (const { count } of all) for (const w of count.keys()) holding.set(w, (holding.get(w) ?? 0) + 1);
    const rare = (w) => Math.log(1 + (all.length - (holding.get(w) ?? 0) + 0.5) / ((holding.get(w) ?? 0) + 0.5));
    const mean = all.reduce((s, x) => s + x.n, 0) / all.length;
    let best = 0;
    for (const w of query) best += rare(w);
    for (const x of all) {
        let s = 0;
        for (const [w, c] of x.count) s += rare(w) * c * 2.2 / (c + 1.2 * (0.4 + 0.6 * x.n / mean));
        x.score = best ? s / best : 0;
        if (x.score > x.d.words) { x.d.words = x.score; x.d.part = x.part; }
    }

    // names shared with the changed lines, and in which passage most of them are
    const names = [...changedNames(root, base, changed)], inDocs = new Map();
    for (const d of docs) for (const n of names) if (d.text.includes(n)) { d.names.push(n); inDocs.set(n, (inDocs.get(n) ?? 0) + 1); }
    const telling = (n) => Math.log(1 + docs.length / inDocs.get(n));
    for (const x of all) { x.named = x.d.names.filter(n => x.part.text.includes(n)); x.close = x.score + 0.04 * x.named.reduce((s, n) => s + telling(n), 0); }
    const closest = new Map();
    for (const x of all) if (!closest.has(x.d) || x.close > closest.get(x.d).close) closest.set(x.d, x);

    const changedWords = new Set(code.flatMap(f => [...pathWords(f.path)])), inPaths = new Map();
    for (const d of docs) { d.pathWords = pathWords(d.path); for (const w of d.pathWords) inPaths.set(w, (inPaths.get(w) ?? 0) + 1); }
    const customs = together(code, history);
    const ranked = [...docs].sort((a, b) => b.words - a.words);
    const out = [];
    ranked.forEach((d, i) => {
        const custom = Math.max(0, ...(customs.get(d.path) ?? []).filter(r => r.of >= CUSTOM_MIN).map(r => (r.n + 0.5) / (r.of + 2)));
        const shared = [...d.pathWords].filter(w => changedWords.has(w)).reduce((s, w) => s + Math.log(1 + docs.length / inPaths.get(w)), 0) / 3;
        const named = Math.min(8, d.names.reduce((s, n) => s + telling(n), 0) / 3);
        const z = model.bias + model.words * d.words + model.first / (1 + i) + model.names * named + model.paths * shared + model.custom * custom;
        const likely = 1 / (1 + Math.exp(-z));
        if (likely < model.likely) return;
        const x = closest.get(d);
        out.push({ path: d.path, line: x?.part.line ?? 1, heading: x?.part.heading || path.posix.basename(d.path), names: (x?.named ?? []).sort((a, b) => telling(b) - telling(a)).slice(0, 5), likely });
    });
    return out.sort((a, b) => b.likely - a.likely || (a.path < b.path ? -1 : 1)).slice(0, max ?? model.max);
}

/** One line per document: the passage to read, and the names it shares with the change. A heading is the repository's text, kept short and inside its quotes. */
export function documentLines(docs) {
    const heading = (h) => h.replace(/[“”"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return docs.map(d => `${d.path}:${d.line} “${heading(d.heading)}”${d.names.length ? ` (names ${d.names.slice(0, 4).join(', ')})` : ''}`);
}

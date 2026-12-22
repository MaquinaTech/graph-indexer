/**
 * What a change usually comes with, and it does not: tests, and the files recent commits changed together with the ones
 * it touches (the other languages of a catalog, a changelog, a registry of fixes). Read when a change is finished, by the
 * hook that runs when an agent is about to stop: which files were changed is what makes the history precise. It is a
 * count over past commits, given with it, and does not say that the change is wrong. Documents that describe
 * behaviour are weighed by what they say too (documents.mjs).
 */
import path from 'node:path';
import { gitSync, gitAtLeast } from '../util/git.mjs';
import { unsafeName } from '../util/safe-text.mjs';

const COMMITS = 4000;     // of the first-parent line, newest first
export const MAX_FILES = 25; // a commit over more files says nothing about what goes together, and is not counted (the languages of a text are one: `places`)
const WINDOW = 30;        // the last commits that changed a file (or a directory) decide: conventions move on
const MIN_TOGETHER = 5;   // commits that changed both, below which there is no custom to speak of
// how sure the custom has to be (`sureness`). A document or a data file is what a change leaves behind; past
// commits say much less about code and tests, so those need a stronger one
const SURE = { doc: 0.5, data: 0.5, test: 0.85, code: 0.85 };
// that changes to a place come with some test: measured on 1,465 commits of eleven repositories, right for 88 % of the
// commits it speaks to, and spoken to 97 % of the ones that had tests
const SURE_TESTS = 0.5;

const TEST = /(^|\/)(tests?|__tests__|specs?|e2e|testdata|fixtures?|__snapshots__|testutil)(\/|$)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|(Test|Tests|Spec)\.(java|kt|cs|swift|scala)$/;
const DOC = /\.(md|mdx|markdown|rst|adoc|txt)$/i;
const DATA = /\.(json|jsonc|ya?ml|toml|po|pot|strings|xcstrings|arb|resx|properties|ini|cfg|tsv|csv)$|(?:^|\/)res\/values[^/]*\/[^/]+\.xml$/i;
// written by a tool from the rest of the change, or pictures: nobody forgets them, or nobody writes them by hand
const WRITTEN = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|uv\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|flake\.lock)$|\.(png|jpe?g|gif|svg|ico|icns|webp|avif|mp4|webm|mp3|wav|woff2?|ttf|otf|pdf|zip|gz|snap)$/i;

const MANY = 4; // languages of one text changed together from which they are one place, and not that many files
let languages;

/** Whether a name is that of a language: `de`, `pt-BR`, `zh_Hans`, `fr.lproj`, and in an Android app `values-es`. */
function isLanguage(name) {
    const code = /^(?:values-)?([a-z]{2,3})(?:[-_]\w{2,4}){0,2}(?:\.lproj)?$/.exec(name)?.[1];
    languages ??= new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
    return !!code && languages.of(code) !== undefined;
}

/** The text a file is one language of (`i18n/de.json`, `app_pt_BR.arb`, `locales/pt-BR/common.json`, `README.ja.md`): its path with a `*` for the language, or null. */
function textOf(p) {
    const parts = p.split('/'), name = parts.pop(), [, before = '', language, after] = /^(.*[._-])?([a-z]{2,3}(?:[-_]\w{2,4}){0,2})(\.[^.]+)$/.exec(name) ?? [];
    if (language && isLanguage(language)) return [...parts, `${before}*${after}`].join('/');
    const at = parts.findLastIndex(isLanguage);
    return at < 0 ? null : [...parts.with(at, '*'), name].join('/');
}

/** Paths by the text they are a language of; the others, each by itself. */
export const byText = (paths) => Map.groupBy(paths, p => textOf(p) ?? p);

/** How many places a list of files is: the languages of one text, where there are several, are one. */
const places = (paths) => [...byText(paths).values()].reduce((n, some) => n + (some.length < MANY ? some.length : 1), 0);

/** What a file is to a change: `test`, `doc`, `data` or `code`. */
export function kindOfFile(p) {
    return TEST.test(p) ? 'test' : DOC.test(p) ? 'doc' : DATA.test(p) ? 'data' : 'code';
}

/** The directories above a path, nearest first, the root as ''. */
function above(p) {
    const parts = p.split('/').slice(0, -1);
    const out = [];
    for (let i = parts.length; i >= 0; i--) out.push(parts.slice(0, i).join('/'));
    return out;
}

/**
 * What a set of changed files is known by: each file, each directory above it with the kind of file it is
 * (`d`), and for a new file the two directories nearest to it (`a`: what adding one there goes with).
 */
function keysOf(files) {
    const out = new Set();
    for (const { status, path: p } of files) {
        const kind = kindOfFile(p);
        if (status === 'A') for (const d of above(p).slice(0, 2)) out.add(`a\0${d}\0${kind}`);
        else if (status !== 'D') {
            out.add(`f\0${p}\0`);
            for (const d of above(p)) out.add(`d\0${d}\0${kind}`);
        }
    }
    return out;
}

/**
 * The recent commits as lists of files, newest first, each file under the name it has today (`then`: the one it had in the
 * commit, where that was another). A merge counts as one change, what it brought to the first-parent line.
 * @returns {{ sha: string, files: { status: string, path: string, then?: string }[] }[]}
 */
export function recentChanges(root, { from = 'HEAD', commits = COMMITS } = {}) {
    const merges = gitAtLeast(2, 31) ? '--diff-merges=first-parent' : '-m';
    const r = gitSync(root, ['log', `-n${commits}`, '--first-parent', merges, '--name-status', '-M', '--relative', '-z', '--format=%x01%H', from, '--', '.'], { maxBuffer: 1 << 28 });
    if (r.status !== 0 || typeof r.stdout !== 'string') return [];
    const today = new Map(); // a name the file had → the one it has now
    const name = (p) => today.get(p) ?? p;
    const out = [];
    let files = null;
    const fields = r.stdout.split('\0');
    for (let i = 0; i < fields.length;) {
        const sha = /^\n?\x01([0-9a-f]{40,64})$/.exec(fields[i])?.[1];
        if (sha) { out.push({ sha, files: files = [] }); i++; continue; }
        const status = fields[i].trim()[0];
        if (!status || !files) { i++; continue; }
        const moved = status === 'R' || status === 'C';
        const p = fields[i + (moved ? 2 : 1)];
        if (moved && status === 'R' && p) today.set(fields[i + 1], name(p));
        i += moved ? 3 : 2;
        if (!p || unsafeName(p) || WRITTEN.test(p)) continue;
        files.push({ status: status === 'C' ? 'A' : status, path: name(p), ...(name(p) === p ? {} : { then: p }) });
    }
    return out.filter(c => c.files.length && (c.files.length <= MAX_FILES || places(c.files.map(f => f.path)) <= MAX_FILES));
}

/**
 * What the recent commits that changed the same files, or files of the same directories, changed as well.
 * @param {{ status: string, path: string }[]} changed
 * @param {ReturnType<typeof recentChanges>} history
 * @returns {Map<string, { key: string, n: number, of: number, sha: string }[]>} by file not in the change: `n` of the
 *   last `of` commits that hit `key` changed it too, `sha` being the latest that did
 */
export function together(changed, history) {
    const have = new Set(changed.map(f => f.path));
    const seen = new Map([...keysOf(changed)].map(k => [k, { of: 0, with: new Map(), alone: new Map() }]));
    for (const { sha, files } of seen.size ? history : []) {
        const hit = new Map(); // key's count → the files of this commit that are what it stands for
        for (const f of files) for (const k of keysOf([f])) { const s = seen.get(k); if (s && (s.of < WINDOW || hit.has(s))) (hit.get(s) ?? (s.of++, hit.set(s, []).get(s))).push(f.path); }
        for (const f of files) {
            if (f.status === 'A' || f.status === 'D' || have.has(f.path)) continue;
            for (const [s, by] of hit) {
                // a directory's commit that is this file's own change says nothing of what goes with the others in it
                if (by.length === 1 && by[0] === f.path) { s.alone.set(f.path, (s.alone.get(f.path) ?? 0) + 1); continue; }
                const w = s.with.get(f.path);
                if (w) w.n++; else s.with.set(f.path, { n: 1, sha });
            }
        }
    }
    const out = new Map();
    for (const [key, s] of seen) for (const [p, w] of s.with) (out.get(p) ?? out.set(p, []).get(p)).push({ key, ...w, of: s.of - (s.alone.get(p) ?? 0) });
    // the changed files that say nothing of it count against it: a rule of no commits
    out.files = [...seen].filter(([k, s]) => k[0] === 'f' && s.of >= MIN_TOGETHER).length;
    return out;
}

/**
 * The files that go with the changed ones and are not among them.
 * @param {(p: string) => boolean} exists whether the repository still has the file
 * @returns {{ path: string, kind: string, with: string, withKind: string|null, how: 'file'|'dir'|'new', together: number, of: number, sha: string }[]}
 *   `together` of the last `of` commits that changed `with` (a file; or a file of `withKind` in that directory, or added in it) also
 *   changed `path`; `sha` is the latest that did
 */
export function usualCompanions(changed, history, exists) {
    const found = together(changed, history);
    const out = [];
    for (const [p, all] of found) {
        const kind = kindOfFile(p), rules = all.filter(r => r.n >= MIN_TOGETHER);
        if (!rules.length || sureness(rules, all, found.files) < SURE[kind] || !exists(p)) continue;
        // told by its strongest rule; of two as strong, the nearer one (a file before its directory)
        rules.sort((a, b) => share(b) - share(a) || b.key.length - a.key.length);
        const [grain, at, of] = rules[0].key.split('\0');
        out.push({ path: p, kind, with: at, withKind: of || null, how: HOW[grain], together: rules[0].n, of: rules[0].of, sha: rules[0].sha });
    }
    return out.sort((a, b) => b.together / b.of - a.together / a.of || b.together - a.together || (a.path < b.path ? -1 : 1));
}

const HOW = { f: 'file', d: 'dir', a: 'new' };
/** The share of the commits a rule counts, held back while it counts few. */
const share = (r) => (r.n + 0.5) / (r.of + 2);

/**
 * How sure it is that `p` belongs to the change: its strongest rule, averaged with what the changed files say one
 * by one. A changelog that goes with one of three changed files in most commits, and with the other two in few, is
 * less of a custom than its best rule says.
 */
function sureness(rules, all, files) {
    const top = Math.max(...rules.map(share));
    if (!files) return top;
    const said = all.filter(r => r.key[0] === 'f' && r.of >= MIN_TOGETHER).reduce((s, r) => s + r.n / r.of, 0);
    return (top + said / files) / 2;
}

/**
 * Whether changes to this code usually come with tests, asked for a change that has none: the share of the last commits
 * to each changed file that touched a test, or to its directory, or to the repository where those are few.
 * @returns {{ with: string, how: 'file'|'dir'|'repo', together: number, of: number, sha: string, tests: string[] } | null}
 *   the custom of the changed file with most history, and the test files its commits changed most often
 */
export function testsUsual(changed, history, exists) {
    if (changed.some(f => kindOfFile(f.path) === 'test')) return null;
    const code = changed.filter(f => f.status !== 'D' && kindOfFile(f.path) === 'code').map(f => f.path).slice(0, 40);
    if (!code.length) return null;
    const count = new Map();
    const at = (k) => count.get(k) ?? count.set(k, { of: 0, n: 0, sha: null, tests: new Map() }).get(k);
    for (const { sha, files } of history) {
        const src = files.filter(f => f.status !== 'D' && kindOfFile(f.path) === 'code').map(f => f.path);
        if (!src.length) continue;
        const tests = files.filter(f => f.status !== 'D' && kindOfFile(f.path) === 'test').map(f => f.path);
        for (const k of new Set(['repo\0', ...src.map(p => `file\0${p}`), ...src.map(p => `dir\0${path.posix.dirname(p)}`)])) {
            const c = at(k);
            if (c.of >= WINDOW) continue;
            c.of++;
            if (!tests.length) continue;
            c.n++; c.sha ??= sha;
            for (const t of tests) c.tests.set(t, (c.tests.get(t) ?? 0) + 1);
        }
    }
    const known = code.map(p => [`file\0${p}`, `dir\0${path.posix.dirname(p)}`, 'repo\0'].find(k => (count.get(k)?.of ?? 0) >= MIN_TOGETHER)).filter(Boolean);
    if (known.length < code.length) return null;
    if (known.reduce((s, k) => s + (count.get(k).n + 0.5) / (count.get(k).of + 1), 0) / known.length < SURE_TESTS) return null;
    const nearest = ['file', 'dir', 'repo'], key = [...new Set(known)].sort((a, b) => nearest.indexOf(a.split('\0')[0]) - nearest.indexOf(b.split('\0')[0]) || count.get(b).of - count.get(a).of || count.get(b).n - count.get(a).n)[0];
    const c = count.get(key), [how, place] = key.split('\0');
    if (!c.n) return null;
    const tests = how === 'repo' ? [] : [...c.tests].filter(([p, n]) => n >= 2 && exists(p)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(x => x[0]);
    return { with: place, how, together: c.n, of: c.of, sha: c.sha, tests: tests.slice(0, 3) };
}

const GROUP = { doc: 'documents', data: 'data files', test: 'tests', code: 'code' };
const listed = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** Paths as they are told: the languages of one text, where several are left out, in one go. */
function asTold(paths) {
    return [...byText(paths)].flatMap(([set, some]) => {
        if (some.length < MANY) return some;
        const [head, tail] = set.split('*');
        return `${set} (${some.length} files: ${some.slice(0, 3).map(p => p.slice(head.length, p.length - tail.length)).join(', ')}…)`;
    });
}

/** One line per custom: the files left out by the same count are told together. */
export function usualLines(usual, { max = 6 } = {}) {
    const groups = Map.groupBy(usual, c => `${c.how}\0${c.with}\0${c.withKind}\0${c.together}\0${c.of}`);
    const lines = [];
    let left = max, more = 0;
    for (const g of groups.values()) {
        const c = g[0], files = asTold(g.map(x => x.path)), some = files.slice(0, left);
        left -= some.length;
        more += files.length - some.length;
        if (!some.length) continue;
        const what = c.how === 'file' ? `changed ${c.with}` : `${c.how === 'new' ? 'added' : 'changed'} ${GROUP[c.withKind]} ${c.with === '' ? 'in the repository' : `under ${c.with}/`}`;
        lines.push(`${listed(some)}: changed in ${c.together} of the last ${c.of} commits that ${what} (the latest: ${c.sha.slice(0, 9)})`);
    }
    if (more) lines.push(`and ${more} more`);
    return lines;
}

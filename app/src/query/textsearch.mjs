/**
 * Text search over every file in the repository (code, config, docs), with the structure grep
 * cannot give: each code match is attributed to its enclosing definition, and when the pattern is
 * an identifier each match says what it is — the definition itself, a reference bound to a
 * specific symbol (so same-named methods of different classes are told apart), a reference the
 * index could not bind, or text in a comment or string.
 */
import { unsafeName } from '../util/safe-text.mjs';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { withinRoot } from '../util/paths.mjs';
import { wholeWord } from '../util/regex.mjs';
import { gitListFiles, ownDirectories, underSkippedDir } from '../index/discover.mjs';

const MAX_FILE_BYTES = 1_500_000;
// a caller's pattern gets this much matching time per search (reading files does not count): one
// with catastrophic backtracking (`(a+)+$`) is stopped instead of blocking the server
const REGEX_BUDGET_MS = 5000;
const MAX_KEPT = 50_000;
const SCAN = new vm.Script(`(() => {
    if (!re.test(text)) return null;
    const lines = text.split(/\\r?\\n/), hits = [];
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) hits.push(i);
    return { lines, hits };
})()`);
const GLOB_FILTER = new vm.Script(`paths.filter(p => re.test(onName ? p.slice(p.lastIndexOf('/') + 1) : p))`);
// text is searched more widely than code is indexed (configuration, scripts, documentation):
// dependencies, caches and bundles are left out, and what a build writes — the directories of
// these names that git tracks no source in (src/index/discover.mjs)
const SKIP_DIRS = new Set(['node_modules', '.git', '.graph-indexer', 'dist', '__pycache__', '.venv', '.next', '.nuxt', '.cache', 'vendor']);
const OUTPUT_DIRS = new Set(['build', 'out', 'target', 'coverage', 'venv']);
const EXAMPLE_PATH = /(^|\/)(docs?_src|docs?|examples?|samples?|demos?|tutorials?|benchmarks?|playground)\//i;
const COMMENT_LINE = /^\s*(\/\/|#(?![!\[])|\*|\/\*|<!--|--\s|;;|%)/;

function listFiles(root) {
    const listed = gitListFiles(root);
    if (listed) {
        const layout = ownDirectories(listed.tracked, OUTPUT_DIRS);
        return listed.tracked.concat(listed.others).filter(p => !underSkippedDir(p, layout, SKIP_DIRS, OUTPUT_DIRS));
    }
    const out = [];
    const stack = [''];
    while (stack.length) {
        const rel = stack.pop();
        let entries;
        try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
            const p = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) { if (!e.name.startsWith('.') && !SKIP_DIRS.has(e.name) && !OUTPUT_DIRS.has(e.name)) stack.push(p); } else if (e.isFile() && !unsafeName(p)) out.push(p);
        }
    }
    return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Regular expression source for a glob: `*` within a directory, `**` across directories, `?`, `[…]`, `{a,b}`. */
function globSource(glob) {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*') {
            if (glob[i + 1] !== '*') { re += '[^/]*'; continue; }
            i++;
            if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
        } else if (c === '?') re += '[^/]';
        else if (c === '[' && glob.indexOf(']', i + 2) > i) { const j = glob.indexOf(']', i + 2); re += '[' + glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
        else if (c === '{' && glob.indexOf('}', i) > i) { const j = glob.indexOf('}', i); re += `(?:${glob.slice(i + 1, j).split(',').map(escapeRe).join('|')})`; i = j; }
        else re += escapeRe(c);
    }
    return re;
}

/**
 * Files whose path matches a glob (`*.toml`, `tests/test_*.py`, `**` for any depth; without a slash
 * it is matched against file names) or, without wildcards, contains the text (case-insensitive).
 */
export function findFiles(root, pattern, { path: prefix = null } = {}) {
    const pre = prefix ? String(prefix).replace(/^\.\//, '').replace(/\/+$/, '') : null;
    let test;
    if (/[*?[{]/.test(pattern)) {
        const onName = !pattern.includes('/');
        const re = new RegExp(onName ? `^${globSource(pattern)}$` : `(^|/)${globSource(pattern.replace(/^\.?\//, ''))}$`);
        // a glob of many stars (`*a*a*a*a*a*a*b`) backtracks for minutes on one long name: matched
        // under the same budget as search_text's expressions, so it cannot block the server
        const paths = listFiles(root).filter(p => !pre || p === pre || p.startsWith(pre + '/'));
        const ctx = vm.createContext({ re, paths, onName });
        try {
            return GLOB_FILTER.runInContext(ctx, { timeout: REGEX_BUDGET_MS }).sort();
        } catch (e) {
            if (e.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
            throw new Error(`The glob took more than ${REGEX_BUDGET_MS / 1000} s to match (too many wildcards?). Use fewer wildcards.`);
        }
    } else {
        const t = pattern.toLowerCase();
        test = (p) => p.toLowerCase().includes(t);
    }
    return listFiles(root).filter(p => (!pre || p === pre || p.startsWith(pre + '/')) && test(p)).sort();
}

const LITERAL_NODE = /string|comment|heredoc|char_literal|text_block|docstring/;
// code inside a literal (`${f(x)}`, f"{f(x)}", "#{f(x)}"): not text
const CODE_IN_LITERAL = /substitution|interpolat|embedded|format_expression/;

/**
 * Of matches the index has no reference for (`what: 'text'`), which are written inside a string or
 * a comment: the syntax tree decides, since a line without a reference may still be code (a call
 * into a library that the index does not keep). Sets `m.literal` on each; parses each file once.
 */
export async function markLiterals(intel, matches, { ident, maxFiles = 40 } = {}) {
    if (!ident) return matches;
    const { codeSpecForPath } = await import('../parse/languages.mjs');
    const { prepareLanguage, parseSource } = await import('../parse/extract.mjs');
    const byFile = new Map();
    for (const m of matches) if (m.what === 'text' && m.code) (byFile.get(m.path) ?? byFile.set(m.path, []).get(m.path)).push(m);
    let n = 0;
    for (const [rel, ms] of byFile) {
        if (++n > maxFiles) break;
        const spec = codeSpecForPath(rel);
        const lines = spec ? intel.fileLines(rel) : null;
        if (!lines) continue;
        let tree;
        try { const { parser } = await prepareLanguage(spec); tree = parseSource(spec, parser, lines.join('\n')); } catch { continue; }
        if (!tree) continue;
        const word = new RegExp(`(?<![\\w$])${ident.replace(/[$]/g, '\\$&')}(?![\\w$])(\\s*\\()?`, 'g');
        const inLiteral = (row, column) => {
            let node = tree.rootNode.descendantForPosition({ row, column });
            for (let d = 0; node && d < 6; d++, node = node.parent) {
                if (CODE_IN_LITERAL.test(node.type)) return false;
                if (LITERAL_NODE.test(node.type)) return true;
            }
            return false;
        };
        for (const m of ms) {
            // every place the name stands on the line — where it is written as a call, those places —
            // must be text: one occurrence in code makes the line code
            const occ = [...(lines[m.line - 1] ?? '').matchAll(word)];
            const at = occ.some(o => o[1]) ? occ.filter(o => o[1]) : occ;
            m.literal = at.length > 0 && at.every(o => inLiteral(m.line - 1, o.index));
        }
        tree.delete?.();
    }
    return matches;
}

/** The identifier a pattern is about (`\bget\(` → get, `Reflector.get` → get), if any. */
export function identifierOf(pattern, literal) {
    const src = literal ? pattern : pattern.replace(/\\[bBsSdDwW]/g, ' ').replace(/\\(.)/g, '$1').replace(/[()[\]{}^$*+?|]/g, ' ');
    const words = src.split(/[^\p{L}\p{N}_$]+/u).filter(w => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(w));
    return words.length ? words[words.length - 1] : null;
}

function rank(p, isTest) {
    if (isTest) return 2;
    if (EXAMPLE_PATH.test(p)) return 3;
    return 0;
}

/**
 * @returns {{ error?: string, total: number, files: number, shown: object[], summary: object|null, truncated: boolean }}
 */
export async function textSearch(intel, { pattern, word = null, path: prefix = null, literal = false, ignoreCase = false, limit = 60, onlyFiles = null, contains = null, deadlineMs = null }) {
    let re;
    try {
        // `word`: this exact name as a whole word (what the annotations are about too), whatever characters it has
        const src = word != null ? wholeWord(word) : literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
        re = new RegExp(src, (ignoreCase ? 'i' : '') + (word != null ? 'u' : ''));
    } catch (e) {
        return { error: `Invalid regular expression: ${e.message}. Pass literal: true to search for the text as is.` };
    }
    const root = intel.root;
    const pre = prefix ? String(prefix).replace(/^\.\//, '').replace(/^\/+/, '') : null;
    // `onlyFiles`: the files to read, for a caller that knows which ones matter (no walk of the tree); `contains`: a text every
    // match holds, so a file without it is not scanned; `deadlineMs`: stop reading files after this long (the
    // answer is then a part of the matches: `partial`)
    const files = onlyFiles ? [...onlyFiles] : listFiles(root).filter(p => !pre || p === pre || p.startsWith(pre.endsWith('/') ? pre : pre + '/') || p.startsWith(pre));
    const indexed = new Map(intel.store.all('SELECT id, path, is_test, parse_errors FROM files').map(f => [f.path, f]));
    const matches = [];
    let total = 0, nfiles = 0;
    const ctx = vm.createContext({ re, text: '' });
    let budget = REGEX_BUDGET_MS, partial = false;
    const started = performance.now();
    for (const rel of files) {
        if (deadlineMs != null && performance.now() - started > deadlineMs) { partial = true; break; }
        let text;
        try {
            if (!withinRoot(root, rel)) continue;
            const st = fs.statSync(path.join(root, rel));
            if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
            text = fs.readFileSync(path.join(root, rel), 'utf8');
        } catch { continue; }
        if (text.indexOf('\0') >= 0 && text.indexOf('\0') < 8000) continue; // binary
        if (contains != null && !text.includes(contains)) continue; // what every match holds, checked without the guarded scan
        ctx.text = text;
        let scan;
        const t0 = performance.now();
        try { scan = SCAN.runInContext(ctx, { timeout: Math.max(1, Math.ceil(budget)) }); } catch (e) {
            if (e.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
            return { error: `The regular expression took more than ${REGEX_BUDGET_MS / 1000} s (catastrophic backtracking?). Simplify it, or pass literal: true to search for the text as is.` };
        }
        budget -= performance.now() - t0;
        if (!scan?.hits.length) continue;
        nfiles++;
        const f = indexed.get(rel);
        for (const i of scan.hits) {
            total++;
            // counted, but kept (and annotated) only up to a bound: memory and time stay bounded
            if (matches.length < MAX_KEPT) matches.push({ path: rel, line: i + 1, text: scan.lines[i], fileId: f?.id ?? null, isTest: !!f?.is_test, code: !!f });
        }
    }
    const ident = word ?? identifierOf(pattern, literal);
    // annotate: enclosing definition, and what an identifier match refers to
    const byFile = new Map();
    for (const m of matches) (byFile.get(m.path) ?? byFile.set(m.path, []).get(m.path)).push(m);
    const summary = ident ? { ident, targets: new Map(), defs: 0, unbound: 0, external: 0, text: 0, nonCode: 0 } : null;
    for (const [rel, ms] of byFile) {
        const f = indexed.get(rel);
        if (!f) { for (const m of ms) { m.what = 'file'; if (summary) summary.nonCode++; } continue; }
        const syms = intel.store.all('SELECT id, qname, kind, name, start_line, end_line, name_line FROM symbols WHERE file_id = ? ORDER BY start_line', f.id);
        const refs = ident ? intel.store.all(`SELECT r.line, r.kind, r.dst_id, d.qname AS dst_qname, df.path AS dst_path FROM refs r LEFT JOIN symbols d ON d.id = r.dst_id LEFT JOIN files df ON df.id = d.file_id
            WHERE r.file_id = ? AND r.name = ?`, f.id, ident) : [];
        const refsAt = new Map();
        for (const r of refs) (refsAt.get(r.line) ?? refsAt.set(r.line, []).get(r.line)).push(r);
        // uses the index proved to be of nothing in the repository (a library's method, a builtin)
        const outside = new Set(ident ? intel.store.all('SELECT line FROM refs_unbound WHERE file_id = ? AND name = ?', f.id, ident).map(r => r.line) : []);
        // innermost definition around each matched line, ignoring ones that start on it (inline
        // classes, the def itself): one sweep over the definitions in start order, writing only the
        // matched lines, instead of every definition for every match
        const wanted = new Map(ms.map(m => [m.line, null]));
        const lines = [...wanted.keys()].sort((a, b) => a - b);
        for (const s of syms) {
            let lo = 0, hi = lines.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (lines[mid] <= s.start_line) lo = mid + 1; else hi = mid; }
            for (let k = lo; k < lines.length && lines[k] <= s.end_line; k++) wanted.set(lines[k], s);
        }
        const defAt = new Map();
        if (summary) for (const s of syms) if (s.name === ident && !defAt.has(s.name_line)) defAt.set(s.name_line, s);
        for (const m of ms) {
            m.encl = wanted.get(m.line)?.qname ?? null;
            if (!summary) continue;
            const def = defAt.get(m.line);
            const rs = refsAt.get(m.line) ?? [];
            if (def) { m.what = 'def'; m.target = def.qname; summary.defs++; continue; }
            const bound = rs.filter(r => r.dst_id != null);
            if (bound.length) {
                m.what = 'ref';
                m.target = [...new Set(bound.map(r => r.dst_qname))].join(', ');
                for (const r of bound) {
                    const k = `${r.dst_qname}\u0000${r.dst_path}`;
                    summary.targets.set(k, (summary.targets.get(k) ?? 0) + 1);
                }
                continue;
            }
            if (rs.length) { m.what = 'unbound'; summary.unbound++; continue; }
            if (outside.has(m.line)) { m.what = 'external'; summary.external++; continue; }
            m.what = COMMENT_LINE.test(m.text) ? 'comment' : 'text';
            summary.text++;
        }
    }
    matches.sort((a, b) => rank(a.path, a.isTest) + (a.code ? 0 : 1) - (rank(b.path, b.isTest) + (b.code ? 0 : 1)) || a.path.localeCompare(b.path) || a.line - b.line);
    return { total, files: nfiles, shown: matches.slice(0, limit), all: matches, summary, truncated: total > limit, annotated: matches.length, partial };
}

/**
 * A code-intelligence tool as the arena sees it: started through its own MCP server, asked for the uses of a declaration with
 * the tool and the arguments its entry in systems.json names, and read by the rules that entry states.
 *
 * Nothing about a tool is assumed here. `node bench/arena/arena.mjs tools --system NAME` lists what a server offers, to
 * write its entry from that:
 *
 *   { "name": "…", "command": "…", "args": ["…"], "env": {}, "pass": ["PATH"],
 *     "index": { "command": "…", "args": ["…"] }, "indexDir": "{repo}/.tool",
 *     "references": { "tool": "…", "arguments": { "symbol": "{name}", "file": "{path}" }, "rows": "regex" } }
 *
 * Asking:
 *   pass      the variables of this environment the tool is given (language servers on PATH, module caches)
 *   calls     instead of `tool` and `arguments`, a list of `{ tool, arguments }` for a tool that needs several to answer:
 *             their answers are put together and their sizes added
 *   lookup    a call made first, for a tool that knows each symbol by an identifier of its own: its `rows` read that answer
 *             (groups `id`, and `line` or `start` and `end`), and the row at the declaration's line gives `{id}`
 *   keepHome  its home folder holds settings and no index: `speed` does not give it a new one for each run
 *   fresh     what the entry changes for the step `fresh`, where every tool has its own way of following edits switched on:
 *             `args` and `env` of the server, `alongside`, a command kept running beside it, or `skip`, why it is not measured
 *   pages     `{ "argument": "offset", "step": 100, "more": "regex" }`: the same call again, further on, while the answer
 *             matches `more`
 * Placeholders: {name} (symbol name), {qname} (Class.method), {owner} (enclosing class, or empty), {path}
 * (repository-relative file), {abspath}, {line} (declaration line), {repo} (repository root), {repoName} (its directory
 * name), {gi} (this graph-indexer checkout), {home} (the tool's own home folder), {lang} (the repository's language).
 *
 * Reading, always for the repository's own files:
 *   (nothing)  every `path:line` the answer names, in the shapes tools write them (`locationsIn`)
 *   rows       a regular expression for the answer's own rows instead: groups `file` (or `head`, a row naming the file of the
 *              rows after it), and `line`, `lines` ("12, 40") or `start` and `end`; `"zeroBased": true` counts lines from 0
 *   through    a regular expression for the rows that say themselves that they reach the symbol through a base type or an
 *              interface: a claim that a judge which follows the definition alone neither confirms nor denies
 *   definition an answer with a list for each definition of the name: a regular expression for the heading of a list (groups
 *              `file` and `line`); the list of the definition nearest the one asked about is read, and not the others'
 *   stopAt     the first line of the notes that follow the list of uses (candidates the tool does not claim)
 *   ignoreLines  single lines that are not part of that list
 *   around     each row names one use of a referencing function, which stands for all of them
 * A row that names a function, or a line of it without the symbol's name (the first of a call written over several), and not
 * the lines of the uses, is read in the tool's favour, as what an agent sees when it opens the function: the uses there are
 * all found, and it is one mistake where there are none.
 *
 * Every tool, graph-indexer included, runs in the benchmarks' sandbox (bench/agentic/sandbox.sb): no network, writes only to
 * the repository it is given and to a home folder of its own, and none of the user's environment.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandboxed, WORK, slug } from '../agentic/lib.mjs';
import { wordOf } from '../judges/common.mjs';

const GI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const CHARS_PER_TOKEN = 2.63; // tool results, measured on real transcripts (bench/agentic/anatomy.mjs)

/** The entries of a systems file; `only` (comma-separated beginnings of names) keeps some. */
export function loadSystems(file, only = '') {
    const some = only.split(',').filter(Boolean);
    return (JSON.parse(fs.readFileSync(file, 'utf8')).systems ?? []).filter(s => !s.disabled && (!some.length || some.some(o => s.name.startsWith(o))));
}

export const fill = (v, vars) => typeof v === 'string' ? v.replace(/\{gi\}/g, GI).replace(/\{repoName\}/g, vars.repo ? path.basename(vars.repo) : '{repoName}').replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
    : Array.isArray(v) ? v.map(x => fill(x, vars)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)])) : v;

/** The folder a tool takes for its user's home, kept from one run to the next (`apart` gives another, empty). */
export function homeOf(sys, apart = '') {
    const dir = path.join(WORK, 'sandbox-cache', 'home', slug(sys.name) + apart);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** The command line that runs `command args` in the sandbox, and the environment it is given. */
function confined(sys, command, args, { repo, lang = '', home = homeOf(sys) }) {
    const vars = { repo, home, lang }, quote = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
    return {
        line: 'exec ' + sandboxed('exec ' + [fill(command, vars), ...fill(args ?? [], vars)].map(quote).join(' '), { checkout: repo }),
        env: {
            PATH: [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'), HOME: vars.home, TMPDIR: process.env.TMPDIR ?? '/tmp', LANG: 'en_US.UTF-8',
            ...Object.fromEntries((sys.pass ?? []).filter(k => process.env[k]).map(k => [k, process.env[k]])), ...fill(sys.env ?? {}, vars),
        },
    };
}

/** Builds (or refreshes) a tool's index; returns the wall time in ms, null for a tool with nothing to build. */
export function indexWith(sys, where) {
    if (!sys.index) return null;
    const run = confined(sys, sys.index.command, sys.index.args, where), t = performance.now();
    const r = spawnSync('/bin/bash', ['-c', run.line], { cwd: where.repo, encoding: 'utf8', env: run.env, timeout: 7_200_000, maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(`${sys.name}: indexing failed (${r.status ?? r.signal}): ${(r.stderr || r.stdout || '').slice(-400)}`);
    return performance.now() - t;
}

/** A minimal MCP client over stdio (newline-delimited JSON-RPC). */
export async function startSystem(sys, where) {
    const run = confined(sys, sys.command, sys.args, where), beside = sys.alongside && confined(sys, sys.alongside.command, sys.alongside.args, where);
    const helper = beside && spawn('/bin/bash', ['-c', beside.line], { cwd: where.repo, stdio: 'ignore', env: beside.env });
    const child = spawn('/bin/bash', ['-c', run.line], { cwd: where.repo, stdio: ['pipe', 'pipe', 'pipe'], env: run.env });
    let buf = '', next = 1, stopped = false;
    const pending = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            const p = msg.id != null && !msg.method ? pending.get(msg.id) : null;
            if (p) { pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
        }
    });
    child.stderr.on('data', () => {});
    const failed = new Promise((_, reject) => child.on('exit', (code) => { if (!stopped) reject(new Error(`${sys.name}: server exited (${code})`)); }));
    failed.catch(() => {});
    const request = (method, params) => Promise.race([failed, new Promise((resolve, reject) => {
        const id = next++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    })]);
    await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'graph-indexer-arena', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return {
        listTools: async () => (await request('tools/list', {})).tools ?? [],
        /** `all`: text content plus structured content serialised; `read`: what an agent reads. */
        async call(name, args) {
            const r = await request('tools/call', { name, arguments: args });
            const text = (r.content ?? []).map(c => c.text ?? '').join('\n'), structured = r.structuredContent ? JSON.stringify(r.structuredContent) : '';
            return { all: [text, structured].join('\n'), read: text.trim() ? text : structured, failed: !!r.isError };
        },
        stop: () => { stopped = true; child.kill(); helper?.kill(); },
    };
}

/** The identifier of the symbol declared at `line`, from the rows of a lookup's answer. */
function pickId(text, lookup, line) {
    const from = lookup.zeroBased ? 1 : 0;
    const rows = [...text.matchAll(new RegExp(lookup.rows, 'gm'))].map(m => m.groups).map(g => ({ id: g.id, start: Number(g.line ?? g.start ?? NaN) + from, end: Number(g.line ?? g.end ?? NaN) + from }));
    const at = rows.filter(r => r.start <= line && line <= r.end).sort((a, b) => (a.end - a.start) - (b.end - b.start));
    return (at[0] ?? rows[0])?.id;
}

/** Asks a tool where a declaration is used: the answer's text, and how many characters of it there are to read. */
export async function ask(srv, refs, d, repo) {
    const vars = { name: d.name, qname: d.qname, owner: d.qname.split('.').slice(0, -1).pop() ?? '', path: d.path, abspath: path.join(repo, d.path), line: d.line, repo };
    const answers = [];
    if (refs.lookup) {
        const r = await srv.call(refs.lookup.tool, fill(refs.lookup.arguments ?? {}, vars));
        answers.push({ ...r, all: '' });
        vars.id = pickId(r.read, refs.lookup, d.line);
    }
    if (!refs.lookup || vars.id) for (const c of refs.calls ?? [refs]) {
        const args = fill(c.arguments ?? {}, vars);
        for (let from = 0; ; from += refs.pages.step) {
            const r = await srv.call(c.tool, from ? { ...args, [refs.pages.argument]: from } : args);
            answers.push(r);
            if (!refs.pages || !new RegExp(refs.pages.more).test(r.read)) break;
        }
    }
    return { text: answers.map(a => a.all).join('\n'), size: answers.reduce((n, a) => n + a.read.length, 0) };
}

/**
 * A line without its comment: a rough cut, in the tools' favour. Strings stay, because a template, an f-string or a format
 * string holds code; a name in one that is no use counts for nobody (only the lines the judge lists are given to a function's row).
 */
const codeOnly = (l) => /^\s*(\*|\/\*|\/\/|#)/.test(l) ? '' : l.replace(/\s(\/\/|#).*$/, '');

/** Whether a line writes the name in a comment and nowhere else: some judges read comments and some do not, so none is asked. */
export function onlyInComment(line, word, language) {
    const l = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, x => x[0] + ' '.repeat(x.length - 2) + x[0]);
    const at = l.search(language === 'python' ? /#/ : /\/\/|\/\*|^\s*\*(?=[\s/]|$)/);
    return at >= 0 && word.test(line.slice(at)) && !word.test(line.slice(0, at));
}

/**
 * Every `path:line` a text names, for the repository's files: `src/a.ts:12`, `src/a.ts:12:5`, `"file": "src/a.ts", "line": 12`
 * (JSON), absolute paths under the repository included, and ranges (`src/a.ts:10-24`, and JSON rows `["src/a.ts", line]` or
 * `["src/a.ts", null, start, end]`), which are given to `span`.
 */
function locationsIn(text, rel, files, span) {
    const out = new Set(), add = (f, l) => { if (files.has(f)) out.add(`${f}:${l}`); };
    const RANGE = /([\w./@~+-]+\.[A-Za-z]{1,5}):(\d+)-(\d+)\b/g;
    for (const m of text.matchAll(RANGE)) if (files.has(rel(m[1]))) span(rel(m[1]), +m[2], +m[3]);
    text = text.replace(RANGE, '');
    for (const m of text.matchAll(/\[[^\[\]{}]*\]/g)) {
        let row; try { row = JSON.parse(m[0]); } catch { continue; }
        const num = (v) => v != null && v !== '' && /^\d+$/.test(String(v)) ? Number(v) : null;
        row.forEach((x, i) => {
            const f = typeof x === 'string' ? rel(x) : '';
            if (!files.has(f)) return;
            if (num(row[i + 1]) != null) add(f, num(row[i + 1]));
            else if (num(row[i + 2]) != null && num(row[i + 3]) != null) span(f, num(row[i + 2]), num(row[i + 3]));
        });
    }
    for (const m of text.matchAll(/([\w./@~+-]+\.[A-Za-z]{1,5}):(\d+)/g)) add(rel(m[1]), m[2]);
    for (const m of text.matchAll(/([\w./@~+-]+\.[A-Za-z]{1,5}):(\d+(?:,\d+)+)/g)) for (const n of m[2].split(',')) add(rel(m[1]), n);
    for (const m of text.matchAll(/"(?:file|path|filePath|file_path)"\s*:\s*"([^"]+)"[^{}]*?"(?:line|startLine|start_line|lineNumber)"\s*:\s*(\d+)/g)) add(rel(m[1]), m[2]);
    // grouped by file: a line naming a file, then indented lines that start with a line number
    let cur = null;
    for (const l of text.split('\n')) {
        const head = /^(\S+)(?:\s{2,}.*)?$/.exec(l), row = /^\s+(?:L)?(\d+)\b/.exec(l);
        if (head && files.has(rel(head[1]))) cur = rel(head[1]);
        else if (cur && row) add(cur, row[1]);
        else if (!/^\s/.test(l)) cur = null;
    }
    return out;
}

/**
 * The uses an answer claims, read by its entry's rules: `at`, a Set of `path:line`; `through`, those of them the answer
 * marks as reached through a base type; and `spans`, the lines with the name in each function it names instead of a line. `src` holds the repository's side: { root, files, linesOf, aroundOf }.
 */
export function readAnswer(refs, text, d, { root, files, linesOf, aroundOf }) {
    const rel = (p) => { const f = p.replace(/\\/g, '/'); return (f.startsWith(root + '/') ? f.slice(root.length + 1) : f).replace(/^\.\//, ''); };
    const word = wordOf(d.name);
    const within = (f, a, b) => { const ls = linesOf(f), out = []; for (let i = Math.max(1, a); i <= Math.min(ls.length, b); i++) if (word.test(codeOnly(ls[i - 1]))) out.push(i); return out; };
    const stop = refs.stopAt && new RegExp(refs.stopAt), ignore = refs.ignoreLines && new RegExp(refs.ignoreLines);
    if (stop || ignore) {
        const all = text.split('\n'), end = stop ? all.findIndex(l => stop.test(l)) : -1;
        text = (end >= 0 ? all.slice(0, end) : all).filter(l => !ignore?.test(l)).join('\n');
    }
    if (refs.definition) {
        const heads = [...text.matchAll(new RegExp(refs.definition, 'gm'))].map((m, i, all) => ({ from: m.index, to: all[i + 1]?.index ?? text.length, far: rel(m.groups.file) === d.path ? Math.abs(Number(m.groups.line) - d.line) : Infinity }));
        const own = heads.filter(h => h.far < Infinity).sort((a, b) => a.far - b.far)[0];
        if (heads.length) text = own ? text.slice(own.from, own.to) : '';
    }
    let at = new Set();
    const through = new Set(), spans = [];
    // (what is written in a file outside its functions, which have rows of their own)
    const wholeFile = (f) => spans.push(within(f, 1, Infinity).filter(n => !aroundOf(f, n)).map(n => `${f}:${n}`));
    const span = (f, a, b) => { if (!a && !b) return wholeFile(f); const lines = within(f, a, b); spans.push((lines.length ? lines : [Math.max(1, a)]).map(l => `${f}:${l}`)); };
    if (!refs.rows) at = locationsIn(text, rel, files, span);
    else {
        const from = refs.zeroBased ? 1 : 0, marked = refs.through && new RegExp(refs.through);
        let head = null;
        for (const m of text.matchAll(new RegExp(refs.rows, 'gm'))) {
            const g = m.groups;
            if (g.head) { head = rel(g.head); continue; }
            const f = g.file ? rel(g.file) : head;
            if (!files.has(f)) continue;
            const lines = g.line || g.lines ? (g.line ?? g.lines).match(/\d+/g).map(n => Number(n) + from) : [];
            if (g.start && g.end) span(f, Number(g.start) + from, Number(g.end) + from);
            else if ('start' in g) wholeFile(f); // a row that names a file and no lines of it
            const end = text.indexOf('\n', m.index + m[0].length), whole = marked && text.slice(m.index, end < 0 ? undefined : end);
            for (const n of lines) { at.add(`${f}:${n}`); if (whole && marked.test(whole)) through.add(`${f}:${n}`); }
        }
    }
    for (const x of [...at]) {
        const i = x.lastIndexOf(':'), f = x.slice(0, i), n = Number(x.slice(i + 1)), named = word.test(linesOf(f)[n - 1] ?? ''), e = refs.around || !named ? aroundOf(f, n) : null;
        if (e) {
            const lines = [...new Set([...within(f, e[0], e[1]), ...named ? [n] : []])];
            spans.push((lines.length ? lines : [e[0]]).map(l => `${f}:${l}`)); at.delete(x);
        } else if (refs.around && named) { // (outside every function: the row's function is the file itself)
            spans.push([n, ...within(f, 1, Infinity).filter(l => l !== n && !aroundOf(f, l))].map(l => `${f}:${l}`)); at.delete(x);
        }
    }
    return { at, through, spans };
}

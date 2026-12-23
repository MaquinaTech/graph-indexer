/**
 * `graph-indexer hook <event>`: agent hooks that put the index into the agent's normal loop.
 *
 * Reads the hook payload on stdin (Claude Code's format, which Codex, Copilot CLI, Devin and VS Code
 * share; Gemini CLI and Cursor tool names are recognised too) and, only when it has something
 * useful to add, prints the host's "additional context" field:
 *
 *   post-tool       after an edit: the edit checker on the edited file (syntax errors introduced,
 *                   calls that no longer fit a changed signature, removed names still in use);
 *                   after a search for a definition that did not find it: where it is defined;
 *                   after a read: the indirection the lines involve, resolved (which override runs,
 *                   which table entry handles a key, what reaches a method by a built name, what a
 *                   decorator is — silent when there is none, never repeated in a session);
 *                   while the agent is crawling (three or more searches and reads since its last
 *                   edit): after a read, where the names used in the lines it read are defined, and
 *                   after a grep for a name several definitions share, which definition is which
 *   session-start   says nothing: notes where the session starts from, and builds a missing index in the background
 *   subagent-start  says nothing (earlier versions wrote this hook)
 *   acted           says nothing: marks that the session called a tool that can change files (see `runHook`)
 *   stop            when the agent is about to finish a session that changed code: a fixed reminder to go over the change,
 *                   once a session
 *
 * `init` writes `session-start` and `stop`; the Claude Code plugin, those and `acted`. What `post-tool` adds is for hosts without a hook at the
 * end (the OpenCode plugin) and for installations of earlier versions: told where to look while they work, agents read
 * less of the code around what they change, and change it less correctly (docs/AGENTIC-BENCHMARK.md).
 *
 * Staying quiet until the agent is crawling matters: context added to every search made "where is
 * X" questions dearer in other projects' measurements. Fail-open by design: any error, timeout or
 * irrelevant input prints nothing and exits 0. Context is phrased as facts.
 *
 * A resident process (the MCP server, or `graph-indexer daemon`) answers when one runs for the
 * repository, with the index already open (src/cli/resident.mjs); otherwise the hook opens the
 * index itself and starts a daemon for the next calls.
 */
import { safeText } from '../util/safe-text.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findRepoRoot, dataDir, DATA_DIR_NAME } from '../util/paths.mjs';
import { indexFile } from '../index/fingerprint.mjs';
import { gitUntil } from '../util/git.mjs';
import { gitRootOf, tooBroad } from '../mcp/roots.mjs';
import { GIT_BUDGET_MS } from './session.mjs';
import { codeSpecForPath as specForPath } from '../parse/languages.mjs'; // hooks report on code files only

const MAX_CONTEXT = 1500;
// a list item, and the end of a question (with what may close a sentence after it: a quote, a bracket, an emphasis mark, an emoji)
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s/;
const ASKS = /[?？؟][\s*_)\]"'”’»`~\p{Extended_Pictographic}\uFE0F\u200D]*$/u;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'write', 'apply_patch', 'replace', 'write_file']);
const GREP_TOOLS = new Set(['Grep', 'grep', 'search_file_content', 'grep_search']);
const READ_TOOLS = new Set(['Read', 'read_file', 'read', 'view']);
const SHELL_TOOLS = new Set(['Bash', 'shell', 'Shell', 'run_shell_command', 'exec_command']);
// navigation calls since the last edit from which the agent counts as crawling
const CRAWL = 3;
const DEF_SEARCH = /\b(def|class|function|func|fn|interface|struct|trait|enum|type)\s+(\\?\(?)?\w/;
const SEARCH_CMD = /(?:^|[|;&(]\s*|\s)(grep|egrep|fgrep|rg|ugrep|ag|ack|git\s+grep)\s+(.*)$/;
const STOP_IDENTS = new Set(['function', 'return', 'import', 'export', 'const', 'class', 'async', 'await', 'self', 'this', 'true', 'false', 'null', 'None', 'TODO', 'FIXME', 'test', 'error', 'string']);

async function readStdin() {
    if (process.stdin.isTTY) return {};
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

/** Cursor's own hook events are camelCase (`postToolUse`) and take `additional_context`. */
const isCursor = (input) => /^[a-z]/.test(input.hook_event_name ?? '') || input.cursor_version != null;

/** What the hook prints for `context` in the calling host's format, or null for nothing. */
function format(event, context, input = {}) {
    if (!context) return null;
    context = safeText(context);
    const text = context.length > MAX_CONTEXT ? context.slice(0, MAX_CONTEXT - 1) + '…' : context;
    const out = isCursor(input) ? { additional_context: text } : { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
    return JSON.stringify(out);
}

/** The text a tool returned, whatever the host's shape (string, Bash {stdout}, Grep {content}). */
function responseText(input) {
    const r = input.tool_response ?? input.tool_result ?? input.toolResult ?? null;
    if (r == null) return null;
    if (typeof r === 'string') return r;
    if (typeof r.stdout === 'string') return r.stdout;
    if (typeof r.content === 'string') return r.content;
    if (typeof r.file?.content === 'string') return r.file.content;
    if (Array.isArray(r.content)) return r.content.map(c => c?.text ?? '').join('\n');
    return JSON.stringify(r);
}

/** Navigation calls since the last edit and definitions already shown, per session (crawl detector). */
function sessionState(input) {
    const id = String(input.session_id ?? input.sessionId ?? input.conversation_id ?? 'default').replace(/[^\w.-]/g, '_').slice(0, 80);
    // a per-user directory closed to others: in a shared temp dir another user could otherwise read
    // the state or plant links that the next save writes through
    const dir = path.join(os.tmpdir(), `graph-indexer-hooks-${process.getuid?.() ?? 'user'}`);
    const file = path.join(dir, `${id}.json`);
    const privateDir = () => {
        if (process.platform === 'win32') return true;
        try { const d = fs.lstatSync(dir); return d.isDirectory() && d.uid === process.getuid() && (d.mode & 0o077) === 0; } catch { return false; }
    };
    let st = { nav: 0, shown: [] };
    try { if (privateDir() && fs.lstatSync(file).isFile()) st = { ...st, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* first call */ }
    return {
        st,
        save() {
            try {
                fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                if (!privateDir()) return;
                st.shown = st.shown.slice(-400);
                const tmp = `${file}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify(st), { flag: 'wx', mode: 0o600 });
                fs.renameSync(tmp, file);
            } catch { /* optional */ }
        },
        /** A mark of the session, a file of its own: false when it was there already, so one caller only makes it, however many hooks run at once (`init`'s and the plugin's do). */
        mark(what) {
            try {
                fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                if (privateDir()) fs.writeFileSync(`${file}.${what}`, '', { flag: 'wx', mode: 0o600 });
            } catch (e) { return e.code !== 'EEXIST'; }
            return true;
        },
        marked(what) { try { return privateDir() && fs.lstatSync(`${file}.${what}`).isFile(); } catch { return false; } },
        unmark(what) { try { if (privateDir()) fs.rmSync(`${file}.${what}`, { force: true }); } catch { /* optional */ } },
    };
}

/**
 * The commands of a shell line, split at `;`, `&&`, `||` and newlines outside quotes, with heredoc
 * bodies dropped and `cd DIR` steps left out (agents write `cd repo; sed -n …; grep …`).
 */
export function shellSegments(command) {
    return splitShell(command).filter(x => !/^cd\s+\S+$/.test(x));
}

function splitShell(command) {
    const src = String(command ?? '');
    const out = [];
    let cur = '', q = null;
    const lines = src.split('\n');
    for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (q) { cur += ch; if (ch === q) q = null; else if (ch === '\\' && q === '"' && i + 1 < line.length) cur += line[++i]; continue; }
            if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
            if (ch === '\\' && i + 1 < line.length) { cur += ch + line[++i]; continue; }
            if (ch === ';' || (ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
                out.push(cur); cur = '';
                if (ch !== ';') i++;
                continue;
            }
            cur += ch;
        }
        if (q) { cur += '\n'; continue; } // a quoted string spanning lines
        // a heredoc (`<<'EOF'`): skip its body up to the delimiter
        const hd = /<<-?\s*['"]?(\w+)['"]?/.exec(cur);
        out.push(cur); cur = '';
        if (hd) while (li + 1 < lines.length && lines[li + 1].trim() !== hd[1]) li++;
        if (hd) li++;
    }
    if (cur) out.push(cur);
    return out.map(x => x.trim()).filter(Boolean);
}

/** A file read through the shell: [file, from, to] for `sed -n 'a,bp' f`, `head -n N f`, `cat f`, `nl -ba f | sed -n …`. */
export function shellRead(command) {
    return shellReads(command)[0] ?? null;
}

/** Every file read in a shell line (`cd repo; sed -n 10,40p a.py; sed -n 5,9p b.py`), relative paths resolved against a `cd` before them. */
export function shellReads(command) {
    const out = [];
    let dir = null;
    const at = (f) => (dir && !path.isAbsolute(f) ? path.join(dir, f) : f);
    for (const c of splitShell(command)) {
        let m;
        if ((m = /^cd\s+(['"]?)(\S+)\1$/.exec(c))) { dir = path.isAbsolute(m[2]) ? m[2] : path.join(dir ?? '', m[2]); continue; }
        if ((m = /^(?:nl\s+-ba\s+|cat\s+-n\s+)(\S+)\s*\|\s*sed\s+-n\s+['"]?(\d+),(\d+)p['"]?\s*$/.exec(c))) out.push([at(m[1]), +m[2], +m[3]]);
        else if ((m = /^sed\s+-n\s+['"]?(\d+),(\d+)p['"]?\s+(\S+)\s*$/.exec(c))) out.push([at(m[3]), +m[1], +m[2]]);
        else if ((m = /^head\s+-(?:n\s*)?(\d+)\s+(\S+)\s*$/.exec(c))) out.push([at(m[2]), 1, +m[1]]);
        else if ((m = /^cat\s+(?:-n\s+)?(\S+\.\w+)\s*$/.exec(c))) out.push([at(m[1]), 1, 2000]);
    }
    return out;
}

/** Minimal shell-words split (quotes and escapes) for extracting a grep pattern. */
function shellWords(s) {
    const out = [];
    let cur = '', q = null, any = false;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (q) { if (ch === q) q = null; else if (ch === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]; else cur += ch; continue; }
        if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
        if (ch === '\\' && i + 1 < s.length) { cur += s[++i]; any = true; continue; }
        if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
        if (ch === '|' || ch === ';' || ch === '&') { if (cur || any) out.push(cur); break; }
        cur += ch;
    }
    if (cur || any) out.push(cur);
    return out;
}

/** The pattern of a grep-like shell command (first non-option word, or the value of -e). */
export function grepPattern(command) {
    // SEARCH_CMD backtracks quadratically on a long command of many spaces; a pattern sits at its start
    const m = SEARCH_CMD.exec(String(command ?? '').slice(0, 4096));
    if (!m) return null;
    const words = shellWords(m[2]);
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w === '-e' || w === '--regexp') return words[i + 1] ?? null;
        if (w.startsWith('-')) { if (/^-(A|B|C|m|g|t|T|-type|-glob|-include|-exclude|-max-count)$/.test(w)) i++; continue; }
        return w;
    }
    return null;
}

const hasIndex = (root) => { try { return fs.existsSync(indexFile(root)); } catch { return false; } };

/** The index for one hook call when no resident process answers: opened, synced, closed after. */
function localIndex(root) {
    return async () => {
        if (!hasIndex(root)) return null; // never build a whole index inside a tool hook
        const { CodeIntel } = await import('../query/intel.mjs');
        // (the history is left to a process that stays: after a commit its walk can take longer than a hook has)
        const intel = new CodeIntel({ root, history: false });
        await intel.open();
        return { intel, release: () => intel.close() };
    };
}

/** What the edit checker found broken, a line each. */
function problemLines(r) {
    if (r.error) return [];
    const lines = [];
    for (const e of r.syntax.slice(0, 3)) lines.push(`${e.path}:${e.line} has a new syntax error (${e.missing ? `missing ${e.missing}` : 'unexpected code'}): ${e.text.slice(0, 100)}`);
    for (const a of r.arity.slice(0, 4)) {
        const sites = a.sites.slice(0, 4).map(x => `${x.path}:${x.line} (passes ${x.keyword ? `${x.keyword}=` : x.argc.n})`).join(', ');
        lines.push(a.newCall ? `The call at ${sites} does not fit ${a.target}, which takes ${a.is} argument(s).`
            : a.keyword ? `${a.target} no longer takes a keyword that ${a.sites.length} of its ${a.total} call sites pass: ${sites}${a.sites.length > 4 ? ', …' : ''}.`
            : `${a.target} now takes ${a.is} argument(s) (was ${a.was}); ${a.sites.length} of its ${a.total} call sites no longer fit: ${sites}${a.sites.length > 4 ? ', …' : ''}.`);
    }
    for (const m of (r.imports ?? []).slice(0, 3)) {
        lines.push(`${m.path} was ${m.movedTo ? `moved to ${m.movedTo}` : 'deleted'} but ${m.total} import(s) still use its old path: ${m.sites.slice(0, 4).map(x => `${x.path}:${x.line}`).join(', ')}${m.total > 4 ? ', …' : ''}.`);
    }
    for (const m of r.removed.slice(0, 3)) {
        const at = [...m.uses, ...m.imports];
        const uses = at.slice(0, 4).map(u => `${u.path}:${u.line}`).join(', ');
        lines.push(`${m.qname} no longer exists in ${m.path} but is still used ${m.total + m.imports.length} time(s): ${uses}${m.total + m.imports.length > 4 ? ', …' : ''}.`);
    }
    return lines;
}

async function afterEdit(root, input, acquire, files = null) {
    if (!files) {
        const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path ?? null;
        if (!file) return null;
        files = [path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join('/') : file];
    }
    files = files.filter(rel => !rel.startsWith('..') && specForPath(rel)).slice(0, 6);
    if (!files.length) return null;
    const ix = await acquire();
    if (!ix) return null;
    const { intel } = ix;
    try {
        const { checkChanges } = await import('../query/check.mjs');
        const r = await checkChanges(intel, { files, tests: false });
        if (r.error) return null;
        const lines = problemLines(r);
        if (!lines.length) return null;
        return `graph-indexer check after this edit:\n- ${lines.join('\n- ')}\n(check_changes lists everything, including the tests to run.)`;
    } finally { ix.release(); }
}

async function afterGrep(root, input, crawling, acquire) {
    const shell = !GREP_TOOLS.has(input.tool_name);
    const pattern = shell ? grepPattern(input.tool_input?.command) : input.tool_input?.pattern;
    if (!pattern || pattern.length > 200) return null;
    const { identifierOf } = await import('../query/textsearch.mjs');
    const literal = shell && /(^|\s)(-F|--fixed-strings)\b/.test(input.tool_input?.command ?? '');
    const ident = identifierOf(pattern, literal);
    if (!ident || ident.length < 3 || STOP_IDENTS.has(ident)) return null;
    const out = responseText(input);
    // a search for a definition that did not find it: say where it is (always — it replaces the
    // next search). A search for uses is left alone unless the agent is crawling.
    const defSearch = DEF_SEARCH.test(pattern) || (out != null && out.trim() === '');
    const foundDef = out != null && new RegExp(`\\b(def|class|function|func|fn|interface|struct|trait|enum|type)\\s+${ident}\\b`).test(out);
    if (!(defSearch && !foundDef) && !crawling) return null;
    const ix = await acquire();
    if (!ix) return null;
    const { intel } = ix;
    try {
        const defs = intel.store.all(`SELECT s.id, s.qname, s.kind, s.start_line, s.end_line, s.sig, f.path, f.is_test,
                (SELECT COUNT(*) FROM refs r WHERE r.dst_id = s.id) AS uses
            FROM symbols s JOIN files f ON f.id = s.file_id
            WHERE s.name = ? AND s.kind IN ('function','method','class','interface','struct','trait','enum','type','field','property','constant','constructor')
            ORDER BY uses DESC, f.is_test, f.path`, ident);
        // one entry per qualified name (overloads, re-declarations)
        const byQ = new Map();
        for (const d of defs) { const p = byQ.get(d.qname); if (!p) byQ.set(d.qname, { ...d }); else p.uses += d.uses; }
        const list = [...byQ.values()].filter(d => !d.is_test || d.uses > 0);
        if (!list.length) return null;
        if (defSearch && !foundDef) {
            const shown = list.slice(0, 3).map(d => `${d.qname} → ${d.path}:${d.start_line}-${d.end_line}  ${String(d.sig ?? d.kind).replace(/\s+/g, ' ').slice(0, 110)}`);
            return `graph-indexer: "${ident}" is defined at:\n  ${shown.join('\n  ')}${list.length > 3 ? `\n  (${list.length - 3} more definitions with this name)` : ''}`;
        }
        const unbound = intel.store.get(`SELECT COUNT(*) AS n FROM refs WHERE name = ? AND dst_id IS NULL AND kind IN ('call','new')`, ident)?.n ?? 0;
        const totalUses = list.reduce((n, d) => n + d.uses, 0);
        if (list.length === 1 && totalUses < 8) return null; // one definition, few uses: grep output is already clear
        const shown = list.slice(0, 5).map(d => `${d.qname} (${d.path}:${d.start_line}, ${d.uses} bound use${d.uses === 1 ? '' : 's'})`);
        const head = list.length === 1
            ? `graph-indexer: "${ident}" is ${shown[0]}`
            : `graph-indexer: "${ident}" names ${list.length} different definitions — ${shown.join('; ')}${list.length > 5 ? `; ${list.length - 5} more` : ''}`;
        return `${head}.${unbound ? ` ${unbound} same-name call${unbound === 1 ? ' has' : 's have'} a receiver of unknown type.` : ''} find_references on one qualified name lists only its uses, with the enclosing function of each.`;
    } finally { ix.release(); }
}

/**
 * After a read: the indirection the lines involve, resolved (which override runs, which table entry
 * handles a key, what reaches a method by a built name, what a decorator is) — always, since it is
 * silent when there is none; and while the agent is crawling, where the names the lines use are defined.
 */
async function afterRead(root, input, state, crawling, acquire) {
    let reads = [];
    if (READ_TOOLS.has(input.tool_name)) {
        const file = input.tool_input?.file_path ?? input.tool_input?.path ?? input.tool_input?.absolute_path ?? null;
        let from = 1, to = 2000;
        const off = Number(input.tool_input?.offset ?? 0), lim = Number(input.tool_input?.limit ?? 0);
        if (off > 0) from = off;
        if (lim > 0) to = from + lim - 1;
        if (file) reads = [[file, from, to]];
    } else reads = shellReads(input.tool_input?.command);
    const cwd = input.cwd || root;
    const ranges = reads.map(([file, from, to]) => {
        const abs = path.isAbsolute(file) ? file : path.join(cwd, file);
        return { rel: path.relative(root, abs).split(path.sep).join('/'), from, to };
    }).filter(r => !r.rel.startsWith('..') && specForPath(r.rel)).slice(0, 4);
    if (!ranges.length) return null;
    const ix = await acquire();
    if (!ix) return null;
    const { intel } = ix;
    try {
        await intel.revalidate([...new Set(ranges.map(r => r.rel))]); // a long-lived index may not have seen the file change yet
        const facts = [], defs = [];
        const { factsForRange, renderFacts } = await import('../query/facts.mjs');
        const { definitionsUsed } = await import('../query/read.mjs');
        state.st.facts ??= [];
        for (const { rel, from, to } of ranges) {
            const fs1 = factsForRange(intel, rel, from, to, { max: Math.max(1, 4 - facts.length), shown: new Set(state.st.facts) });
            for (const f of fs1) { state.st.facts.push(f.key); facts.push(f); }
            if (crawling) {
                const n = Math.max(1, to - from + 1);
                const { rows } = definitionsUsed(intel, rel, from, to, { max: Math.min(12, Math.max(4, Math.round(n / 15))), skipIds: new Set(state.st.shown) });
                for (const r of rows) { state.st.shown.push(r.id); if (defs.length < 12) defs.push(r); }
            }
        }
        const out = [];
        if (facts.length) out.push(`graph-indexer, resolved for these lines:\n${renderFacts(facts).map(l => `  ${l}`).join('\n')}`);
        if (defs.length) out.push(`graph-indexer: where names used in these lines are defined (read them directly instead of searching):\n${defs.map(r => `  ${r.qname} → ${r.path}:${r.start_line}  ${String(r.sig || r.kind).replace(/\s+/g, ' ').replace(/\s+#.*$/, '').slice(0, 100)}`).join('\n')}`);
        return out.length ? out.join('\n') : null;
    } finally { ix.release(); }
}

/**
 * Source files a shell command changed (`sed -i`, a Python heredoc that rewrites a file, a patch):
 * the working tree's modified and new files whose modification time moved since the hook last
 * looked, so the edit checker also follows edits made without the edit tool.
 */
async function shellEdits(root, state, until) {
    // hardened (gitUntil): a repository's core.fsmonitor or filters would otherwise run
    const status = await gitUntil(root, until, 'status', '--porcelain', '--untracked-files=all', '-z');
    if (status == null) return [];
    // status names paths from the top of the work tree: the index's root can be a directory inside it
    const prefix = ((await gitUntil(root, until, 'rev-parse', '--show-prefix')) ?? '').trim();
    const seen = state.st.mtimes ??= {};
    const changed = [];
    for (const e of status.split('\0')) {
        if (e.length < 4 || e.startsWith('D') || e[1] === 'D') continue;
        if (prefix && !e.slice(3).startsWith(prefix)) continue;
        const rel = e.slice(3 + prefix.length);
        if (!specForPath(rel) || rel.startsWith(DATA_DIR_NAME + '/')) continue;
        let m;
        try { m = fs.statSync(path.join(root, rel)).mtimeMs; } catch { continue; }
        if (seen[rel] !== m) { seen[rel] = m; changed.push(rel); }
    }
    return changed;
}

// The words are the ones that were measured. With Sonnet 5.6, naming what the history and the index of the repository point to, in
// place of the general list or after it, settled no more of what a maintainer would still ask for (docs/AGENTIC-BENCHMARK.md)
const REMINDER = `Before you finish. Go over the change as a maintainer of this repository would:
1. The request, sentence by sentence, against what you changed: is anything missing, or done otherwise than asked?
2. What goes with the change: tests for the new behaviour; the documents, translations, changelogs and configuration that speak of what changed.
Do what belongs to this change, and leave alone what does not. Say in a document only what the code now does. Open together the files you need.
Your edits are above: print the diff only if you no longer have them. Then end with the summary of the whole change.`;

/** Whether a message ends asking the user something: its last line does, or the list of options that follows it. */
function endsAsking(message) {
    const lines = String(message ?? '').trimEnd().split('\n');
    while (lines.length > 1 && (LIST_ITEM.test(lines.at(-1)) || !lines.at(-1).trim())) lines.pop();
    return ASKS.test(lines.at(-1).trimEnd());
}

/**
 * The reminder, when the agent is about to stop: once a session, and only if the session itself changed code (session.mjs).
 * An agent that is already going on because of a hook, or that ends by asking something, is let go.
 */
async function beforeStop(root, input, until) {
    if (input.stop_hook_active || endsAsking(input.last_assistant_message)) return null;
    const state = sessionState(input);
    if (state.st.reminded) return null;
    const { changedInSession, isCode, onlyLooked } = await import('./session.mjs');
    if (!(await changedInSession(root, state.st.start, until)).some(isCode) || (input.acted === undefined ? onlyLooked(input.transcript_path) : !input.acted)) return null;
    state.st.reminded = true;
    state.save();
    return state.mark('said') ? REMINDER : null;
}

/**
 * One hook call: what the hook prints (in the calling host's format), or null. `acquire()` gives
 * the index: opened for this call, or the resident process's own.
 */
export async function handleHook(event, input, { root, acquire, until = Date.now() + GIT_BUDGET_MS }) {
    let text = null, name = input.hook_event_name ?? null;
    if (event === 'post-tool') {
        name ??= 'PostToolUse';
        const tool = input.tool_name ?? input.toolName ?? '';
        const command = input.tool_input?.command;
        const state = sessionState(input);
        if (EDIT_TOOLS.has(tool)) {
            state.st.nav = 0;
            await shellEdits(root, state, until); // so a later shell command does not report this edit again
            state.save();
            text = await afterEdit(root, input, acquire);
        } else if (GREP_TOOLS.has(tool) || (SHELL_TOOLS.has(tool) && grepPattern(command))) {
            state.st.nav++;
            state.save();
            text = await afterGrep(root, input, state.st.nav >= CRAWL, acquire);
        } else if (READ_TOOLS.has(tool) || (SHELL_TOOLS.has(tool) && shellRead(command))) {
            state.st.nav++;
            text = await afterRead(root, input, state, state.st.nav >= CRAWL, acquire);
            state.save();
        } else if (SHELL_TOOLS.has(tool)) {
            // any other command may have edited files (`sed -i`, a script): check what it changed
            const changed = await shellEdits(root, state, until);
            if (changed.length) state.st.nav = 0;
            state.save();
            if (changed.length) text = await afterEdit(root, input, acquire, changed);
        }
    } else if (event === 'stop') {
        name ??= 'Stop';
        text = await beforeStop(root, input, until);
    } else if (event === 'session-start') {
        // nothing is said: where the session starts from is noted, what `stop` tells its change from. One that is compacted
        // goes on from where it was; one that is resumed starts again, others may have worked in between
        const state = sessionState(input);
        if (input.source === 'compact' && state.st.start) return null;
        const { noteStart } = await import('./session.mjs');
        state.st.start = await noteStart(root, until);
        if (input.source !== 'resume') { delete state.st.reminded; state.unmark('said'); }
        state.unmark('acted');
        state.save();
        return null;
    }
    return format(name, text, input);
}

/**
 * Start a resident process (`graph-indexer daemon`) so later hook calls skip opening the index; at
 * session start it also builds a missing index. At most once a minute per repository, and never
 * from a tool hook in a repository without an index.
 */
function spawnResident(root, event) {
    const starting = event === 'session-start' || event === 'subagent-start';
    if (!starting && !hasIndex(root)) return;
    const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/graph-indexer.mjs');
    const off = process.env.GRAPH_INDEXER_RESIDENT === '0';
    if (off && (!starting || hasIndex(root))) return;
    try {
        const mark = path.join(dataDir(root), 'resident.started');
        try { if (Date.now() - fs.statSync(mark).mtimeMs < 60_000) return; } catch { /* first time */ }
        fs.writeFileSync(mark, String(Date.now()));
        // without a resident, still build a missing index in the background so the first query is fast
        spawn(process.execPath, [bin, off ? 'index' : 'daemon', '--repo', root], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch { /* optional */ }
}

/**
 * The folder a hook serves, or null for none: the explicit `--repo`, else the git repository around the session's directory.
 * Never the home directory or the filesystem root (indexing those reads the whole disk): a session in a folder of its own
 * inside a home directory that is a repository (dotfiles) is served as that folder, as the MCP server does.
 */
export function hookRoot(repo, cwd, { gitOnly = false } = {}) {
    if (repo) return tooBroad(repo) ? null : path.resolve(repo);
    const top = findRepoRoot(cwd);
    if (!tooBroad(top)) return gitOnly && !gitRootOf(top) ? null : top;
    const here = path.resolve(cwd);
    return gitOnly || tooBroad(here) ? null : here;
}

/**
 * `acted`: whether the session did more than look is told by the marks `hook acted` leaves after its tools, and not by its
 * transcript. The Claude Code plugin runs both: what is in the plugin directory may not read the conversation.
 * `gitOnly`: nothing is done in a folder that is in no git repository (the plugin again: it runs wherever Claude Code is opened).
 */
export async function runHook(event, { repo = null, version = null, acted = false, gitOnly = false } = {}) {
    const until = Date.now() + GIT_BUDGET_MS; // one clock for all the git work of this hook
    const deadlineMs = event === 'post-tool' ? 4000 : 3000;
    let served = null;
    // fail open: never hold the agent up. What this hook had no time for, a resident started now has done by the next one
    const timer = setTimeout(() => { if (served) spawnResident(served, event); process.exit(0); }, deadlineMs);
    try {
        const input = await readStdin();
        if (event === 'acted') {
            const { looks } = await import('./session.mjs');
            if (!looks(input.tool_name ?? '')) sessionState(input).mark('acted');
            clearTimeout(timer);
            return;
        }
        if (acted) { delete input.transcript_path; input.acted = sessionState(input).marked('acted'); }
        // an explicit --repo wins over the session's directory (a session started elsewhere, with
        // the repository added to it)
        const root = hookRoot(repo, input.cwd || process.cwd(), { gitOnly });
        if (!root) { clearTimeout(timer); return; }
        const { askResident, residentRequired } = await import('./resident.mjs');
        const outcome = {};
        const reply = await askResident(root, { op: 'hook', event, input }, { version, totalMs: event === 'stop' ? 2800 : 2000, outcome });
        let out = null;
        if (reply) out = reply.out;
        // a resident that took too long with `stop` may have said it by now: the work is not done again here
        else if (!residentRequired() && !(event === 'stop' && outcome.timedOut)) {
            served = root;
            out = await handleHook(event, input, { root, acquire: localIndex(root), until });
            spawnResident(root, event);
        }
        if (out) process.stdout.write(out + '\n');
    } catch { /* fail open */ }
    clearTimeout(timer);
}

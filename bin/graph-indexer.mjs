#!/usr/bin/env node
/**
 * graph-indexer CLI.
 *
 *   graph-indexer serve   [--repo DIR]                MCP server on stdio (what agents launch)
 *   graph-indexer index   [--repo DIR]                build / update the index and print stats
 *   graph-indexer init    [--repo DIR] [--agents …]   wire the MCP server into your coding agents
 *   graph-indexer status  [--repo DIR]
 *   graph-indexer explore  <task in words> [--symbols a,b] [--path P] [--max-tokens N]
 *   graph-indexer search   <query>  [--or QUERY]… [--path P] [--kind K] [--limit N]
 *   graph-indexer read     <target>… [--full]           symbols, file:START-END ranges or files, with the
 *                                                        definitions each one uses
 *   graph-indexer symbol   <name>…  [--no-code]
 *   graph-indexer refs     <name>   [--kind K] [--path P] [--no-tests] [--limit N]
 *   graph-indexer callgraph <name>  [--direction callers|callees|both] [--depth N] [--no-tests]
 *   graph-indexer impact   [--symbols a,b] [--files x,y] [--diff] [--depth N]
 *   graph-indexer outline  [path]   [--focus TEXT] [--max-tokens N]
 *   graph-indexer files    <text|glob> [--path P]
 *   graph-indexer demo                             grep versus exact uses, on this repository
 *   graph-indexer viz      [symbol] [--out FILE] [--no-open]   the picture: atlas, reveal, ripple
 *
 * The query commands print exactly what the MCP tools return, so humans (and agents limited to a
 * shell) get the same answers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));

const argv = process.argv.slice(2);
const aliasOf = { 'idx-mcp': 'serve', 'idx-index': 'index', mcp: 'serve', references: 'refs', 'call-graph': 'callgraph', map: 'outline' };
const invokedAs = path.basename(process.argv[1] || '').replace(/\.m?js$/, '');
let cmd = aliasOf[invokedAs] ?? null;
if (!cmd && argv.length && !argv[0].startsWith('-')) { const c = argv.shift(); cmd = aliasOf[c] ?? c; }

function flag(name) { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; }
/** Every value of a repeatable option (`--or a --or b`). */
function opts(name) { const out = []; let v; while ((v = opt(name)) != null) out.push(v); return out; }
function opt(name, dflt = null) {
    const i = argv.indexOf(name);
    if (i < 0) return dflt;
    const v = argv[i + 1];
    argv.splice(i, 2);
    return v;
}

const log = (m) => process.stderr.write(`[graph-indexer] ${m}\n`);
// global options are consumed before any command joins the remaining words into a query
const repoArg = opt('--repo') ?? process.env.GRAPH_INDEXER_REPO ?? process.env.MCP_PROJECT_ROOT ?? null;

async function openIntel({ watch = false, background = false, quiet = false, at = null, history = undefined } = {}) {
    const { CodeIntel } = await import('../src/query/intel.mjs');
    const { findRepoRoot } = await import('../src/util/paths.mjs');
    const root = at ?? (repoArg ? path.resolve(repoArg) : findRepoRoot(process.cwd()));
    const intel = new CodeIntel({ root, log, watch, history });
    let last = 0;
    const onProgress = quiet ? null : (d, n) => {
        const now = Date.now();
        if (now - last > 1000 || d === n) { last = now; process.stderr.write(`\r[graph-indexer] indexing ${d}/${n} files`); if (d === n) process.stderr.write('\n'); }
    };
    // a failed opening (the index locked by another process) does not leave the database open
    try { await intel.open({ onProgress, background }); } catch (e) { try { intel.close(); } catch { /* not open */ } throw e; }
    return intel;
}

/** Options left over after a command took its own are typos, not part of the query. */
function rejectUnknownOptions() {
    const bad = argv.filter(a => /^--?[A-Za-z][\w-]*$/.test(a));
    if (!bad.length) return false;
    process.stderr.write(`Unknown option${bad.length > 1 ? 's' : ''} for "${cmd}": ${bad.join(' ')}\n\n${HELP}\n`);
    process.exitCode = 2;
    return true;
}

async function runTool(name, args) {
    return runTools([[name, args]]);
}

/** Several tool calls against one open index (e.g. `symbol A B C`), outputs separated by a blank line. */
async function runTools(calls) {
    if (rejectUnknownOptions()) return;
    // a resident process (MCP server or daemon) answers without opening and syncing the index again
    const { findRepoRoot } = await import('../src/util/paths.mjs');
    const { askResident, residentRequired } = await import('../src/cli/resident.mjs');
    const root = repoArg ? path.resolve(repoArg) : findRepoRoot(process.cwd());
    const reply = await askResident(root, { op: 'tool', calls }, { version: pkg.version, totalMs: 60_000 });
    const { safeText } = await import('../src/util/safe-text.mjs');
    // escaped here too: a resident of another version may answer
    if (reply?.unavailable && typeof reply.out === 'string') { process.stderr.write(safeText(reply.out) + '\n'); process.exitCode = 3; return; }
    if (reply && typeof reply.out === 'string') { process.stdout.write(safeText(reply.out) + '\n'); return; }
    if (residentRequired()) { process.stderr.write('graph-indexer: no resident process answers for this repository\n'); process.exitCode = 3; return; }
    // (what these commands answer has nothing of the history in it: they do not wait for its walk)
    const history = calls.every(([name]) => ['find_references', 'call_graph', 'read_code', 'search_text', 'get_symbol', 'rename_symbol', 'check_changes'].includes(name)) ? false : undefined;
    const intel = await openIntel({ quiet: true, history });
    const { callTool } = await import('../src/mcp/tools.mjs');
    try {
        const outs = [];
        for (const [name, args] of calls) outs.push(await callTool(intel, name, args, { cli: true }));
        process.stdout.write(safeText(outs.join('\n\n')) + '\n');
    } finally { intel.close(); }
}

/**
 * `--format mermaid|json` of refs, callgraph, impact and check: the view models of src/viz, from the
 * same queries as the text. mermaid: one fenced block per model (ready for a GitHub comment); json:
 * the model, or an array of them when several. Without the option the text output is untouched.
 */
function takeFormat() {
    const f = opt('--format');
    if (f == null) return null;
    if (f !== 'mermaid' && f !== 'json') { process.stderr.write(`--format takes mermaid or json, not "${f}"\n`); process.exitCode = 2; return false; }
    return f;
}
async function printModels(format, build) {
    if (rejectUnknownOptions()) return;
    const intel = await openIntel({ quiet: true });
    try {
        const models = (await build(intel)).filter(Boolean);
        const { toMermaidBlocks } = await import('../src/viz/mermaid.mjs');
        const { safeText } = await import('../src/util/safe-text.mjs');
        if (!models.length) { process.stderr.write('graph-indexer: nothing found to draw (no such symbol?)\n'); process.exitCode = 1; return; }
        // a model that carries an error (a failed check) is still printed, so a caller can read `.error`, but the exit code says it failed
        for (const m of models) if (m.error) { process.stderr.write(`graph-indexer: ${safeText(m.error)}\n`); process.exitCode = 1; }
        // safeText turns raw bidi/separator characters into `\uXXXX` text, which is also valid JSON
        process.stdout.write(safeText(format === 'mermaid' ? toMermaidBlocks(models) : JSON.stringify(models.length === 1 ? models[0] : models, null, 2)) + '\n');
    } finally { intel.close(); }
}

/**
 * Answer hooks and CLI queries for this index over the repository's local socket (see
 * src/cli/resident.mjs). Resolves to null when another process already does.
 */
async function serveResident(intel, { idleMs = 0, onIdle = null, readOnly = false } = {}) {
    const { startResident } = await import('../src/cli/resident.mjs');
    const hold = async () => ({ intel, release() {} });
    return startResident({
        root: intel.root, version: pkg.version, log, idleMs, onIdle,
        wanted: () => fs.existsSync(intel.dbPath),
        handle: async (req) => {
            if (req.op === 'hook') {
                const { handleHook, MAX_DEADLINE_MS } = await import('../src/cli/hook.mjs');
                // the time the hook that asks gives its git (GRAPH_INDEXER_HOOK_DEADLINE_MS), never more than the longest deadline
                const until = Number.isFinite(req.until) ? Math.min(req.until, Date.now() + MAX_DEADLINE_MS) : undefined;
                return handleHook(String(req.event ?? ''), req.input ?? {}, { root: intel.root, acquire: hold, until });
            }
            if (req.op === 'tool' && Array.isArray(req.calls)) {
                // the first index is still being built: wait for it a while, and say so if it is not ready (never "no such symbol")
                let timer;
                const built = await Promise.race([Promise.resolve(intel.ready).then(() => true, () => true), new Promise(r => { timer = setTimeout(() => r(false), 25_000); })]);
                clearTimeout(timer);
                if (!built) return { unavailable: true, out: `graph-indexer: the index is still being built${intel.progress ? ` (${intel.progress.done}/${intel.progress.total} files)` : ''}; try again in a moment.` };
                await intel.ensureFresh();
                const { callTool } = await import('../src/mcp/tools.mjs');
                const outs = [];
                for (const [name, args] of req.calls) outs.push(await callTool(intel, name, args ?? {}, { cli: true, readOnly }));
                const { safeText } = await import('../src/util/safe-text.mjs');
                return safeText(outs.join('\n\n'));
            }
            return null;
        },
    });
}

const HELP = `graph-indexer ${pkg.version} — live code graph & search for AI coding agents (MCP)

Usage:
  graph-indexer init [--repo DIR] [--agents claude,cursor,vscode,gemini,codex,opencode,junie,zed,devin] [--all] [--local] [--dry-run] [--no-hooks] [--no-instructions] [--no-helper] [--no-demo] [--hooks]
  graph-indexer serve [--repo DIR] [--read-only] [--workspace]
                                                   start the MCP server on stdio (--read-only: no tool writes;
                                                   --workspace: in a folder of projects, serve its checkouts)
  graph-indexer index [--repo DIR]          build or update the index
  graph-indexer status [--repo DIR]
  graph-indexer explore <task in words> [--or QUERY]… [--symbols a,b] [--path P] [--max-tokens N]
                                                   relevant code, callers, definitions used and tests
  graph-indexer search <query> [--or QUERY]… [--path P] [--kind K] [--limit N]
                                                   --or: other phrasings of the same need, fused
  graph-indexer grep <regex> [--path P] [--literal|-F] [-i] [--limit N]
  graph-indexer files <text|glob> [--path P] [--limit N]    find files by path or name
  graph-indexer demo                               a method that shares its name: grep versus its exact uses
  graph-indexer viz [symbol] [--out file.html] [--no-open] [--depth N]
                                                   the atlas of the repository and, for a symbol, how grep and the index read it
                                                   and what changing it reaches: a local page (127.0.0.1, token in the URL), or a file
  graph-indexer report                             summary to paste into an issue (no paths, names or code)
  graph-indexer routes [path | METHOD /path]       HTTP routes and their handlers
  graph-indexer inject [token | class]             dependency injection: tokens, providers, injection points
  graph-indexer models [name | table]              ORM models: table, migrations, Prisma client calls
  graph-indexer read <target>… [--full] [--max-lines N]   symbols (Class.method), ranges (file:10-80) or files,
                                                   with where each name they use is defined
  graph-indexer symbol <name>… [--no-code]         one or several definitions
  graph-indexer refs <name> [--kind call|type|inherit|new|value|decorator] [--path P] [--no-tests] [--format mermaid|json]
  graph-indexer callgraph <name> [--direction callers|callees|both] [--depth N] [--no-tests] [--format mermaid|json]
  graph-indexer impact [<symbol>…] [--symbols a,b] [--files x,y] [--diff] [--depth N] [--format mermaid|json]
  graph-indexer rename <symbol> <new-name> [--write] [--min-confidence exact|high]
  graph-indexer outline [path] [--focus TEXT] [--max-tokens N]
  graph-indexer check [--files x,y] [--base REV] [--format mermaid|json]   verify uncommitted edits
  graph-indexer hook session-start|stop|post-tool|prompt   agent hook (JSON on stdin)
  graph-indexer semantic install|status        optional static code-embedding model (32 MB, MIT) for
                                                   search in words; used with GRAPH_INDEXER_SEMANTIC=1
  graph-indexer daemon [--idle-minutes N]           keep the index open for hooks and CLI queries
                                                   (the hooks start it; the MCP server does the same)

The index lives in <repo>/.graph-indexer/ and is kept in sync automatically.`;

async function main() {
    if (!cmd || cmd === 'help' || flag('--help') || flag('-h')) { process.stdout.write(HELP + '\n'); return; }
    if (cmd === 'version' || flag('--version')) { process.stdout.write(pkg.version + '\n'); return; }
    switch (cmd) {
        case 'serve': {
            // --read-only: no tool writes (`rename_symbol` lists its edits, as it does without `apply`)
            const readOnly = flag('--read-only') || /^(1|true|yes)$/i.test(process.env.GRAPH_INDEXER_READ_ONLY ?? '');
            const { McpServer, isBusy } = await import('../src/mcp/server.mjs');
            // --git-only: a folder that is in no repository is not indexed (the Claude Code plugin, which runs in every folder)
            const gitOnly = flag('--git-only');
            const { pickRoot, gitRootOf, tooBroad, NO_ROOT_MESSAGE, NO_REPOSITORY_MESSAGE } = await import('../src/mcp/roots.mjs');
            // --workspace: started in a folder of projects that is no checkout (a workspace of links, a task's clones),
            // serve the checkouts in it, each tool taking `repo`
            let repos = null, findRepos = null;
            if (flag('--workspace') && !repoArg && !gitRootOf(process.cwd()) && !tooBroad(process.cwd())) {
                const { findCheckouts } = await import('../src/util/paths.mjs');
                // looked for at the start, and again when a call names none of them (a checkout cloned since)
                findRepos = () => {
                    const found = findCheckouts(process.cwd(), {
                        // a link to the home directory (or above it) is never served, even when it is a git repository
                        keep: (r) => {
                            if (!tooBroad(r.root)) return true;
                            log(`${r.name} is the home directory or above it: not served`);
                            return false;
                        },
                    });
                    if (found.more) log(`more than ${found.checkouts.length} checkouts in this folder: only the first ${found.checkouts.length}, in name order, are served`);
                    return found;
                };
                repos = findRepos();
                if (!repos.checkouts.length) { repos = null; log('no git checkout in this folder, nor within 3 levels of it: served as any other folder'); }
            }
            // one index at a time: the folder named with --repo, else the one the client says is open
            // (MCP roots), else the working directory's repository; never the home directory
            let current = null;     // { root, intel, resident, close }
            const records = new Map(); // root -> record, until closed: a root has one index at a time, even while retired
            // a new index of `root`, kept in `records` until it is closed
            const openIndex = async (root) => {
                // servers started together in one checkout (several sessions) open its index at the same
                // moment, and SQLite refuses some at once instead of waiting: tried again after a moment
                let intel;
                for (let attempt = 1; !intel; attempt++) {
                    try { intel = await openIntel({ watch: true, background: true, quiet: true, at: root }); } catch (e) {
                        if (!isBusy(e) || attempt >= 4) throw e;
                        await new Promise((r) => setTimeout(r, 150 * attempt + Math.random() * 250));
                    }
                }
                intel.ready.then((r) => r && log(`index ready${repos ? ` for ${root}` : ''}: ${r.total} files (${r.added} added, ${r.changed} changed, ${r.removed} removed) in ${r.ms} ms`)).catch((e) => log(`indexing failed: ${e.stack || e.message}`));
                const mine = { root, intel, resident: null, closed: false };
                // the server calls this when it has moved away from this index and its last call has finished
                mine.close = () => { if (mine.closed) return; mine.closed = true; if (records.get(root) === mine) records.delete(root); mine.resident?.close?.(); intel.close(); };
                records.set(root, mine);
                // a read-only server answers CLI queries over its socket read-only too: it never writes for a client that asks it to
                serveResident(intel, { readOnly }).then((r) => { if (mine.closed) r?.close?.(); else mine.resident = r; }).catch((e) => log(`resident: ${e.message}`));
                return { intel, ready: intel.ready, close: mine.close };
            };
            const openAt = async (root) => {
                const known = records.get(root);
                if (known) {   // the current index, or one the client left and has come back to (not closed yet): reuse it
                    const prev = current; current = known;
                    if (prev && prev !== known) log(`the client opened ${root}; indexing it instead of ${prev.root}`);
                    return { intel: known.intel, ready: known.intel.ready, close: known.close };
                }
                const prev = current;
                const opened = await openIndex(root);
                current = records.get(root);
                if (prev) log(`the client opened ${root}; indexing it instead of ${prev.root}`);
                return opened;
            };
            const close = () => { for (const r of [...records.values()]) r.close(); process.exit(0); };
            let server;
            if (repos) {
                // each checkout's own index, the one its own sessions use, opened the first time a tool asks about it
                server = new McpServer({ version: pkg.version, log, readOnly, repos: repos.checkouts, moreRepos: repos.more, findRepos, openRepo: openIndex });
                // answers `ping` for this folder, so a hook can tell that graph-indexer serves it
                const { startResident } = await import('../src/cli/resident.mjs');
                startResident({ root: process.cwd(), version: pkg.version, log, handle: async () => null }).catch((e) => log(`resident: ${e.message}`));
            } else if (repoArg) {
                // the handshake is answered before the index opens (see McpServer): opening it holds the
                // process, and waits on SQLite's lock while another process writes it
                const root = path.resolve(repoArg);
                server = new McpServer({ version: pkg.version, log, readOnly, followRoots: false, openRoot: () => openAt(root) });
            } else {
                server = new McpServer({
                    version: pkg.version, log, readOnly, noRoot: gitOnly ? NO_REPOSITORY_MESSAGE : NO_ROOT_MESSAGE,
                    openRoot: async (roots) => {
                        const root = pickRoot(roots, process.cwd(), { gitOnly });
                        if (!root) { log(gitOnly ? 'no git repository is open: nothing is indexed' : 'no project folder: the client gave no roots and the server started in the home directory'); return null; }
                        return openAt(root);
                    },
                });
            }
            server.onClose = close;
            server.listen();
            for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, close);
            return;
        }
        case 'daemon': {
            // the resident for hooks and CLI queries when no MCP server runs; the hooks start it
            const idle = Math.max(1, Number(opt('--idle-minutes', 30)));
            const { findRepoRoot } = await import('../src/util/paths.mjs');
            const { askResident } = await import('../src/cli/resident.mjs');
            const root = repoArg ? path.resolve(repoArg) : findRepoRoot(process.cwd());
            const { tooBroad } = await import('../src/mcp/roots.mjs');
            if (tooBroad(root)) { log(`${root} is the home directory or above it: never indexed by a daemon`); return; }
            if (await askResident(root, { op: 'ping' }, { version: pkg.version })) return; // already served
            const intel = await openIntel({ watch: true, quiet: true });
            const stop = () => { intel.close(); process.exit(0); };
            const res = await serveResident(intel, { idleMs: idle * 60_000, onIdle: stop });
            if (!res) { intel.close(); return; }
            for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, stop);
            return;
        }
        case 'semantic': {
            const { installModel, modelDir, semanticEnabled, MODEL } = await import('../src/search/semantic.mjs');
            const sub = argv.shift() ?? 'status';
            if (sub === 'install') {
                const dir = await installModel({ log });
                process.stdout.write(`${MODEL.repo}@${MODEL.revision.slice(0, 12)} (${MODEL.license}) installed in ${dir}\nTurn the semantic channel on with GRAPH_INDEXER_SEMANTIC=1.\n`);
            } else {
                process.stdout.write(JSON.stringify({ model: MODEL.repo, revision: MODEL.revision, dir: modelDir(), installed: fs.existsSync(path.join(modelDir(), 'model.safetensors')), enabled: semanticEnabled() }, null, 2) + '\n');
            }
            return;
        }
        case 'index': {
            const t0 = Date.now();
            const intel = await openIntel();
            const st = intel.stats();
            const r = intel.lastSyncStats;
            process.stdout.write(`indexed ${st.root}\n  ${st.files} files · ${st.symbols} symbols · ${st.refs} references (${st.resolved} resolved, ${st.exact} exact)\n  this run: ${r.added} added, ${r.changed} changed, ${r.removed} removed in ${Date.now() - t0} ms\n  languages: ${st.langs.map(l => `${l.lang} ${l.n}`).join(', ')}\n`);
            intel.close();
            return;
        }
        case 'status': {
            const intel = await openIntel({ quiet: true });
            const st = intel.stats();
            process.stdout.write(JSON.stringify({ version: pkg.version, ...st, db: intel.dbPath }, null, 2) + '\n');
            intel.close();
            return;
        }
        case 'init': {
            const { runInit } = await import('../src/cli/init.mjs');
            await runInit({ argv, opt, flag, log, version: pkg.version, repo: repoArg });
            return;
        }
        case 'explore': {
            const symbols = (opt('--symbols') ?? '').split(',').filter(Boolean); const pathF = opt('--path'); const maxTokens = Number(opt('--max-tokens', 2000)); const queries = opts('--or');
            return runTool('explore', { query: argv.join(' '), queries, symbols, path: pathF, max_tokens: maxTokens });
        }
        case 'search': {
            const pathF = opt('--path'); const kind = opt('--kind'); const limit = Number(opt('--limit', 8)); const queries = opts('--or');
            return runTool('search_code', { query: argv.join(' '), queries, path: pathF, kind, limit });
        }
        case 'grep': {
            const pathF = opt('--path'); const literal = flag('--literal') || flag('-F'); const ic = flag('-i') || flag('--ignore-case'); const limit = Number(opt('--limit', 60));
            const pattern = argv.shift();
            return runTool('search_text', { pattern, path: pathF, literal, ignore_case: ic, limit });
        }
        case 'read': {
            const full = flag('--full'); const maxLines = Number(opt('--max-lines', 200));
            const targets = argv.filter(a => !a.startsWith('--'));
            argv.length = 0;
            return runTool('read_code', { targets, full, max_lines: maxLines });
        }
        case 'symbol': {
            const noCode = flag('--no-code'); const maxLines = Number(opt('--max-lines', 200));
            // `symbol A B C` reads several definitions in one call
            const targets = argv.filter(a => !a.startsWith('--'));
            return runTools((targets.length ? targets : ['']).map(t => ['get_symbol', { symbol: t, include_code: !noCode, max_lines: maxLines }]));
        }
        case 'refs': {
            const format = takeFormat(); if (format === false) return;
            if (format) {
                const { revealModel } = await import('../src/viz/model.mjs');
                const kind = opt('--kind', 'all'), pathF = opt('--path'), limitS = opt('--limit'), noTests = flag('--no-tests');
                if (!['all', 'call', 'type', 'inherit', 'new', 'value', 'decorator'].includes(kind)) { process.stderr.write(`--kind takes all, call, type, inherit, new, value or decorator, not "${kind}"\n`); process.exitCode = 2; return; }
                const limit = limitS == null ? undefined : Number(limitS);
                if (limit !== undefined && !(limit >= 1)) { process.stderr.write('--limit takes a number of at least 1\n'); process.exitCode = 2; return; }
                if (rejectUnknownOptions()) return;
                const name = argv.join(' '); argv.length = 0;
                return printModels(format, async (intel) => [await revealModel(intel, name, { kinds: kind === 'all' ? null : [kind], path: pathF || null, includeTests: !noTests, limit })]);
            }
            const kind = opt('--kind', 'all'); const noTests = flag('--no-tests'); const limit = Number(opt('--limit', 80)); const pathF = opt('--path');
            return runTool('find_references', { symbol: argv.join(' '), kind, include_tests: !noTests, limit, ...(pathF ? { path: pathF } : {}) });
        }
        case 'callgraph': {
            const format = takeFormat(); if (format === false) return;
            if (format) {
                const { rippleModel } = await import('../src/viz/model.mjs');
                const depth = Number(opt('--depth', 2)), direction = opt('--direction'), limitS = opt('--limit'), noTests = flag('--no-tests');
                // the picture is what a change reaches: callers. Callees are not drawn, so asking for them is refused, not ignored
                if (direction != null && direction !== 'callers') { process.stderr.write(direction === 'callees' || direction === 'both' ? `--direction ${direction} is not drawn: --format shows the callers (use --direction callers, or leave it out)\n` : `--direction takes callers, callees or both, not "${direction}"\n`); process.exitCode = 2; return; }
                const limit = limitS == null ? undefined : Number(limitS);
                if (limit !== undefined && !(limit >= 1)) { process.stderr.write('--limit takes a number of at least 1\n'); process.exitCode = 2; return; }
                if (rejectUnknownOptions()) return;
                const name = argv.join(' '); argv.length = 0;
                return printModels(format, async (intel) => [rippleModel(intel, name, depth, { includeTests: !noTests, ...(limit ? { maxNodes: limit } : {}) })]);
            }
            const direction = opt('--direction', 'both'); const depth = Number(opt('--depth', 2)); const limit = Number(opt('--limit', 40)); const noTests = flag('--no-tests');
            return runTool('call_graph', { symbol: argv.join(' '), direction, depth, limit, include_tests: !noTests });
        }
        case 'impact': {
            const format = takeFormat(); if (format === false) return;
            const symbols = (opt('--symbols') ?? '').split(',').filter(Boolean);
            const files = (opt('--files') ?? '').split(',').filter(Boolean);
            const diff = flag('--diff'); const depth = Number(opt('--depth', 3));
            if (format) {
                // `impact <symbol…> --format …`: one chart per symbol; --files / --diff: one chart for the change set
                if (rejectUnknownOptions()) return;
                const named = argv.filter(a => !a.startsWith('--')); argv.length = 0;
                const { rippleModel } = await import('../src/viz/model.mjs');
                // a name nothing matches is said, not dropped: its own model carries the error (and the exit code says it)
                return printModels(format, async (intel) => [...[...symbols, ...named].map(n => rippleModel(intel, n, depth) ?? { type: 'ripple', v: 1, error: `No symbol named "${n}".`, notFound: [n] }),
                    ...(files.length || diff ? [rippleModel(intel, null, depth, { files, diff })] : [])]);
            }
            if (rejectUnknownOptions()) return;
            symbols.push(...argv.filter(a => !a.startsWith('--'))); argv.length = 0;
            return runTool('change_impact', { symbols, files, diff, depth });
        }
        case 'hook': {
            const { runHook } = await import('../src/cli/hook.mjs');
            return runHook(argv.shift() ?? '', { repo: repoArg, version: pkg.version, acted: flag('--acted'), gitOnly: flag('--git-only') });
        }
        case 'check': {
            const format = takeFormat(); if (format === false) return;
            const files = (opt('--files') ?? '').split(',').filter(Boolean); const base = opt('--base', 'HEAD');
            if (format) { const { checkModel } = await import('../src/viz/model.mjs'); return printModels(format, async (intel) => [await checkModel(intel, { base, files, complete: true })]); }
            return runTool('check_changes', { files, base });
        }
        case 'rename': {
            const write = flag('--write'); const min = opt('--min-confidence', 'exact');
            return runTool('rename_symbol', { symbol: argv[0], new_name: argv[1], apply: write, min_confidence: min });
        }
        case 'viz': {
            // the picture of what the index knows: the atlas of the repository and, for a symbol, how grep and the index
            // read it (reveal) and what changing it reaches (ripple). A local page, or a file with --out
            const out = opt('--out'); const noOpen = flag('--no-open'); const depth = Number(opt('--depth', 3));
            if (rejectUnknownOptions()) return;
            const name = argv.join(' ').trim(); argv.length = 0;
            const intel = await openIntel({ quiet: true });
            let html;
            try {
                const { atlasModel, revealModel, rippleModel, checkModel } = await import('../src/viz/model.mjs');
                const { renderPage } = await import('../src/viz/page.mjs');
                let target = name;
                if (!target) {
                    const { pickShowcase } = await import('../src/query/showcase.mjs');
                    log('looking for a method whose name other code shares…');
                    target = (await pickShowcase(intel, { candidates: 4 }))?.sym.qname ?? '';
                }
                const models = [atlasModel(intel)];
                if (target) {
                    const reveal = await revealModel(intel, target);
                    if (!reveal) { process.stderr.write(`No symbol named "${target}".\n`); process.exitCode = 1; return; }
                    models.push(reveal, rippleModel(intel, target, depth));
                }
                try { const c = await checkModel(intel, { complete: true }); if (c.files) models.push(c); } catch { /* not a git repository, or nothing to compare */ }
                html = renderPage(models, { version: pkg.version, title: `graph-indexer: ${path.basename(intel.root)}` });
            } finally { intel.close(); }
            if (out) {
                fs.writeFileSync(path.resolve(out), html);
                process.stdout.write(`${path.resolve(out)} (${(html.length / 1048576).toFixed(1)} MB, open it in a browser)\n`);
                return;
            }
            const { serveViz } = await import('../src/viz/server.mjs');
            const srv = await serveViz(html);
            process.stdout.write(`${srv.url}\nServing on 127.0.0.1 only; closes after 30 idle minutes or Ctrl+C.\n`);
            const stop = () => { srv.close().then(() => process.exit(0)); };
            for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, stop);
            if (!noOpen) {
                const { spawn } = await import('node:child_process');
                const [bin, args] = process.platform === 'darwin' ? ['open', [srv.url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', srv.url]] : ['xdg-open', [srv.url]];
                try { const c = spawn(bin, args, { stdio: 'ignore', detached: true }); c.on('error', () => log('could not open a browser: open the URL above')); c.unref(); } catch { /* the URL is printed */ }
            }
            await srv.closed;
            return;
        }
        case 'demo': return runTool('demo', {});
        case 'routes': return runTool('routes', { filter: argv.join(' ') });
        case 'inject': return runTool('inject', { filter: argv.join(' ') });
        case 'models': return runTool('models', { filter: argv.join(' ') });
        case 'report': {
            // for bug reports: sizes, languages, binding rates and latencies — no paths, names or code
            const intel = await openIntel({ quiet: true });
            const { reportText } = await import('../src/query/report.mjs');
            process.stdout.write(await reportText(intel, { version: pkg.version }) + '\n');
            intel.close();
            return;
        }
        case 'files': {
            const pathF = opt('--path'); const limit = Number(opt('--limit', 100));
            return runTool('find_files', { pattern: argv.join(' '), path: pathF, limit });
        }
        case 'outline': {
            const focus = opt('--focus'); const maxTokens = Number(opt('--max-tokens', 1500));
            return runTool('outline', { path: argv[0] ?? '', focus, max_tokens: maxTokens });
        }
        default:
            process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}\n`);
            process.exitCode = 2;
    }
}

main().catch((e) => { process.stderr.write(`graph-indexer: ${e.stack || e.message}\n`); process.exit(1); });

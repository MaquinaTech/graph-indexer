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

async function openIntel({ watch = false, background = false, quiet = false, at = null } = {}) {
    const { CodeIntel } = await import('../src/query/intel.mjs');
    const { findRepoRoot } = await import('../src/util/paths.mjs');
    const root = at ?? (repoArg ? path.resolve(repoArg) : findRepoRoot(process.cwd()));
    const intel = new CodeIntel({ root, log, watch });
    let last = 0;
    const onProgress = quiet ? null : (d, n) => {
        const now = Date.now();
        if (now - last > 1000 || d === n) { last = now; process.stderr.write(`\r[graph-indexer] indexing ${d}/${n} files`); if (d === n) process.stderr.write('\n'); }
    };
    await intel.open({ onProgress, background });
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
    if (reply && typeof reply.out === 'string') { process.stdout.write(safeText(reply.out) + '\n'); return; }
    if (residentRequired()) { process.stderr.write('graph-indexer: no resident process answers for this repository\n'); process.exitCode = 3; return; }
    const intel = await openIntel({ quiet: true });
    const { callTool } = await import('../src/mcp/tools.mjs');
    try {
        const outs = [];
        for (const [name, args] of calls) outs.push(await callTool(intel, name, args, { cli: true }));
        process.stdout.write(safeText(outs.join('\n\n')) + '\n');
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
                const { handleHook } = await import('../src/cli/hook.mjs');
                return handleHook(String(req.event ?? ''), req.input ?? {}, { root: intel.root, acquire: hold });
            }
            if (req.op === 'tool' && Array.isArray(req.calls)) {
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
  graph-indexer init [--repo DIR] [--agents claude,cursor,vscode,gemini,codex,opencode,junie,zed,devin] [--all] [--hooks] [--local] [--dry-run] [--no-instructions] [--no-helper] [--no-demo]
  graph-indexer serve [--repo DIR] [--read-only]
                                                   start the MCP server on stdio (--read-only: no tool writes)
  graph-indexer index [--repo DIR]          build or update the index
  graph-indexer status [--repo DIR]
  graph-indexer explore <task in words> [--or QUERY]… [--symbols a,b] [--path P] [--max-tokens N]
                                                   relevant code, callers, definitions used and tests
  graph-indexer search <query> [--or QUERY]… [--path P] [--kind K] [--limit N]
                                                   --or: other phrasings of the same need, fused
  graph-indexer grep <regex> [--path P] [--literal|-F] [-i] [--limit N]
  graph-indexer files <text|glob> [--path P] [--limit N]    find files by path or name
  graph-indexer demo                               a method that shares its name: grep versus its exact uses
  graph-indexer report                             summary to paste into an issue (no paths, names or code)
  graph-indexer routes [path | METHOD /path]       HTTP routes and their handlers
  graph-indexer inject [token | class]             dependency injection: tokens, providers, injection points
  graph-indexer models [name | table]              ORM models: table, migrations, Prisma client calls
  graph-indexer read <target>… [--full] [--max-lines N]   symbols (Class.method), ranges (file:10-80) or files,
                                                   with where each name they use is defined
  graph-indexer symbol <name>… [--no-code]         one or several definitions
  graph-indexer refs <name> [--kind call|type|inherit|new|value|decorator] [--path P] [--no-tests]
  graph-indexer callgraph <name> [--direction callers|callees|both] [--depth N] [--no-tests]
  graph-indexer impact [--symbols a,b] [--files x,y] [--diff] [--depth N]
  graph-indexer rename <symbol> <new-name> [--write] [--min-confidence exact|high]
  graph-indexer outline [path] [--focus TEXT] [--max-tokens N]
  graph-indexer check [--files x,y] [--base REV]     verify uncommitted edits
  graph-indexer hook post-tool|session-start|subagent-start   agent hook (JSON on stdin)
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
            const { McpServer } = await import('../src/mcp/server.mjs');
            const { pickRoot } = await import('../src/mcp/roots.mjs');
            // one index at a time: the folder named with --repo, else the one the client says is open
            // (MCP roots), else the working directory's repository; never the home directory
            let current = null;     // { root, intel, resident }
            const openAt = async (root) => {
                if (current?.root === root) return { intel: current.intel, ready: current.intel.ready };
                const intel = await openIntel({ watch: true, background: true, quiet: true, at: root });
                intel.ready.then((r) => r && log(`index ready: ${r.total} files (${r.added} added, ${r.changed} changed, ${r.removed} removed) in ${r.ms} ms`)).catch((e) => log(`indexing failed: ${e.stack || e.message}`));
                const prev = current;
                current = { root, intel, resident: null };
                const mine = current;
                // a read-only server answers CLI queries over its socket read-only too: it never writes for a client that asks it to
                serveResident(intel, { readOnly }).then((r) => { if (current === mine) mine.resident = r; else r?.close?.(); }).catch((e) => log(`resident: ${e.message}`));
                if (prev) { log(`the client opened ${root}; indexing it instead of ${prev.root}`); prev.resident?.close?.(); prev.intel.close(); }
                return { intel, ready: intel.ready };
            };
            const close = () => { current?.intel.close(); process.exit(0); };
            let server;
            if (repoArg) {
                const opened = await openAt(path.resolve(repoArg));
                server = new McpServer({ intel: opened.intel, version: pkg.version, log, ready: opened.ready, readOnly });
            } else {
                server = new McpServer({
                    version: pkg.version, log, readOnly,
                    openRoot: async (roots) => {
                        const root = pickRoot(roots, process.cwd());
                        if (!root) { log('no project folder: the client gave no roots and the server started in the home directory'); return null; }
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
            const kind = opt('--kind', 'all'); const noTests = flag('--no-tests'); const limit = Number(opt('--limit', 80)); const pathF = opt('--path');
            return runTool('find_references', { symbol: argv.join(' '), kind, include_tests: !noTests, limit, ...(pathF ? { path: pathF } : {}) });
        }
        case 'callgraph': {
            const direction = opt('--direction', 'both'); const depth = Number(opt('--depth', 2)); const limit = Number(opt('--limit', 40)); const noTests = flag('--no-tests');
            return runTool('call_graph', { symbol: argv.join(' '), direction, depth, limit, include_tests: !noTests });
        }
        case 'impact': {
            const symbols = (opt('--symbols') ?? '').split(',').filter(Boolean);
            const files = (opt('--files') ?? '').split(',').filter(Boolean);
            const diff = flag('--diff'); const depth = Number(opt('--depth', 3));
            return runTool('change_impact', { symbols, files, diff, depth });
        }
        case 'hook': {
            const { runHook } = await import('../src/cli/hook.mjs');
            return runHook(argv.shift() ?? '', { repo: repoArg, version: pkg.version });
        }
        case 'check': {
            const files = (opt('--files') ?? '').split(',').filter(Boolean); const base = opt('--base', 'HEAD');
            return runTool('check_changes', { files, base });
        }
        case 'rename': {
            const write = flag('--write'); const min = opt('--min-confidence', 'exact');
            return runTool('rename_symbol', { symbol: argv[0], new_name: argv[1], apply: write, min_confidence: min });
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

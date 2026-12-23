/**
 * `graph-indexer init`: wire the MCP server into the coding agents used in this repository.
 *
 * Writes project-level MCP configuration (merged, never clobbering other servers) and, unless
 * --no-instructions, a short managed block in AGENTS.md / CLAUDE.md naming the tools and when to
 * use them (a few lines — long generated context files measurably hurt agents). For Claude Code it
 * also writes, unless --no-helper, the structural helper sub-agent (.claude/agents/code-structure.md,
 * src/cli/helper.mjs). Idempotent.
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRepoRoot } from '../util/paths.mjs';
import { tooBroad } from '../mcp/roots.mjs';
import { HELPER_NAME, claudeAgentFile } from './helper.mjs';

const BLOCK_START = '<!-- graph-indexer:start -->';
const BLOCK_END = '<!-- graph-indexer:end -->';
// What only the index answers exactly, and nothing on how to make a change. Agents find the code of a change well on their own;
// told to start from the index, they read less around it and what they wrote was less right (docs/AGENTIC-BENCHMARK.md).
// What a finished change left out is told at its end, by the hook. Short on purpose: long context files hurt agents.
const snippet = (cli) => `${BLOCK_START}
## graph-indexer
[\`graph-indexer\`](https://github.com/MaquinaTech/graph-indexer) keeps an index of this repository that is exact where a text search is not. For questions about its structure, ask it (MCP tools, or \`${cli}\` in a shell):
- every use of a symbol, also when other code shares its name: \`find_references\` (kind \`inherit\` for subclasses and implementations); callers of callers: \`call_graph\` with direction \`callers\` and a depth; what a changed signature reaches: \`change_impact\`; renaming everywhere: \`rename_symbol\`.

To write a change, read the code itself: the index says where things are, not how they work.
${BLOCK_END}`;

/**
 * The managed instructions block `init` writes to CLAUDE.md / AGENTS.md (markers included). The file is shared by
 * everyone who works on the repository, so its command is the one that runs anywhere, except with --local.
 */
export function managedBlock({ local = false } = {}) { return snippet(local ? cliCommand(true) : 'npx -y --prefix / graph-indexer@3'); }

const AGENTS = {
    claude: { label: 'Claude Code', file: '.mcp.json', key: 'mcpServers', detect: ['.claude', 'CLAUDE.md', '.mcp.json'], instructions: 'CLAUDE.md' },
    cursor: { label: 'Cursor', file: '.cursor/mcp.json', key: 'mcpServers', detect: ['.cursor', '.cursorrules'], instructions: 'AGENTS.md', workspaceVar: '${workspaceFolder}' },
    vscode: { label: 'VS Code (Copilot)', file: '.vscode/mcp.json', key: 'servers', detect: ['.vscode'], instructions: 'AGENTS.md', workspaceVar: '${workspaceFolder}', vscode: true },
    gemini: { label: 'Gemini CLI', file: '.gemini/settings.json', key: 'mcpServers', detect: ['.gemini', 'GEMINI.md'], instructions: 'AGENTS.md' },
    codex: { label: 'Codex CLI', file: null, detect: ['AGENTS.md', '.codex'], instructions: 'AGENTS.md' },
    // Kilo Code (CLI and VS Code, rebuilt on OpenCode) also reads opencode.json; an existing kilo.json is used instead
    opencode: { label: 'OpenCode / Kilo Code', file: 'opencode.json', alt: ['kilo.json', '.kilo/kilo.json'], key: 'mcp', detect: ['opencode.json', 'opencode.jsonc', '.opencode', 'kilo.json', 'kilo.jsonc', '.kilo', '.kilocode'], instructions: 'AGENTS.md', opencode: true },
    junie: { label: 'Junie', file: '.junie/mcp/mcp.json', key: 'mcpServers', detect: ['.junie'], instructions: 'AGENTS.md' },
    // Zed runs project context servers in the project root; it reads the first of .rules, …, AGENTS.md, CLAUDE.md
    zed: { label: 'Zed', file: '.zed/settings.json', key: 'context_servers', detect: ['.zed'], instructions: 'AGENTS.md', zed: true },
    // Devin Desktop (formerly Windsurf) and Devin CLI load the Claude Code hooks in .claude/ by default
    devin: { label: 'Devin Desktop / Devin CLI', file: null, detect: ['.devin', '.windsurf', '.windsurfrules'], instructions: 'AGENTS.md' },
};

/**
 * A text file of the repository init reads before it edits it. Only a regular file up to 4 MB: a
 * committed `CLAUDE.md` linked to /dev/zero or a FIFO would otherwise hang init or fill memory.
 */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function readRegular(file) {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4_000_000) throw new Error(`${file} is not a regular file of at most 4 MB; not read`);
    // a file in another encoding would be written back with its text changed: it is left alone
    try { return UTF8.decode(fs.readFileSync(file)); } catch { throw new Error(`${path.basename(file)} is not UTF-8 text; left as it is`); }
}

function readJson(p) {
    try { return JSON.parse(readRegular(p).replace(/^\s*\/\/.*$/gm, '')); } catch { return null; }
}

// --prefix: npx would otherwise run a graph-indexer 3.x found in the repository's own node_modules
// (code the repository ships) instead of the published package. `/` on Unix (only root writes there);
// on Windows `/` is C:\, where any user may create node_modules, so the user's own profile instead
const NPX_ARGS = ['-y', '--prefix', process.platform === 'win32' ? os.homedir() : '/', 'graph-indexer@3'];

/**
 * npx, by absolute path on Windows: there a bare `npx` is looked up in the working directory (the
 * repository) before PATH, so an `npx.cmd`/`npx.exe` the repository ships would run instead.
 */
function npxCommand() {
    if (process.platform !== 'win32') return 'npx';
    const f = path.join(path.dirname(process.execPath), 'npx.cmd');
    return fs.existsSync(f) ? f : 'npx';
}

function serverEntry(agent, { local }) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const bin = path.resolve(here, '../../bin/graph-indexer.mjs');
    const repoArgs = agent.workspaceVar ? ['--repo', agent.workspaceVar] : [];
    const base = local
        ? { command: process.execPath, args: [bin, 'serve', ...repoArgs] }
        : { command: npxCommand(), args: [...NPX_ARGS, 'serve', ...repoArgs] };
    if (agent.opencode) return { type: 'local', command: [base.command, ...base.args], enabled: true };
    if (agent.zed) return { ...base, env: {} };
    return agent.vscode ? { type: 'stdio', ...base } : base;
}

/** The config file to edit: the agent's default, or an existing alternative it also reads. */
function configFile(agent, repo) {
    for (const f of agent.alt ?? []) if (fs.existsSync(path.join(repo, f))) return f;
    return agent.file;
}

const isJson = (raw) => { try { JSON.parse(raw); return true; } catch { return false; } };

/**
 * Write `file` under `repo` without following a link the repository committed (`CLAUDE.md` →
 * ~/.zshrc, `.claude` → ~/.claude): such a target is refused instead of written through.
 */
function writeInRepo(repo, file, content) {
    const rootReal = fs.realpathSync(repo);
    const inside = (p) => { const r = fs.realpathSync(p); return r === rootReal || r.startsWith(rootReal + path.sep); };
    let dir = path.dirname(file);
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    let link = false;
    let other = false;
    try { const st = fs.lstatSync(file); link = st.isSymbolicLink(); other = !link && !st.isFile(); } catch { /* a new file */ }
    if (other) throw new Error(`${path.relative(repo, file)} is not a regular file (a FIFO, a device, a directory); not written`);
    if (link && fs.existsSync(file) && inside(file)) throw new Error(`${path.relative(repo, file)} is a symbolic link, and links are not written through; edit ${path.relative(rootReal, fs.realpathSync(file))}`);
    if (link || !inside(dir)) throw new Error(`${path.relative(repo, file)} leads outside the repository (a symbolic link); not written`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!inside(path.dirname(file))) throw new Error(`${path.relative(repo, file)} leads outside the repository (a symbolic link); not written`);
    fs.writeFileSync(file, content);
}

/**
 * The file to edit for an instructions file: itself or, where the repository links one name to the other
 * (`CLAUDE.md` → `AGENTS.md`), the Markdown file of the repository behind the link.
 */
function behindLink(repo, file) {
    try {
        if (!fs.lstatSync(file).isSymbolicLink()) return file;
        const rel = path.relative(fs.realpathSync(repo), fs.realpathSync(file));
        const own = !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('.git');
        return own && /\.md$/i.test(rel) ? path.join(repo, rel) : file; // elsewhere: writeInRepo refuses the link
    } catch { return file; }
}

// (a start without an end is somebody's text, not a block that reaches down to the next one's end)
const BLOCK = new RegExp(`${BLOCK_START}(?:(?!${BLOCK_START})[\\s\\S])*?${BLOCK_END}`);
const IMPORT = '@AGENTS.md';

function upsertBlock(repo, name, local, dryRun) {
    const file = behindLink(repo, path.join(repo, name));
    const block = managedBlock({ local });
    const has = (f) => fs.existsSync(path.join(repo, f));
    const exists = fs.existsSync(file);
    const text = exists ? readRegular(file) : '';
    const others = text.replace(BLOCK, '').trim();
    let next;
    const agents = path.join(repo, 'AGENTS.md');
    const oneFile = exists && has('AGENTS.md') && fs.realpathSync(file) === fs.realpathSync(agents);
    if (name === 'CLAUDE.md' && (!others || others === IMPORT) && has('AGENTS.md') && !oneFile && !has('.claude/CLAUDE.md')) {
        // Claude Code reads AGENTS.md only where there is no CLAUDE.md: one made for this block alone would hide the
        // project's own instructions from it, so it imports them
        next = `${IMPORT}\n${BLOCK.test(readRegular(agents)) ? '' : `\n${block}\n`}`;
    } else if (BLOCK.test(text)) {
        next = text.replace(BLOCK, () => block);
    } else {
        next = (text.trimEnd() ? text.trimEnd() + '\n\n' : '') + block + '\n';
    }
    if (next === text) return 'unchanged';
    if (!dryRun) writeInRepo(repo, file, next);
    return exists ? 'updated' : 'created';
}

/** An installed `graph-indexer` executable on PATH, if any (hooks start in ~0.1 s instead of npx's ~1 s). */
function installedBin() {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
        // only absolute entries, never a project's own bin directory: a PATH with `.` or
        // `node_modules/.bin` would otherwise find a graph-indexer the repository ships
        if (!dir || !path.isAbsolute(dir) || /(^|[\\/])node_modules[\\/]\.bin[\\/]?$/.test(dir)) continue;
        const f = path.join(dir, process.platform === 'win32' ? 'graph-indexer.cmd' : 'graph-indexer');
        try { if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
    }
    return null;
}

/** The command agents run for graph-indexer: this installation with --local, an installed binary, or npx. */
function cliCommand(local) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const bin = path.resolve(here, '../../bin/graph-indexer.mjs');
    if (local) return `${JSON.stringify(process.execPath)} ${JSON.stringify(bin)}`;
    const installed = installedBin();
    // a shell command line: a profile path with a space (C:\Users\Ana María) is quoted
    return installed ? JSON.stringify(installed) : [npxCommand() === 'npx' ? 'npx' : JSON.stringify(npxCommand()), ...NPX_ARGS.map(a => (/\s/.test(a) ? JSON.stringify(a) : a))].join(' ');
}

/** The command that starts graph-indexer, as an argv array (for the OpenCode/Kilo Code plugin). */
function cliArgv(local) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    if (local) return [process.execPath, path.resolve(here, '../../bin/graph-indexer.mjs')];
    const installed = installedBin();
    return installed ? [installed] : [npxCommand(), ...NPX_ARGS];
}

/**
 * The OpenCode / Kilo Code plugin (integrations/opencode/graph-indexer.js): after reads, searches
 * and edits it appends what the Claude Code hooks add as context. Kilo Code loads project plugins
 * from .kilo/plugin/, OpenCode from .opencode/plugins/.
 */
function writeOpenCodePlugin(repo, local, dryRun) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(path.resolve(here, '../../integrations/opencode/graph-indexer.js'), 'utf8')
        .replace(/^const DAEMON = .*$/m, `const DAEMON = ${JSON.stringify([...cliArgv(local), 'daemon'])};`);
    const kilo = ['kilo.json', 'kilo.jsonc', '.kilo', '.kilocode'].some(f => fs.existsSync(path.join(repo, f)));
    const open = ['opencode.json', 'opencode.jsonc', '.opencode'].some(f => fs.existsSync(path.join(repo, f)));
    const targets = [...(kilo ? ['.kilo/plugin/graph-indexer.js'] : []), ...(open || !kilo ? ['.opencode/plugins/graph-indexer.js'] : [])];
    const out = [];
    for (const rel of targets) {
        const file = path.join(repo, rel);
        const same = fs.existsSync(file) && readRegular(file) === src;
        if (!same && !dryRun) {
            writeInRepo(repo, file, src);
        }
        out.push(`${same ? 'already in' : 'written to'} ${rel}`);
    }
    return `OpenCode / Kilo Code plugin (definitions after reads, missed definitions, edit check): ${out.join(', ')}`;
}

/**
 * Claude Code hooks (project .claude/settings.json), merged with existing ones: where a session starts from is noted, and
 * an agent about to finish one that changed code is asked, once, to go over the change. Nothing is said in between.
 */
function upsertClaudeHooks(repo, local, dryRun) {
    const rel = '.claude/settings.json', file = path.join(repo, rel);
    const cmd = cliCommand(local);
    // (the whole command: one the user chained with others is theirs, and stands where it already runs ours)
    const ours = (h) => { const c = h?.command ?? ''; return /graph-indexer(\.mjs|\.cmd)?"?(@[\w.^~-]+)? hook [\w-]+\s*$/.test(c) && !/[;&|<>\n]/.test(c.trim().replace(/"[^"]*"|'[^']*'/g, '')); };
    const runs = (e, hook) => Array.isArray(e?.hooks) && e.hooks.some(h => !ours(h) && new RegExp(`graph-indexer(\\.mjs|\\.cmd)?"?(@[\\w.^~-]+)? hook ${hook}\\b`).test(h?.command ?? ''));
    const want = {
        SessionStart: { hooks: [{ type: 'command', command: `${cmd} hook session-start`, timeout: 10 }] },
        Stop: { hooks: [{ type: 'command', command: `${cmd} hook stop`, timeout: 10 }] },
    };
    // a file that is not what this expects is the user's to edit: never written over
    const byHand = (why) => `Claude Code hooks: ${rel} ${why}, so it was left as is; add under "hooks": ${JSON.stringify(Object.fromEntries(Object.entries(want).map(([k, v]) => [k, [v]])))}`;
    let cfg = {};
    if (fs.existsSync(file)) {
        const raw = readRegular(file);
        try { if (raw.trim()) cfg = JSON.parse(raw); } catch { return byHand('has comments or is not plain JSON'); }
        if (!plain(cfg) || (cfg.hooks !== undefined && !plain(cfg.hooks))) return byHand('is not as Claude Code writes it');
    }
    cfg.hooks ??= {};
    if (Object.keys(want).some(event => cfg.hooks[event] !== undefined && !Array.isArray(cfg.hooks[event]))) return byHand('has hooks that are not a list');
    const before = JSON.stringify(cfg.hooks);
    // (earlier versions also spoke after each tool: those entries go, and nobody else's is touched)
    for (const event of new Set([...Object.keys(cfg.hooks), ...Object.keys(want)])) {
        const had = cfg.hooks[event] ?? [];
        if (!Array.isArray(had)) continue;
        const list = had.map(e => (Array.isArray(e?.hooks) && e.hooks.some(ours) ? { ...e, hooks: e.hooks.filter(h => !ours(h)) } : e)).filter((e, i) => e === had[i] || e.hooks.length);
        if (want[event] && !list.some(e => runs(e, event === 'Stop' ? 'stop' : 'session-start'))) list.push(want[event]);
        if (list.length || !had.length) cfg.hooks[event] = list; else delete cfg.hooks[event];
    }
    const changed = before !== JSON.stringify(cfg.hooks);
    if (changed && !dryRun) writeInRepo(repo, file, JSON.stringify(cfg, null, 2) + '\n');
    return `Claude Code hooks: ${changed ? 'written to' : 'already in'} ${rel} (a reminder to go over the change before finishing)`;
}

/**
 * The structural helper for Claude Code (.claude/agents/code-structure.md). A file of that name the
 * user wrote is left alone; an earlier version of ours is updated.
 */
function upsertClaudeHelper(repo, dryRun) {
    const rel = `.claude/agents/${HELPER_NAME}.md`;
    const file = path.join(repo, rel);
    const want = claudeAgentFile();
    const have = fs.existsSync(file) ? readRegular(file) : null;
    if (have === want) return `Claude Code: structural helper already in ${rel}`;
    if (have != null && !have.includes("graph-indexer's index")) return `Claude Code: ${rel} exists and is not graph-indexer's, so it was left as is`;
    if (!dryRun) {
        writeInRepo(repo, file, want);
    }
    return `Claude Code: structural helper ${have == null ? 'written to' : 'updated in'} ${rel} (a sub-agent on a small model that answers call-site, caller, subclass and impact questions from the index)`;
}

const plain = (x) => x != null && typeof x === 'object' && !Array.isArray(x);

/**
 * The server entry to write where `have` is already there: our command and version, and whatever the user added to it
 * (arguments after `serve`, `env`, a disabled state, other keys) as it was.
 */
function mergeEntry(have, want, agent) {
    if (!plain(have)) return want;
    const argvKey = agent.opencode ? 'command' : 'args';
    const argv = (e) => (agent.opencode ? e.command : e.args);
    const mine = argv(want), theirs = Array.isArray(argv(have)) ? argv(have) : null;
    const merged = { ...have };
    const at = mine.indexOf('serve'), had = theirs ? theirs.indexOf('serve') : -1;
    if (had < 0) merged[argvKey] = mine;
    else {
        const extras = theirs.slice(had + 1), ours = mine.slice(at + 1), i = ours.indexOf('--repo');
        // (the folder of the workspace stays, unless the user named another)
        merged[argvKey] = [...mine.slice(0, at + 1), ...extras, ...(i >= 0 && !extras.includes('--repo') ? ours.slice(i, i + 2) : [])];
    }
    if (!agent.opencode) merged.command = want.command;
    for (const k of Object.keys(want)) if (!(k in merged)) merged[k] = want[k];
    return merged;
}

export async function runInit({ opt, flag, repo: repoArg = null }) {
    const named = repoArg ?? opt('--repo');
    let repo = path.resolve(named ?? findRepoRoot(process.cwd()));
    if (!named && tooBroad(repo)) {
        // never the home directory by itself (a dotfiles repository there makes it the repository around a project's folder)
        const here = path.resolve(process.cwd());
        if (tooBroad(here)) {
            process.stderr.write(`graph-indexer init: ${here} is the home directory or above it, which is never a project. Run it inside a project folder, or name this one on purpose with --repo.\n`);
            process.exitCode = 1;
            return;
        }
        repo = here;
    }
    const dryRun = flag('--dry-run');
    const local = flag('--local');
    const hooks = !flag('--no-hooks');
    const asked = flag('--hooks'); // the Claude Code hooks are always written; OpenCode's plugin only when asked for
    const noInstructions = flag('--no-instructions');
    const noHelper = flag('--no-helper');
    const noDemo = flag('--no-demo');
    const all = flag('--all');
    const agentList = opt('--agents');
    let chosen;
    if (agentList) {
        chosen = agentList.split(',').map(s => s.trim()).filter(Boolean);
        const unknown = chosen.filter(k => !Object.hasOwn(AGENTS, k));
        if (unknown.length || !chosen.length) {
            process.stderr.write(`graph-indexer init: unknown agent${unknown.length > 1 ? 's' : ''} ${unknown.join(', ') || '(none given)'}. The known ones: ${Object.keys(AGENTS).join(', ')}.\n`);
            process.exitCode = 2;
            return;
        }
    }
    else if (all) chosen = Object.keys(AGENTS);
    else {
        chosen = Object.entries(AGENTS).filter(([, a]) => a.detect.some(d => fs.existsSync(path.join(repo, d)))).map(([k]) => k);
        if (!chosen.length) chosen = ['claude'];
    }
    const report = [];
    // a step that cannot be done is reported and the rest goes on; the exit code says there was one
    let failed = false;
    const step = (label, fn) => { try { const r = fn(); if (r) report.push(r); } catch (e) { failed = true; report.push(`${label}: NOT DONE, ${e.message}`); } };
    for (const key of chosen) {
        const a = AGENTS[key];
        step(a.label, () => {
            if (a.file) {
                const rel = configFile(a, repo);
                const file = path.join(repo, rel);
                const raw = fs.existsSync(file) ? readRegular(file) : null;
                const entry = serverEntry(a, { local });
                // never rewrite a file whose comments or JSONC syntax a JSON round trip would lose, nor one that is not
                // a config of this agent (a list, a `"mcpServers": "x"`)
                const cfg = !raw?.trim() ? {} : readJson(file);
                const odd = cfg && (!plain(cfg) || (cfg[a.key] !== undefined && !plain(cfg[a.key])));
                if (!cfg || odd || (raw?.trim() && !isJson(raw))) {
                    const have = plain(cfg) && plain(cfg[a.key]) ? cfg[a.key]['graph-indexer'] : undefined;
                    const already = have !== undefined && JSON.stringify(have) === JSON.stringify(mergeEntry(have, entry, a));
                    return already ? `${a.label}: already configured ${rel}`
                        : `${a.label}: ${rel} ${odd ? `is not as ${a.label} writes it` : 'has comments or is not plain JSON'}, so it was left as is; add under "${a.key}": "graph-indexer": ${JSON.stringify(entry)}`;
                }
                cfg[a.key] ??= {};
                const have = cfg[a.key]['graph-indexer'];
                const before = JSON.stringify(have ?? null);
                const next = mergeEntry(have, entry, a);
                cfg[a.key]['graph-indexer'] = next;
                const changed = before !== JSON.stringify(next);
                if (changed && !dryRun) writeInRepo(repo, file, JSON.stringify(cfg, null, 2) + '\n');
                return `${a.label}: ${changed ? (before === 'null' ? 'added' : 'updated') : 'already configured'} ${rel}`;
            }
            if (key === 'codex') {
                const entry = serverEntry(a, { local });
                return `Codex CLI: add to ~/.codex/config.toml →\n  [mcp_servers.graph-indexer]\n  command = "${entry.command}"\n  args = ${JSON.stringify(entry.args)}\n  cwd = "${repo}"`;
            }
            if (key === 'devin') {
                const entry = serverEntry(a, { local });
                return `Devin: reads AGENTS.md${hooks ? ' and the Claude Code hooks in .claude/settings.json' : ''}; add the MCP server in Devin's MCP settings → command "${entry.command}", args ${JSON.stringify([...entry.args, '--repo', repo])}`;
            }
        });
    }
    if (!noHelper && chosen.includes('claude')) step('Claude Code helper', () => upsertClaudeHelper(repo, dryRun));
    // Devin Desktop/CLI, Copilot CLI and Cursor also run the Claude Code hooks in .claude/settings.json
    if (hooks && (chosen.includes('claude') || chosen.includes('devin'))) step('Claude Code hooks', () => upsertClaudeHooks(repo, local, dryRun));
    if (asked && chosen.includes('opencode')) step('OpenCode / Kilo Code plugin', () => writeOpenCodePlugin(repo, local, dryRun));
    if (!noInstructions) {
        const targets = [...new Set(chosen.map(k => AGENTS[k].instructions))].sort(); // AGENTS.md before the CLAUDE.md that may import it
        for (const t of targets) step(t, () => `${t}: ${upsertBlock(repo, t, local, dryRun)} graph-indexer instructions block`);
    }
    // keep the index out of version control
    step('.gitignore', () => {
        const gi = path.join(repo, '.gitignore');
        const giText = fs.existsSync(gi) ? readRegular(gi) : '';
        if (/^\/?\.graph-indexer\/?$/m.test(giText)) return null;
        if (!dryRun) writeInRepo(repo, gi, (giText.trimEnd() ? giText.trimEnd() + '\n' : '') + '.graph-indexer/\n');
        return '.gitignore: added .graph-indexer/';
    });
    if (failed) process.exitCode = 1;
    process.stdout.write(`graph-indexer init ${dryRun ? '(dry run) ' : ''}in ${repo}\n  ${report.join('\n  ')}\n\n` +
        `Other agents (Claude Desktop, JetBrains AI Assistant, Cline): add an MCP server with command "npx" and args ${JSON.stringify([...NPX_ARGS, 'serve', '--repo', repo])}.\n` +
        (dryRun || noDemo ? `Build the index now with: npx ${NPX_ARGS.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')} index   (the server also builds it on first start)\n` : ''));
    if (dryRun || noDemo) return;
    // build the index now (the server would on first start) and show what it answers here
    const { CodeIntel } = await import('../query/intel.mjs');
    const { showcaseText } = await import('../query/showcase.mjs');
    const intel = new CodeIntel({ root: repo });
    try {
        let last = 0;
        await intel.open({ onProgress: (d, n) => { const now = Date.now(); if (now - last > 1000 || d === n) { last = now; process.stderr.write(`\r[graph-indexer] indexing ${d}/${n} files`); if (d === n) process.stderr.write('\n'); } } });
        const { safeText } = await import('../util/safe-text.mjs');
        process.stdout.write(`\n${safeText(await showcaseText(intel))}\n`);
    } catch (e) {
        process.stdout.write(`\nThe index could not be built now (${e.message}); the server builds it on first start.\n`);
    } finally { intel.close(); }
}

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
import { HELPER_NAME, claudeAgentFile } from './helper.mjs';

const BLOCK_START = '<!-- graph-indexer:start -->';
const BLOCK_END = '<!-- graph-indexer:end -->';
// The lookup rules first, then graph-indexer for what a text search cannot answer exactly: the
// arrangement that cost least in the fourth benchmark round (docs/AGENTIC-BENCHMARK.md). Sending
// every read and search through graph-indexer cost more on issue fixes than the rules alone.
const SNIPPET = `${BLOCK_START}
## Looking code up (graph-indexer)
- Explore in one pass: when you need several definitions or files, ask for them together — several tool calls in one message, or one search with alternatives — not one search per turn.
- Read keyholes, not files: the function or the 50–100 lines you need (find the line first, then read that range).
- To find where a name is defined, search for its definition line (\`def name\`, \`class Name\`, \`function name\`) across the package in one search, not directory by directory.
- Check once: run the tests that cover your change when you are done; do not re-run a check nothing has changed.

The [\`graph-indexer\`](https://github.com/MaquinaTech/graph-indexer) MCP server answers what a text search cannot answer exactly:
- Fixing an issue or bug report: make your first call \`explore\` with the names and terms the issue uses (or its text as written). It ranks the code where the names the issue uses meet (usually what you will change) and shows it with its callers, the definitions it uses and the tests to run; read further only what it leaves out.
- Starting on any other task in code you have not read: \`explore\` with the task in words.
- Uses of a function, method or class that other code shares a name with: \`find_references\` (exact call sites, says when the list is complete; kind \`inherit\` for subclasses and implementations). Callers of callers: one \`call_graph\` on the symbol itself with direction \`callers\` and depth 2 — not one call per caller.
- Before changing a signature other code relies on: \`change_impact\`; after: \`check_changes\`.
- Renaming a function, method, class or field everywhere it is used: \`rename_symbol\` (lists the edits; \`apply: true\` writes them).
${BLOCK_END}`;

/** The managed instructions block `init` writes to CLAUDE.md / AGENTS.md (markers included). */
export function managedBlock() { return SNIPPET; }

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
function readRegular(file) {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4_000_000) throw new Error(`${file} is not a regular file of at most 4 MB; not read`);
    return fs.readFileSync(file, 'utf8');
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

function upsertBlock(repo, name, dryRun) {
    const file = behindLink(repo, path.join(repo, name));
    const block = managedBlock();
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
 * Claude Code hooks (project .claude/settings.json), merged with existing ones: after edits the
 * edit checker runs on the edited file, after a grep for a shared identifier the definitions are
 * told apart, and sessions/subagents learn in one line that the index exists. Silent otherwise.
 */
function upsertClaudeHooks(repo, local, dryRun) {
    const file = path.join(repo, '.claude', 'settings.json');
    const cfg = readJson(file) ?? {};
    const cmd = cliCommand(local);
    const ours = (h) => /graph-indexer(\.mjs|\.cmd)?"?(@\d+)? hook /.test(h?.command ?? '');
    const want = {
        PostToolUse: { matcher: 'Edit|Write|MultiEdit|Grep|Bash|Read', hooks: [{ type: 'command', command: `${cmd} hook post-tool`, timeout: 10 }] },
        SessionStart: { hooks: [{ type: 'command', command: `${cmd} hook session-start`, timeout: 10 }] },
        SubagentStart: { hooks: [{ type: 'command', command: `${cmd} hook subagent-start`, timeout: 10 }] },
    };
    cfg.hooks ??= {};
    const before = JSON.stringify(cfg.hooks);
    for (const [event, entry] of Object.entries(want)) {
        const list = (cfg.hooks[event] ?? []).map(e => ({ ...e, hooks: (e.hooks ?? []).filter(h => !ours(h)) })).filter(e => e.hooks.length);
        list.push(entry);
        cfg.hooks[event] = list;
    }
    const changed = before !== JSON.stringify(cfg.hooks);
    if (changed && !dryRun) {
        writeInRepo(repo, file, JSON.stringify(cfg, null, 2) + '\n');
    }
    return `Claude Code hooks: ${changed ? 'written to' : 'already in'} .claude/settings.json (post-edit check, grep disambiguation, session line)`;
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

export async function runInit({ opt, flag, repo: repoArg = null }) {
    const repo = path.resolve(repoArg ?? opt('--repo') ?? findRepoRoot(process.cwd()));
    const dryRun = flag('--dry-run');
    const local = flag('--local');
    const hooks = flag('--hooks');
    const noInstructions = flag('--no-instructions');
    const noHelper = flag('--no-helper');
    const noDemo = flag('--no-demo');
    const all = flag('--all');
    const agentList = opt('--agents');
    let chosen;
    if (agentList) chosen = agentList.split(',').map(s => s.trim()).filter(k => AGENTS[k]);
    else if (all) chosen = Object.keys(AGENTS);
    else {
        chosen = Object.entries(AGENTS).filter(([, a]) => a.detect.some(d => fs.existsSync(path.join(repo, d)))).map(([k]) => k);
        if (!chosen.length) chosen = ['claude'];
    }
    const report = [];
    for (const key of chosen) {
        const a = AGENTS[key];
        if (a.file) {
            const rel = configFile(a, repo);
            const file = path.join(repo, rel);
            const raw = fs.existsSync(file) ? readRegular(file) : null;
            const entry = serverEntry(a, { local });
            // never rewrite a file whose comments or JSONC syntax a JSON round trip would lose
            const cfg = raw == null ? {} : readJson(file);
            if (!cfg || /^\s*\/\/|\/\*/m.test(raw ?? '')) {
                const already = JSON.stringify(cfg?.[a.key]?.['graph-indexer'] ?? null) === JSON.stringify(entry);
                report.push(already ? `${a.label}: already configured ${rel}`
                    : `${a.label}: ${rel} has comments or is not plain JSON, so it was left as is; add under "${a.key}": "graph-indexer": ${JSON.stringify(entry)}`);
                continue;
            }
            cfg[a.key] ??= {};
            const before = JSON.stringify(cfg[a.key]['graph-indexer'] ?? null);
            cfg[a.key]['graph-indexer'] = entry;
            const changed = before !== JSON.stringify(entry);
            if (changed && !dryRun) {
                writeInRepo(repo, file, JSON.stringify(cfg, null, 2) + '\n');
            }
            report.push(`${a.label}: ${changed ? (before === 'null' ? 'added' : 'updated') : 'already configured'} ${rel}`);
        } else if (key === 'codex') {
            const entry = serverEntry(a, { local });
            report.push(`Codex CLI: add to ~/.codex/config.toml →\n  [mcp_servers.graph-indexer]\n  command = "${entry.command}"\n  args = ${JSON.stringify(entry.args)}\n  cwd = "${repo}"`);
        } else if (key === 'devin') {
            const entry = serverEntry(a, { local });
            report.push(`Devin: reads AGENTS.md${hooks ? ' and the Claude Code hooks in .claude/settings.json' : ' (and, with --hooks, the Claude Code hooks)'}; add the MCP server in Devin's MCP settings → command "${entry.command}", args ${JSON.stringify([...entry.args, '--repo', repo])}`);
        }
    }
    if (!noHelper && chosen.includes('claude')) report.push(upsertClaudeHelper(repo, dryRun));
    // Devin Desktop/CLI, Copilot CLI and Cursor also run the Claude Code hooks in .claude/settings.json
    if (hooks && (chosen.includes('claude') || chosen.includes('devin'))) report.push(upsertClaudeHooks(repo, local, dryRun));
    if (hooks && chosen.includes('opencode')) report.push(writeOpenCodePlugin(repo, local, dryRun));
    if (!noInstructions) {
        const targets = [...new Set(chosen.map(k => AGENTS[k].instructions))].sort(); // AGENTS.md before the CLAUDE.md that may import it
        for (const t of targets) report.push(`${t}: ${upsertBlock(repo, t, dryRun)} graph-indexer instructions block`);
    }
    // keep the index out of version control
    const gi = path.join(repo, '.gitignore');
    const giText = fs.existsSync(gi) ? readRegular(gi) : '';
    if (!/^\/?\.graph-indexer\/?$/m.test(giText)) {
        if (!dryRun) writeInRepo(repo, gi, (giText.trimEnd() ? giText.trimEnd() + '\n' : '') + '.graph-indexer/\n');
        report.push('.gitignore: added .graph-indexer/');
    }
    process.stdout.write(`graph-indexer init ${dryRun ? '(dry run) ' : ''}in ${repo}\n  ${report.join('\n  ')}\n\n` +
        `Other agents (Claude Desktop, JetBrains AI Assistant, Cline): add an MCP server with command "npx" and args ${JSON.stringify([...NPX_ARGS, 'serve', '--repo', repo])}.\n` +
        (dryRun || noDemo ? `Build the index now with: npx ${NPX_ARGS.map(a => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')} index   (the server also builds it on first start)\n` : '') +
        (hooks ? '' : `Optional: graph-indexer init --hooks adds Claude Code hooks (edit check after each edit, grep disambiguation).\n`));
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

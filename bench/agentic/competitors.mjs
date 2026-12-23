/**
 * Other code-intelligence tools as session arms: each one is installed into a run's repository the
 * way its own installer installs it for Claude Code, from the pinned build in bench/arena/.tools
 * (docs/BENCHMARKS.md, "The arena", says how to install them).
 *
 *   codegraph  CodeGraph 1.6.7: `codegraph install --target=claude --location=local --yes` run in
 *              the repository (the MCP server with alwaysLoad, its permission, the UserPromptSubmit
 *              hook, the .claude/CLAUDE.md section), then `codegraph init`; the `codegraph` CLI on
 *              the session's PATH, as the installer puts it there
 *   cbm        codebase-memory-mcp 0.13.0: `install -y --clients=claude` writes user-scope files
 *              (MCP server, hooks, sub-agents, skill); it runs once against a scratch HOME and its
 *              files are copied into the project's scope, which Claude Code loads the same way;
 *              the repository is indexed with its CLI beforehand (its hooks add graph
 *              context while the session's MCP server has its daemon running)
 *
 *   serena     Serena 2.1.0 (pip install serena-agent==2.1.0 and uv into WORK/tools/serena-venv-2.1.0; its
 *              TypeScript and Python language servers are fetched by its own `serena project index`, gopls
 *              is `go install`ed into WORK/tools/gopls-bin as its Go server asks), as its
 *              guide for Claude Code sets it up (oraios.github.io/serena, "Clients"): the MCP server with
 *              --context claude-code for the project (the guide's per-project form), the four hooks of
 *              its guide (remind, auto-approve, activate, cleanup) and the system prompt it recommends
 *              (`serena prompts print-cc-system-prompt-override`, passed with --system-prompt); the
 *              project's symbols are put in its LSP cache beforehand (`serena project index`)
 *
 *   zvec       zvec-grep 0.3.1 (npm @zvec/zvec-grep with its darwin-arm64 platform package, whose
 *              postinstall checks the payload against checksums.json, in bench/arena/.tools/zvec):
 *              `zg --install --target claude --yes` writes user-scope files (the stdio MCP server, the
 *              permission for its tools, a CLAUDE.md block); it runs once against a scratch HOME and its
 *              files are put in the project's scope. The repository is indexed with `zg --index --graph`
 *              beforehand (--graph so that its callers/callees tools work), with its
 *              default model (local/potion-code-16m-v2 on the CPU; fetched once into the model cache,
 *              then fully offline)

 *   serena-prompt  a control: Serena's recommended system prompt alone, with no Serena (no MCP
 *              server, hooks or index) — what the prompt does by itself
 *
 * Telemetry is turned off where a tool has it (CODEGRAPH_TELEMETRY=0, SERENA_USAGE_REPORTING=false) and so are update checks
 * (CODEGRAPH_NO_UPDATE_CHECK=1): it changes nothing the
 * agent sees, and the sessions work offline.
 *
 * CodeGraph and codebase-memory-mcp run in the benchmarks' sandbox (sandbox.sb) from one end to the other: installer, index, MCP
 * server and hooks, with a home of their own. Serena and zvec-grep do not yet: no new round with them until they do.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sh, sandboxed, WORK, GI_ROOT } from './lib.mjs';

const TOOLS = path.join(GI_ROOT, 'bench', 'arena', '.tools');
const ZVEC_HOME = path.join(WORK, 'tools', 'zvec-home-0.3.1');
const SERENA_BIN = path.join(WORK, 'tools', 'serena-venv-2.1.0', 'bin');
// Serena's Python server runs through uv (pip-installed beside it, as its guide requires uv); its Go server needs gopls on PATH, which it does not install
const GOPLS = path.join(WORK, 'tools', 'gopls-bin', 'gopls');

export const COMPETITORS = {
    codegraph: {
        label: 'CodeGraph 1.6.7',
        server: 'codegraph',
        exclude: ['.codegraph/'],
        bin: path.join(TOOLS, 'codegraph', 'node_modules', '.bin', 'codegraph'),
        // telemetry and the daily update check (a request to the npm registry) off
        env: { CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1' },
    },
    cbm: {
        label: 'codebase-memory-mcp 0.13.0',
        server: 'codebase-memory-mcp',
        exclude: [],
        bin: path.join(TOOLS, 'cbm', 'x', 'codebase-memory-mcp'),
        env: {},
    },
    serena: {
        label: 'Serena 2.1.0',
        server: 'serena',
        exclude: ['.serena/'],
        bin: path.join(SERENA_BIN, 'serena'),
        // its own settings home (no dashboard window per session; nothing else changed)
        env: { SERENA_USAGE_REPORTING: 'false' },
    },
    zvec: {
        label: 'zvec-grep 0.3.1',
        server: 'zvec_grep',
        exclude: ['.zvec-grep/'],
        bin: path.join(TOOLS, 'zvec', 'node_modules', '.bin', 'zg'),
        // its own state and model cache
        env: { ZVEC_GREP_HOME: ZVEC_HOME, ZVEC_GREP_MODEL_CACHE: path.join(WORK, 'tools', 'zvec-models-0.3.1'), NO_COLOR: '1' },
    },
    'serena-prompt': {
        label: "Serena 2.1.0's system prompt, without Serena",
        server: null,
        exclude: [],
        bin: path.join(SERENA_BIN, 'serena'),
        env: { SERENA_USAGE_REPORTING: 'false' },
    },
};

// (what the sandboxed tools keep between runs, where the sandbox lets them write)
const STATE = path.join(WORK, 'sandbox-cache', 'arms');
const homeOf = (name) => { const dir = path.join(STATE, `${name}-home`); fs.mkdirSync(dir, { recursive: true }); return dir; };
const quoted = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
/** A tool's own command line, run in the sandbox with a home of its own. */
const confined = (name, line, checkout) => sandboxed(`HOME=${quoted(homeOf(name))} ${line}`, { checkout });
/** The same for an MCP server's entry and for the hooks of a settings file. */
const confinedServer = (name, s, checkout) => ({ ...s, command: '/bin/bash', args: ['-c', 'exec ' + confined(name, `exec ${[s.command, ...(s.args ?? [])].map(quoted).join(' ')}`, checkout)] });
function confineHooks(name, hooks, checkout) {
    for (const entries of Object.values(hooks ?? {})) for (const e of entries) for (const h of e.hooks ?? []) {
        if (h.type !== 'command' || h.command.includes('sandbox-exec')) continue;
        h.command = confined(name, h.args ? [h.command, ...h.args].map(quoted).join(' ') : h.command, checkout); delete h.args;
    }
}

function need(c) {
    if (!fs.existsSync(c.bin)) throw new Error(`${c.label} not installed at ${c.bin} (docs/BENCHMARKS.md, "The arena")`);
}

/** A directory holding only the tool's executable, put first on the session's PATH. */
export function pathDir(name) {
    const c = COMPETITORS[name];
    const dir = path.join(WORK, 'tools', `path-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const links = name === 'serena-prompt' ? []
        : name === 'serena' ? [['serena', c.bin], ['serena-hooks', path.join(SERENA_BIN, 'serena-hooks')], ['uv', path.join(SERENA_BIN, 'uv')], ['uvx', path.join(SERENA_BIN, 'uvx')], ['gopls', GOPLS]]
        : [[name === 'cbm' ? 'codebase-memory-mcp' : name === 'zvec' ? 'zg' : 'codegraph', c.bin]];
    for (const [n, target] of links) if (!fs.existsSync(path.join(dir, n))) fs.symlinkSync(target, path.join(dir, n));
    return dir;
}

/** The environment a session of this arm runs with (tool binary on PATH, telemetry off). */
export function sessionEnv(name, base) {
    const c = COMPETITORS[name];
    const env = { ...base, ...c.env, PATH: `${pathDir(name)}${path.delimiter}${base.PATH}` };
    if (name === 'cbm') env.CBM_CACHE_DIR = cbmCache();
    if (name === 'serena' || name === 'serena-prompt') env.SERENA_HOME = serenaHome();
    return env;
}

const cbmCache = () => path.join(STATE, 'cbm-cache-0.13.0');

/** Serena's settings: its defaults, with the dashboard not opened in a browser for every session. */
function serenaHome() {
    const home = path.join(WORK, 'tools', 'serena-home-2.1.0');
    const cfg = path.join(home, 'serena_config.yml');
    if (!fs.existsSync(cfg)) {
        fs.mkdirSync(home, { recursive: true });
        const tpl = path.join(path.dirname(SERENA_BIN), 'lib', 'python3.12', 'site-packages', 'serena', 'resources', 'serena_config.template.yml');
        fs.writeFileSync(cfg, fs.readFileSync(tpl, 'utf8').replace(/^web_dashboard_open_on_launch: True$/m, 'web_dashboard_open_on_launch: False'));
    }
    return home;
}

/** What cbm's installer writes for Claude Code, captured once from a scratch HOME. */
function cbmInstalled() {
    const root = path.join(STATE, 'cbm-install-0.13.0');
    const home = path.join(root, 'home');
    if (!fs.existsSync(path.join(home, '.claude', 'settings.json'))) {
        fs.rmSync(root, { recursive: true, force: true });
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(home, '.claude.json'), '{}\n');
        fs.copyFileSync(COMPETITORS.cbm.bin, path.join(root, 'bin', 'codebase-memory-mcp'));
        fs.chmodSync(path.join(root, 'bin', 'codebase-memory-mcp'), 0o755);
        const r = sh(sandboxed(`HOME=${quoted(home)} ${quoted(path.join(root, 'bin', 'codebase-memory-mcp'))} install -y --clients=claude --dir=${quoted(path.join(root, 'bin'))}`, { checkout: root }), { env: process.env });
        if (r.code !== 0) throw new Error(`codebase-memory-mcp install failed: ${r.stderr.slice(-400)}`);
    }
    return { home, bin: path.join(root, 'bin', 'codebase-memory-mcp') };
}

/** What zvec-grep's installer writes for Claude Code, captured once from a scratch HOME (its daemon stopped after). */
function zvecInstalled() {
    const root = path.join(WORK, 'tools', 'zvec-install-0.3.1');
    const home = path.join(root, 'home');
    if (!fs.existsSync(path.join(home, '.claude', 'CLAUDE.md'))) {
        fs.rmSync(root, { recursive: true, force: true });
        fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
        fs.writeFileSync(path.join(home, '.claude.json'), '{}\n');
        const env = { ...process.env, HOME: home, ZVEC_GREP_HOME: path.join(root, 'state'), PATH: `${path.dirname(COMPETITORS.zvec.bin)}${path.delimiter}${process.env.PATH}` };
        const r = sh(`${JSON.stringify(COMPETITORS.zvec.bin)} --install --target claude --yes`, { env });
        sh(`${JSON.stringify(COMPETITORS.zvec.bin)} --server off`, { env });
        if (r.code !== 0) throw new Error(`zvec-grep install failed: ${(r.stderr || r.stdout).slice(-400)}`);
    }
    return { home };
}

const copyDir = (from, to) => { if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true }); };

/**
 * Install a tool into a checkout and index it. Returns { mcpServers, allowed, indexMs } — the
 * servers for the session's --mcp-config and the tool names to allow (what the user approves).
 */
export function installCompetitor(name, checkout) {
    const c = COMPETITORS[name];
    need(c);
    const env = sessionEnv(name, process.env);
    if (name === 'codegraph') {
        let r = sh(confined(name, `${quoted(c.bin)} install --target=claude --location=local --yes`, checkout), { cwd: checkout, env });
        if (r.code !== 0) throw new Error(`codegraph install failed: ${r.stderr.slice(-400)}`);
        r = sh(confined(name, `${quoted(c.bin)} init --yes ${quoted(checkout)}`, checkout), { cwd: checkout, env, timeout: 1_800_000 });
        if (r.code !== 0) throw new Error(`codegraph init failed: ${r.stderr.slice(-400)}`);
        const mcp = JSON.parse(fs.readFileSync(path.join(checkout, '.mcp.json'), 'utf8'));
        const own = path.join(checkout, '.claude', 'settings.json');
        if (fs.existsSync(own)) { const s = JSON.parse(fs.readFileSync(own, 'utf8')); confineHooks(name, s.hooks, checkout); fs.writeFileSync(own, JSON.stringify(s, null, 2) + '\n'); }
        return { mcpServers: Object.fromEntries(Object.entries(mcp.mcpServers).map(([k, s]) => [k, confinedServer(name, s, checkout)])), allowed: ['mcp__codegraph'], indexMs: r.ms };
    }
    if (name === 'zvec') {
        const { home } = zvecInstalled();
        // graph indexing is off by default, yet its MCP server lists zvec_grep_callers/callees, which fail
        // without it ("Rebuild the index with `zg --index --rebuild --graph`"): on unless GI_ZVEC_GRAPH=0
        const graph = process.env.GI_ZVEC_GRAPH === '0' ? '' : ' --graph';
        let r = sh(`${JSON.stringify(c.bin)} --index ${JSON.stringify(checkout)}${graph} --mode direct --color never`, { cwd: checkout, env, timeout: 7_200_000 });
        if (r.code !== 0) {
            // zg reports files it cannot index (pylint's UTF-32 test data, say) and exits 1, yet
            // serves searches from the rest; a user would be left with the same index
            const out = `${r.stdout}\n${r.stderr}`;
            const failed = Number(out.match(/indexing completed with (\d+) failed files?/)?.[1] ?? NaN);
            // of the checkout's files (a rerun processes only the files that failed before)
            const total = sh('git ls-files | wc -l', { cwd: checkout }).stdout.trim() * 1;
            if (!(failed <= Math.max(1, total * 0.01))) throw new Error(`zg --index failed: ${out.slice(-600)}`);
            console.error(`zg --index: ${failed} of ${total} files could not be indexed; the rest is searchable`);
        }
        const indexMs = r.ms;
        // the installer's CLAUDE.md block and permission, in the project's scope
        const block = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8').trim();
        const md = path.join(checkout, 'CLAUDE.md');
        const old = fs.existsSync(md) ? fs.readFileSync(md, 'utf8') : '';
        if (!old.includes('ZVEC_GREP_START')) fs.writeFileSync(md, (old ? old.replace(/\n*$/, '\n\n') : '') + block + '\n');
        const user = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
        const servers = {};
        for (const [k, s] of Object.entries(user.mcpServers ?? {})) servers[k] = { ...s, command: c.bin, env: { ...(s.env ?? {}), ...c.env } };
        return { mcpServers: servers, allowed: ['mcp__zvec_grep'], indexMs };
    }
    if (name === 'serena-prompt') {
        const sp = sh(`${JSON.stringify(c.bin)} prompts print-cc-system-prompt-override`, { env });
        if (sp.code !== 0 || !sp.stdout.trim()) throw new Error('serena: no system prompt override');
        return { mcpServers: {}, allowed: [], indexMs: 0, systemPrompt: sp.stdout };
    }
    if (name === 'serena') {
        const hook = (cmd) => ({ type: 'command', command: `serena-hooks ${cmd} --client=claude-code` });
        const own = path.join(checkout, '.claude', 'settings.json');
        fs.mkdirSync(path.dirname(own), { recursive: true });
        const merged = fs.existsSync(own) ? JSON.parse(fs.readFileSync(own, 'utf8')) : {};
        merged.hooks = { ...(merged.hooks ?? {}),
            PreToolUse: [{ matcher: '', hooks: [hook('remind')] }, { matcher: 'mcp__serena__*', hooks: [hook('auto-approve')] }],
            SessionStart: [{ matcher: '', hooks: [hook('activate')] }],
            SessionEnd: [{ matcher: '', hooks: [hook('cleanup')] }] };
        fs.writeFileSync(own, JSON.stringify(merged, null, 2) + '\n');
        const r = sh(`${JSON.stringify(c.bin)} project index ${JSON.stringify(checkout)}`, { cwd: checkout, env, timeout: 1_800_000, input: '\n'.repeat(20) }); // its default for each extra language server: no
        if (r.code !== 0) throw new Error(`serena project index failed: ${(r.stderr || r.stdout).slice(-600)}`);
        const sp = sh(`${JSON.stringify(c.bin)} prompts print-cc-system-prompt-override`, { env });
        if (sp.code !== 0 || !sp.stdout.trim()) throw new Error('serena: no system prompt override');
        // Serena 2 offers its operations through one REPL tool by default (agent_interface: REPL, which its guide's
        // command leaves as is), while its recommended system prompt names the classic one-tool-per-operation
        // tools (find_symbol, replace_symbol_body, …): the arm uses that classic interface, so the prompt and the
        // tools agree (the owner's choice, 2026-12-10); GI_SERENA_INTERFACE=repl gives the REPL default
        const iface = process.env.GI_SERENA_INTERFACE === 'repl' ? [] : ['--agent-interface', 'tools'];
        return { mcpServers: { serena: { command: 'serena', args: ['start-mcp-server', '--context', 'claude-code', '--project', checkout, ...iface] } },
            allowed: ['mcp__serena'], indexMs: r.ms, systemPrompt: sp.stdout };
    }
    // cbm: its user-scope files, in the project's scope
    const { home, bin } = cbmInstalled();
    const claude = path.join(checkout, '.claude');
    fs.mkdirSync(claude, { recursive: true });
    copyDir(path.join(home, '.claude', 'agents'), path.join(claude, 'agents'));
    copyDir(path.join(home, '.claude', 'skills'), path.join(claude, 'skills'));
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    // hooks name the installed binary with an args list; run them with the run's index cache
    for (const entries of Object.values(settings.hooks ?? {})) for (const e of entries) for (const h of e.hooks ?? []) {
        if (h.command === bin) { h.command = `CBM_CACHE_DIR=${JSON.stringify(cbmCache())} ${JSON.stringify(bin)} ${(h.args ?? []).join(' ')}`.trim(); delete h.args; }
    }
    confineHooks(name, settings.hooks, checkout);
    const own = path.join(claude, 'settings.json');
    const merged = fs.existsSync(own) ? JSON.parse(fs.readFileSync(own, 'utf8')) : {};
    merged.hooks = { ...(merged.hooks ?? {}), ...settings.hooks };
    fs.writeFileSync(own, JSON.stringify(merged, null, 2) + '\n');
    const user = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    const servers = Object.fromEntries(Object.entries(user.mcpServers ?? {}).map(([k, s]) => [k, confinedServer(name, { ...s, env: { ...(s.env ?? {}), CBM_CACHE_DIR: cbmCache() } }, checkout)]));
    const r = sh(confined(name, `${quoted(c.bin)} cli --quiet index_repository --repo-path ${quoted(checkout)}`, checkout), { env, timeout: 1_800_000 });
    if (r.code !== 0) throw new Error(`codebase-memory-mcp index failed: ${r.stderr.slice(-400)}`);
    return { mcpServers: servers, allowed: ['mcp__codebase-memory-mcp'], indexMs: r.ms };
}

/**
 * The agent's working loop: structural grep, the edit checker, the hooks that run them inside the
 * agent, and `init --hooks`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { grepPattern, shellReads } from '../src/cli/hook.mjs';
import { claudeAgentFile, helperInstructions, pluginAgentFile } from '../src/cli/helper.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';
const PREFIX = process.platform === 'win32' ? os.homedir() : '/';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');
// hooks answered in-process, without starting a resident process (test/resident.test.mjs covers that)
const LOCAL = { ...process.env, GRAPH_INDEXER_RESIDENT: '0' };

const FILES = {
    'package.json': '{"name":"shop","devDependencies":{"vitest":"1.0.0"}}\n',
    'src/cart.ts': `export class Cart {\n  total(items: number[], tax: number) { return items.length * tax; }\n  sum(a: number) { return a; }\n}\nexport class Wishlist {\n  total() { return 0; }\n}\n`,
    'src/checkout.ts': `import { Cart } from './cart';\nexport function checkout(c: Cart) {\n  return c.total([1, 2], 0.2);\n}\n// Cart.total is also mentioned in this comment\nexport function report(c: Cart) {\n  return c.sum(1);\n}\n`,
    'src/wish.ts': `import { Wishlist } from './cart';\nexport function wished(w: Wishlist) {\n  return w.total();\n}\n`,
    'src/cart.test.ts': `import { Cart } from './cart';\ndescribe('cart', () => { it('totals', () => { new Cart().total([1], 1); }); });\n`,
    'config/app.yaml': 'total: 3\n',
};

let root, intel;
test.before(async () => {
    root = makeRepo(FILES);
    intel = new CodeIntel({ root });
    await intel.open();
});
test.after(() => { intel?.close(); rmrf(root); });

test('search_text: grep lines with the definition each identifier match refers to', async () => {
    const text = await callTool(intel, 'search_text', { pattern: '\\btotal\\b' });
    assert.match(text, /src\/checkout\.ts[\s\S]*3 → Cart\.total \(checkout\) │ return c\.total/);
    assert.match(text, /src\/wish\.ts[\s\S]*→ Wishlist\.total/);
    assert.match(text, /5 comment │/);
    assert.match(text, /config\/app\.yaml/);
    assert.match(text, /"total" across all \d+ matches: .*→ Cart\.total.*→ Wishlist\.total.*2 definitions.*1 in non-code files/);
});

test('find_files (CLI `files`): substring of the path, or a glob on file names or paths', async () => {
    assert.match(await callTool(intel, 'find_files', { pattern: 'CHECK' }), /^1 file with "CHECK" in the path:\nsrc\/checkout\.ts$/);
    const tests = await callTool(intel, 'find_files', { pattern: '*.test.ts' });
    assert.match(tests, /src\/cart\.test\.ts {2}\(test\)/);
    assert.match(await callTool(intel, 'find_files', { pattern: 'config/*.yaml' }), /config\/app\.yaml/);
    assert.match(await callTool(intel, 'find_files', { pattern: '**/*.{yaml,json}' }), /^2 files matching/);
    assert.match(await callTool(intel, 'find_files', { pattern: 'nope' }), /No file path contains "nope"/);
});

test('check_changes: broken calls, removed names, new syntax errors and the tests to run', async () => {
    writeFile(root, 'src/cart.ts', `export class Cart {\n  total(items: number[], tax: number, currency: string) { return items.length * tax; }\n}\nexport class Wishlist {\n  total() { return 0; }\n}\n`);
    writeFile(root, 'src/wish.ts', `import { Wishlist } from './cart';\nexport function wished(w: Wishlist) {\n  return w.total(1);\n}\nexport function broken( {\n`);
    const text = await callTool(intel, 'check_changes', {});
    assert.match(text, /Cart\.total \(src\/cart\.ts; now takes 3, was 2\)/);
    assert.match(text, /src\/checkout\.ts:3 {2}in checkout {2}passes 2/);
    assert.match(text, /Cart\.sum \(method, src\/cart\.ts\) was removed or renamed but is still used/);
    assert.match(text, /src\/checkout\.ts:7/);
    assert.match(text, /call does not fit Wishlist\.total[\s\S]*src\/wish\.ts:3/);
    assert.match(text, /syntax errors introduced[\s\S]*src\/wish\.ts:5/);
    assert.match(text, /run: npx vitest run src\/cart\.test\.ts/);
});

test('hook post-tool: edits get the checker; missed definition searches get the location; crawling gets the definitions', () => {
    const session = `t-${process.pid}-${Date.now()}`;
    const run = (payload) => spawnSync(process.execPath, [BIN, 'hook', 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: session, ...payload }), encoding: 'utf8', env: LOCAL });
    const ctxOf = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext : null);
    const edit = run({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src/cart.ts') } });
    const ctx = JSON.parse(edit.stdout).hookSpecificOutput;
    assert.equal(ctx.hookEventName, 'PostToolUse');
    assert.match(ctx.additionalContext, /Cart\.total now takes 3 argument\(s\) \(was 2\)/);
    // a search for uses right after an edit: nothing to add yet
    const first = run({ tool_name: 'Bash', tool_input: { command: `grep -rn "total(" src | head` }, tool_response: { stdout: 'src/checkout.ts:3:  return c.total([1, 2], 0.2);' } });
    assert.equal(first.stdout, '');
    // a definition search that missed: where it is, at once
    const miss = run({ tool_name: 'Bash', tool_input: { command: `grep -n "class Wishlist" src/checkout.ts` }, tool_response: { stdout: '' } });
    assert.match(ctxOf(miss), /"Wishlist" is defined at:\n {2}Wishlist → src\/cart\.ts:\d+-\d+ {2}class Wishlist/);
    // third navigation call since the edit: crawling, so reads and greps get context
    const read = run({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'src/checkout.ts') } });
    assert.match(ctxOf(read), /Cart\.total → src\/cart\.ts:2/);
    const grep = run({ tool_name: 'Bash', tool_input: { command: `grep -rn "total(" src | head` }, tool_response: { stdout: 'src/checkout.ts:3:  return c.total([1, 2], 0.2);' } });
    assert.match(ctxOf(grep), /"total" names 2 different definitions/);
    // Cursor-style events get Cursor's field
    const cursor = run({ hook_event_name: 'postToolUse', tool_name: 'Shell', tool_input: { command: 'grep -n "class Wishlist" src/wish.ts' }, tool_response: '' });
    assert.match(JSON.parse(cursor.stdout).additional_context, /Wishlist → src\/cart\.ts:\d+/);
    const quietEdit = run({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'config/app.yaml') } });
    assert.equal(quietEdit.status, 0);
});

test('hook post-tool: shell edits get the checker; chained shell reads are all resolved', () => {
    const session = `s-${process.pid}-${Date.now()}`;
    const run = (payload) => spawnSync(process.execPath, [BIN, 'hook', 'post-tool'], { input: JSON.stringify({ cwd: root, session_id: session, hook_event_name: 'PostToolUse', ...payload }), encoding: 'utf8', env: LOCAL });
    const ctxOf = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext : null);
    run({ tool_name: 'Bash', tool_input: { command: 'ls src' } }); // the files changed so far are now known
    // an edit made by a script, not the edit tool
    writeFile(root, 'src/wish.ts', `import { Wishlist } from './cart';\nexport function wished(w: Wishlist) {\n  return w.total(1, 2);\n}\n`);
    const script = run({ tool_name: 'Bash', tool_input: { command: `cd ${root}; python3 - <<'EOF'\nimport re\np = 'src/wish.ts'; s = open(p).read(); open(p, 'w').write(s.replace('total()', 'total(1, 2)'))\nEOF` } });
    assert.match(ctxOf(script), /graph-indexer check after this edit:[\s\S]*src\/wish\.ts:3/);
    assert.doesNotMatch(ctxOf(script), /src\/cart\.ts/, 'only what this command changed');
    // nothing changed since: a test run adds nothing
    assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'npx vitest run' } }).stdout, '');
    // three reads chained in one command, while crawling: names from both files are resolved
    run({ tool_name: 'Bash', tool_input: { command: 'grep -rn "Wishlist" src' }, tool_response: { stdout: 'src/wish.ts:1:x' } });
    run({ tool_name: 'Bash', tool_input: { command: 'grep -rn "Cart" src' }, tool_response: { stdout: 'src/checkout.ts:1:x' } });
    const reads = run({ tool_name: 'Bash', tool_input: { command: `cd ${root}; sed -n 1,4p src/checkout.ts; sed -n 1,4p src/wish.ts` } });
    assert.match(ctxOf(reads), /Cart\.total → src\/cart\.ts:2/);
    assert.match(ctxOf(reads), /Wishlist\.total → src\/cart\.ts:5/);
});

test('shell lines: reads after `cd DIR;`, heredoc bodies skipped', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
    assert.deepEqual(shellReads('cd /r; sed -n 100,125p a/b.py; sed -n 5,9p /abs/c.py'), [['/r/a/b.py', 100, 125], ['/abs/c.py', 5, 9]]);
    assert.deepEqual(shellReads("python3 - <<'E'\nprint('sed -n 1,2p x.py; cat y.py')\nE\nhead -20 g.py"), [['g.py', 1, 20]]);
    assert.deepEqual(shellReads('grep -n "a;b" f.py && nl -ba f.py | sed -n 1,9p'), [['f.py', 1, 9]]);
});

test('hook subagent-start: the index line and the lookup rules', () => {
    const r = spawnSync(process.execPath, [BIN, 'hook', 'subagent-start'], { input: JSON.stringify({ cwd: root, hook_event_name: 'SubagentStart' }), encoding: 'utf8', env: LOCAL });
    const text = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(text, /live index of this repository/);
    assert.match(text, /several tool calls in one message/);
    assert.match(text, /find_references/);
});

test('hook session-start: the map of every file after the index line, when they all fit', async () => {
    const small = makeRepo({
        'src/auth/jwt.ts': 'export function verifyToken(t: string) { return checkSignature(t); }\nfunction checkSignature(t: string) { return t.length > 0; }\n',
        'src/http/retry.ts': `import { verifyToken } from '../auth/jwt';\nexport function withRetry(t: string) { return verifyToken(t); }\n`,
        'src/http/retry.test.ts': `import { withRetry } from './retry';\ntest('retries', () => withRetry('a'));\n`,
    });
    // more paths than a map holds: no map (a map by directory did not save turns), `outline` has it
    const large = makeRepo(Object.fromEntries(Array.from({ length: 220 }, (_, i) => [`packages/module-${String(i).padStart(3, '0')}/src/handlers/request-handler-${i}.js`, `export function handle${i}(x) { return x + ${i}; }\n`])));
    const start = (cwd, event = 'session-start', env = LOCAL) => {
        const r = spawnSync(process.execPath, [BIN, 'hook', event], { input: JSON.stringify({ cwd }), encoding: 'utf8', env });
        return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
    };
    try {
        for (const r of [small, large]) { const it = new CodeIntel({ root: r }); await it.open(); it.close(); }
        const out = start(small);
        assert.equal(out.hookEventName, 'SessionStart');
        const [head, map] = out.additionalContext.split('\n\n');
        assert.match(head, /^graph-indexer has a live index of this repository \(3 files/);
        assert.equal(map, [
            'Repository map: every file that holds code, with its main definitions (1 test file is left out)',
            'src/auth/jwt.ts: verifyToken, checkSignature',
            'src/http/retry.ts: withRetry',
        ].join('\n'));
        // not for a subagent, and not when it is switched off (the session's own environment, whoever answers the hook)
        assert.doesNotMatch(start(small, 'subagent-start').additionalContext, /Repository map/);
        const off = start(small, 'session-start', { ...LOCAL, GRAPH_INDEXER_MAP: '0' }).additionalContext;
        assert.match(off, /live index of this repository/);
        assert.doesNotMatch(off, /Repository map/);
        const big = start(large).additionalContext;
        assert.match(big, /live index of this repository \(220 files/);
        assert.doesNotMatch(big, /Repository map/);
        assert.ok(out.additionalContext.length < 10_000 && big.length < 10_000, 'what a host keeps of a hook');
    } finally { rmrf(small); rmrf(large); }
});

test('hook: --repo names the repository even when the session runs in another directory', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-session-'));
    try {
        const r = spawnSync(process.execPath, [BIN, 'hook', 'subagent-start', '--repo', root], { input: JSON.stringify({ cwd: elsewhere, hook_event_name: 'SubagentStart' }), encoding: 'utf8', env: LOCAL });
        assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /live index of this repository/);
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
});

test('grep patterns are read from shell commands', () => {
    assert.equal(grepPattern(`cd x && grep -rn "addProvider(" packages | head`), 'addProvider(');
    assert.equal(grepPattern(`rg -t ts -e 'Foo\\.bar' src`), 'Foo\\.bar');
    assert.equal(grepPattern('ls -la'), null);
});

test('init --hooks merges Claude Code hooks idempotently and keeps foreign ones', () => {
    const dir = makeRepo({ '.claude/settings.json': '{"hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo mine"}]}]}}\n' });
    try {
        // a PATH without an installed graph-indexer, so the hooks run it through npx on any machine
        const env = { ...process.env, PATH: ['/usr/bin', '/bin'].join(path.delimiter) };
        for (let i = 0; i < 2; i++) spawnSync(process.execPath, [BIN, 'init', '--repo', dir, '--hooks', '--agents', 'claude'], { encoding: 'utf8', env });
        const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
        const post = cfg.hooks.PostToolUse.flatMap(e => e.hooks.map(h => h.command));
        assert.equal(post.filter(c => c === 'echo mine').length, 1);
        assert.equal(post.filter(c => /graph-indexer@3 hook post-tool$/.test(c)).length, 1);
        assert.ok(cfg.hooks.SubagentStart[0].hooks[0].command.endsWith('hook subagent-start'));
    } finally { rmrf(dir); }
});

test("init: Claude Code goes on reading the project's AGENTS.md, and one linked to the other is written once", () => {
    const init = (dir, agents) => {
        const r = spawnSync(process.execPath, [BIN, 'init', '--repo', dir, '--agents', agents, '--no-demo'], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        return ['CLAUDE.md', 'AGENTS.md'].map(f => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null));
    };
    const blocks = (text) => (text.match(/<!-- graph-indexer:start -->/g) ?? []).length;
    const own = { 'AGENTS.md': '# Rules\n\nUpdate docs/ with the code.\n' };
    const dir = makeRepo(own), both = makeRepo(own), old = makeRepo(own), two = makeRepo({ ...own, 'CLAUDE.md': '# Mine\n' });
    try {
        for (let i = 0; i < 2; i++) { // a CLAUDE.md with the block alone would hide AGENTS.md from Claude Code: it imports it
            const [claude, agents] = init(dir, 'claude');
            assert.match(claude, /^@AGENTS\.md\n\n<!-- graph-indexer:start -->/);
            assert.deepEqual([blocks(claude), agents], [1, own['AGENTS.md']]);
        }
        for (let i = 0; i < 2; i++) { // the block is in AGENTS.md for the others: not a second time
            const [claude, agents] = init(both, 'claude,codex');
            assert.deepEqual([claude, blocks(agents)], ['@AGENTS.md\n', 1]);
        }
        // the file earlier versions made is mended; one the project wrote is only added to
        fs.writeFileSync(path.join(old, 'CLAUDE.md'), '<!-- graph-indexer:start -->\nold\n<!-- graph-indexer:end -->\n');
        assert.match(init(old, 'claude')[0], /^@AGENTS\.md\n\n<!-- graph-indexer:start -->\n## /);
        assert.match(init(two, 'claude')[0], /^# Mine\n\n<!-- graph-indexer:start -->/);
        // a start without its end is text of the project, not a block down to the next end
        fs.writeFileSync(path.join(two, 'CLAUDE.md'), '<!-- graph-indexer:start -->\nmy own words\n');
        for (let i = 0; i < 2; i++) assert.match(init(two, 'claude')[0], /^<!-- graph-indexer:start -->\nmy own words\n\n<!-- graph-indexer:start -->/);
        if (process.platform !== 'win32') for (const [real, link] of [['AGENTS.md', 'CLAUDE.md'], ['CLAUDE.md', 'AGENTS.md']]) {
            const linked = makeRepo({ [real]: '# Rules\n' });
            try {
                fs.symlinkSync(real, path.join(linked, link));
                for (let i = 0; i < 2; i++) init(linked, 'claude,codex');
                assert.ok(fs.lstatSync(path.join(linked, link)).isSymbolicLink());
                const text = fs.readFileSync(path.join(linked, real), 'utf8');
                assert.match(text, /^# Rules\n\n<!-- graph-indexer:start -->/);
                assert.equal(blocks(text), 1);
                // one file that holds nothing else does not import itself
                fs.writeFileSync(path.join(linked, real), '');
                for (let i = 0; i < 2; i++) init(linked, 'claude');
                assert.match(fs.readFileSync(path.join(linked, real), 'utf8'), /^<!-- graph-indexer:start -->/);
            } finally { rmrf(linked); }
        }
    } finally { for (const d of [dir, both, old, two]) rmrf(d); }
});

test('init writes the structural helper for Claude Code once, keeps a user file of that name, and the plugin ships the same file', () => {
    const dir = makeRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const mine = makeRepo({ '.claude/agents/code-structure.md': '---\nname: code-structure\n---\nmine\n' });
    try {
        const runs = [0, 1].map(() => spawnSync(process.execPath, [BIN, 'init', '--repo', dir, '--agents', 'claude'], { encoding: 'utf8' }));
        assert.equal(runs[0].status, 0, runs[0].stderr);
        assert.match(runs[0].stdout, /structural helper written to \.claude\/agents\/code-structure\.md/);
        assert.match(runs[1].stdout, /structural helper already in/);
        const file = fs.readFileSync(path.join(dir, '.claude/agents/code-structure.md'), 'utf8');
        assert.equal(file, claudeAgentFile());
        const front = file.split('---\n')[1];
        assert.match(front, /^name: code-structure$/m);
        assert.match(front, /^model: haiku$/m);
        assert.match(front, /^disallowedTools: Edit, Write, MultiEdit, NotebookEdit$/m);
        // a quoted description: YAML would read "…model: every call site…" as a mapping otherwise
        const desc = front.match(/^description: (.*)$/m)[1];
        assert.ok(JSON.parse(desc).startsWith('Exact answers to structural questions'));
        assert.match(file, /`find_references` with kind `inherit`/);
        const kept = spawnSync(process.execPath, [BIN, 'init', '--repo', mine, '--agents', 'claude'], { encoding: 'utf8' });
        assert.match(kept.stdout, /code-structure\.md exists and is not graph-indexer's, so it was left as is/);
        assert.match(fs.readFileSync(path.join(mine, '.claude/agents/code-structure.md'), 'utf8'), /^mine$/m);
        const skipped = makeRepo({ 'src/a.ts': 'export const a = 1;\n' });
        try {
            spawnSync(process.execPath, [BIN, 'init', '--repo', skipped, '--agents', 'claude', '--no-helper'], { encoding: 'utf8' });
            assert.ok(!fs.existsSync(path.join(skipped, '.claude/agents')));
        } finally { rmrf(skipped); }
        for (const [dir, want] of [['claude-code-local', claudeAgentFile()], ['claude-code', pluginAgentFile()]]) {
            const plugin = path.join(path.dirname(BIN), '..', 'integrations', dir, 'agents', 'code-structure.md');
            assert.equal(fs.readFileSync(plugin, 'utf8'), want, `regenerate integrations/${dir}/agents/code-structure.md from src/cli/helper.mjs`);
        }
        // through a shell, the same instructions name the CLI's commands
        const cli = helperInstructions({ cli: '/x/gi' });
        assert.match(cli, /`\/x\/gi refs <Name> --kind inherit`/);
        assert.match(cli, /`\/x\/gi callgraph <Class\.method> --direction callers --depth N`/);
        assert.doesNotMatch(cli, /find_references/);
    } finally { rmrf(dir); rmrf(mine); }
});

test('init: OpenCode/Kilo Code, Junie and Zed configuration in their formats; Devin gets instructions and hooks', () => {
    const dir = makeRepo({ '.zed/settings.json': '{\n  "tab_size": 2\n}\n', 'kilo.json': '{"model":"x"}\n', '.junie/guidelines.md': 'x\n', '.cursor/mcp.json': '{\n  // mine\n  "mcpServers": {}\n}\n' });
    try {
        const r = spawnSync(process.execPath, [BIN, 'init', '--repo', dir, '--hooks', '--agents', 'opencode,junie,zed,devin'], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        const kilo = JSON.parse(fs.readFileSync(path.join(dir, 'kilo.json'), 'utf8'));
        assert.equal(kilo.model, 'x', 'keeps the existing Kilo config');
        // on Windows npx is written by absolute path, so the repository's own npx.cmd is never run
        const npx = process.platform === 'win32' ? path.join(path.dirname(process.execPath), 'npx.cmd') : 'npx';
        assert.deepEqual(kilo.mcp['graph-indexer'], { type: 'local', command: [npx, '-y', '--prefix', PREFIX, 'graph-indexer@3', 'serve'], enabled: true });
        assert.ok(!fs.existsSync(path.join(dir, 'opencode.json')), 'an existing kilo.json is used instead');
        const junie = JSON.parse(fs.readFileSync(path.join(dir, '.junie/mcp/mcp.json'), 'utf8'));
        assert.deepEqual(junie.mcpServers['graph-indexer'].args, ['-y', '--prefix', PREFIX, 'graph-indexer@3', 'serve']);
        const zed = JSON.parse(fs.readFileSync(path.join(dir, '.zed/settings.json'), 'utf8'));
        assert.equal(zed.tab_size, 2);
        assert.deepEqual(zed.context_servers['graph-indexer'], { command: npx, args: ['-y', '--prefix', PREFIX, 'graph-indexer@3', 'serve'], env: {} });
        assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /graph-indexer:start/);
        assert.ok(JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8')).hooks.PostToolUse, 'Devin runs the Claude Code hooks');
        assert.match(r.stdout, /Devin: reads AGENTS\.md and the Claude Code hooks/);
        const plugin = fs.readFileSync(path.join(dir, '.kilo/plugin/graph-indexer.js'), 'utf8');
        assert.match(plugin, /export const GraphIndexer = async/);
        assert.match(plugin, /^const DAEMON = \[.*"daemon"\];$/m);
        assert.ok(!fs.existsSync(path.join(dir, '.opencode/plugins/graph-indexer.js')), 'Kilo Code only: its own plugin directory');
        const cursor = spawnSync(process.execPath, [BIN, 'init', '--repo', dir, '--agents', 'cursor'], { encoding: 'utf8' });
        assert.match(cursor.stdout, /\.cursor\/mcp\.json has comments or is not plain JSON, so it was left as is/);
        assert.match(fs.readFileSync(path.join(dir, '.cursor/mcp.json'), 'utf8'), /\/\/ mine/, 'a commented config is not rewritten');
        const fresh = makeRepo({ '.opencode/.keep': '' });
        try {
            spawnSync(process.execPath, [BIN, 'init', '--repo', fresh], { encoding: 'utf8' });
            assert.equal(JSON.parse(fs.readFileSync(path.join(fresh, 'opencode.json'), 'utf8')).mcp['graph-indexer'].type, 'local');
        } finally { rmrf(fresh); }
    } finally { rmrf(dir); }
});

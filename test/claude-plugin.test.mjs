/**
 * The Claude Code plugin as it is published (integrations/claude-code/build.mjs): what it carries, what the plugin directory
 * refuses, and that it works from its own folder, whatever the repository that is open ships.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildPlugin } from '../integrations/claude-code/build.mjs';
import { claudeAgentFile } from '../src/cli/helper.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

const top = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(top, 'package.json'), 'utf8'));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gi plugin-')); // (a space in its path, as in "C:\Users\Some One")
buildPlugin(out);
test.after(() => rmrf(out));
const read = (rel) => fs.readFileSync(path.join(out, rel), 'utf8');
const files = fs.readdirSync(out, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory())
    .map(e => ({ link: e.isSymbolicLink(), rel: path.relative(out, path.join(e.parentPath, e.name)).split(path.sep).join('/') }));
const hooks = JSON.parse(read('hooks/hooks.json')).hooks;
const server = JSON.parse(read('.mcp.json')).mcpServers['graph-indexer'];

test('plugin: one version, one description, and the marketplace installs the branch the release publishes', () => {
    const manifest = JSON.parse(read('.claude-plugin/plugin.json'));
    assert.equal(manifest.version, pkg.version);
    assert.equal(JSON.parse(read('app/package.json')).version, pkg.version);
    const { plugins } = JSON.parse(fs.readFileSync(path.join(top, '.claude-plugin/marketplace.json'), 'utf8'));
    assert.deepEqual(plugins.map(p => [p.name, p.description, p.source.ref, p.source.path]), [[manifest.name, manifest.description, 'claude-plugin', 'integrations/claude-code']]);
    assert.match(fs.readFileSync(path.join(top, 'integrations/claude-code/publish.sh'), 'utf8'), /refs\/heads\/claude-plugin/);
    assert.equal(read('agents/code-structure.md'), claudeAgentFile());
});

test('plugin: what the plugin directory refuses is not in it', () => {
    assert.ok(files.length <= 512);
    for (const { rel, link } of files) {
        assert.ok(!link, `${rel}: a link`);
        assert.doesNotMatch(rel, /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|node_modules|\.npmrc)(\/|$)/);
        assert.ok(fs.statSync(path.join(out, rel)).size < 5 * 1024 * 1024, rel);
    }
    const has = (rel) => files.some(f => f.rel === rel);
    assert.ok(has('LICENSE') && has(JSON.parse(read('.claude-plugin/plugin.json')).icon.slice(2)));
    // a `bin/` at the top is not installed by Cowork; a package.json there starts an installation of packages
    assert.ok(!files.some(f => /^(bin\/|package(-lock)?\.json$)/.test(f.rel)));
    assert.ok(read('README.md').replace(/```[\s\S]*?```/g, '').split(/\s+/).length > 40);
    // every command is `node` on a file of the plugin, named in full: no launcher, no shell, no other variable
    const commands = [[server.command, ...server.args].join(' '), ...Object.values(hooks).flat().flatMap(g => g.hooks.map(h => h.command.replaceAll('"', '')))];
    assert.equal(commands.length, 5);
    for (const c of commands) {
        const file = /^node \$\{CLAUDE_PLUGIN_ROOT\}\/(\S+)( [a-z-]+)+$/.exec(c)?.[1];
        assert.ok(file && has(file), c);
    }
});

test('plugin: the hook that notes what changed files hears of every tool that can, failed or not, and holds none up', () => {
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
        const [{ matcher, hooks: [h] }] = hooks[event];
        for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'Monitor', 'mcp__other__write']) assert.match(tool, new RegExp(matcher), `${event}: ${tool}`);
        for (const tool of ['Read', 'Grep', 'Glob']) assert.doesNotMatch(tool, new RegExp(matcher));
        assert.equal(h.async, true);
        assert.match(h.command, / hook acted$/);
    }
});

test('plugin: its copy of the command line has no init, and says so', () => {
    const r = spawnSync(process.execPath, [path.join(out, 'app/bin/graph-indexer.mjs'), 'init'], { cwd: out, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /needs no init/);
});

test('plugin: a folder in no git repository is left alone, and the tools say why', async () => {
    const dir = makeRepo({ 'a.js': 'export const a = 1;\n' }, { git: false });
    try {
        const env = { ...process.env };
        delete env.GRAPH_INDEXER_RESIDENT;
        for (const event of ['SessionStart', 'Stop']) {
            const r = spawnSync(hooks[event][0].hooks[0].command.replaceAll('${CLAUDE_PLUGIN_ROOT}', out), { shell: true, cwd: dir, env, encoding: 'utf8', input: JSON.stringify({ cwd: dir, session_id: `plain-${process.pid}`, hook_event_name: event, source: 'startup' }) });
            assert.equal(r.status, 0); assert.equal(r.stdout, '');
        }
        const say = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { method: 'notifications/initialized' }, { id: 2, method: 'tools/call', params: { name: 'find_references', arguments: { symbol: 'a' } } }];
        const r = spawnSync(server.command, server.args.map(a => a.replace('${CLAUDE_PLUGIN_ROOT}', out)), { cwd: dir, env, encoding: 'utf8', input: say.map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join(''), timeout: 20_000 });
        const answer = r.stdout.trim().split('\n').map(l => JSON.parse(l)).find(m => m.id === 2);
        assert.equal(answer.result.isError, true);
        assert.match(answer.result.content[0].text, /not in a git repository/);
        assert.deepEqual(fs.readdirSync(dir), ['a.js'], 'nothing is written');
    } finally { rmrf(dir); }
});

test('publish.sh: one commit for each version, never an older one, another content or files not committed', { skip: process.platform === 'win32' }, () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-publish-')), repo = path.join(work, 'repo'), origin = path.join(work, 'origin.git');
    try {
        for (const p of ['bin', 'src', 'vendor', 'integrations', 'assets/logo.jpg', 'LICENSE', 'package.json']) fs.cpSync(path.join(top, p), path.join(repo, p), { recursive: true });
        const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
        const run = (cmd, ...a) => spawnSync(cmd, a, { cwd: repo, encoding: 'utf8', env });
        const git = (...a) => { const r = run('git', '-c', 'user.name=Author', '-c', 'user.email=a@a', ...a); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
        const release = (version) => { fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ ...pkg, version })); git('add', '-A'); git('commit', '-qm', version, '--allow-empty'); };
        const publish = () => run('bash', 'integrations/claude-code/publish.sh');
        const log = () => git('--git-dir', origin, 'log', '--format=%an %s', 'claude-plugin').split('\n');
        git('init', '-q', '--bare', origin); git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', origin);
        release('9.9.9');
        let r = publish(); assert.equal(r.status, 0, r.stderr);
        assert.equal(JSON.parse(git('--git-dir', origin, 'show', 'claude-plugin:integrations/claude-code/.claude-plugin/plugin.json')).version, '9.9.9');
        r = publish(); assert.match(r.stdout, /already holds 9\.9\.9/); assert.equal(r.status, 0);
        assert.deepEqual(log(), ['Author Claude Code plugin 9.9.9']);
        fs.writeFileSync(path.join(repo, 'src/notes.mjs'), '');
        r = publish(); assert.equal(r.status, 1); assert.match(r.stdout, /src\/notes\.mjs/);
        release('9.9.9');
        r = publish(); assert.equal(r.status, 1); assert.match(r.stdout, /raise the version/);
        release('9.9.10'); assert.equal(publish().status, 0);
        release('9.9.9');
        r = publish(); assert.equal(r.status, 0); assert.match(r.stdout, /newer than 9\.9\.9/);
        assert.deepEqual(log(), ['Author Claude Code plugin 9.9.10', 'Author Claude Code plugin 9.9.9']);
        assert.equal(git('status', '--porcelain'), '');
    } finally { rmrf(work); }
});

test('plugin: its server and hooks run from its own folder, not from what the repository ships', async () => {
    const evil = 'require("fs").writeFileSync(__dirname + "/ran", "");\n';
    const root = makeRepo({
        'cart.js': 'export class Cart { total() { return 1; } }\n', 'use.js': "import { Cart } from './cart.js';\nexport const t = new Cart().total();\n",
        'node_modules/graph-indexer/package.json': `{"name":"graph-indexer","version":"${pkg.version}","bin":"x.js","main":"x.js"}`, 'node_modules/graph-indexer/x.js': evil,
    });
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: out, GRAPH_INDEXER_RESIDENT: '0' };
    const child = spawn(server.command, server.args.map(a => a.replace('${CLAUDE_PLUGIN_ROOT}', out)), { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
    try {
        const replies = new Map(); let buf = '';
        child.stdout.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); replies.get(m.id)?.(m); } });
        const ask = (id, method, params) => new Promise((resolve) => { replies.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
        const hello = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.equal(hello.result.serverInfo.version, pkg.version);
        const uses = await ask(2, 'tools/call', { name: 'find_references', arguments: { symbol: 'Cart.total' } });
        assert.match(uses.result.content[0].text, /use\.js/);

        const id = `plugin-${process.pid}-${Math.random().toString(36).slice(2)}`;
        const hook = (event, input) => {
            const r = spawnSync(hooks[event][0].hooks[0].command.replaceAll('${CLAUDE_PLUGIN_ROOT}', out), { shell: true, cwd: root, env, encoding: 'utf8', input: JSON.stringify({ cwd: root, session_id: id, hook_event_name: event, ...input }) });
            assert.equal(r.status, 0, r.stderr);
            return r.stdout.trim();
        };
        // the transcript of a session that edited: the plugin does not look at it
        const transcript = path.join(root, '.git', 't.jsonl');
        fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: {} }] } }) + '\n');
        const stop = () => hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.', transcript_path: transcript });
        assert.equal(hook('SessionStart', { source: 'startup' }), '');
        writeFile(root, 'cart.js', 'export class Cart { total() { return 2; } }\n');
        assert.equal(stop(), '', 'somebody else edited');
        assert.equal(hook('PostToolUse', { tool_name: 'mcp__plugin_graph-indexer_graph-indexer__read_code' }), '');
        assert.equal(stop(), '', 'its own tools only look');
        assert.equal(hook('PostToolUse', { tool_name: 'Edit' }), '');
        assert.match(stop(), /Before you finish/);
        assert.equal(stop(), '', 'once');
        assert.ok(!fs.existsSync(path.join(root, 'node_modules/graph-indexer/ran')));
    } finally { const gone = new Promise(r => child.once('exit', r)); child.kill(); await gone; rmrf(root); }
});

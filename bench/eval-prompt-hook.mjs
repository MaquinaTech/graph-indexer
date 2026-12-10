#!/usr/bin/env node
/**
 * How long a hook holds the agent up: the wall time of the hook command, from start to exit, as
 * Claude Code waits for it, for `hook prompt` (UserPromptSubmit) and `hook post-tool`, with and
 * without a resident process, and launched the ways a user can launch it.
 *
 * The repository is cloned to a temporary directory and indexed there, so no MCP server or daemon
 * of a running session answers for it. Each payload then runs `--runs` times, in turn:
 *   no resident    GRAPH_INDEXER_RESIDENT=0: the hook opens and syncs the index (in a child process)
 *   resident       a `graph-indexer daemon` started for the clone answers it
 * Payloads:
 *   prompt code    prompts that name code (`--code`): the cost of the answer
 *   prompt prose   prompts that name none (`--prose`), most prompts: the hook opens nothing
 *   post-tool read a Read of 80 lines, in a new session (not crawling: the resolved indirection only)
 *   post-tool edit an Edit, the edit checker on the file
 * Launches (`--launch`, comma-separated):
 *   direct         node bin/graph-indexer.mjs hook <event>: this checkout, no launcher
 *   npx            npx -y --prefix / --package=<this checkout, packed> graph-indexer hook <event>:
 *                  this code through npx, as the README's entry starts it (the packed copy stays in
 *                  npx's cache, ~/.npm/_npx)
 *   readme         the README's command exactly (`--readme`, default npx -y --prefix / graph-indexer@3):
 *                  the release npx resolves, which is not this code until it is published; it may
 *                  also start that release's own resident in the clone. npx can resolve the range to
 *                  a release it cached earlier rather than the newest on npm (3.1.1 here while npm
 *                  had 3.2.1): the start row names the release that ran
 * Every launch also gets a `start` row: the command with `--help`, which opens nothing, so the
 * difference between launches is what the launcher adds to every hook call.
 *
 *   node bench/eval-prompt-hook.mjs [--repo DIR] [--runs 20] [--bin bin/graph-indexer.mjs]
 *        [--events prompt,post-tool] [--launch direct,npx] [--readme "npx -y --prefix / graph-indexer@3"]
 *        [--code "Who calls promptContext?|What does changing ensureFresh affect?"]
 *        [--prose "Fix the avatar in the CLI and the PNG export.|Sigue con el plan."] [--json out.json]
 *
 * `--bin` runs another checkout's CLI (an earlier commit, to compare). The defaults name code of
 * graph-indexer itself, the default repository; the post-tool payloads need src/cli/hook.mjs and
 * src/cli/prompt.mjs in it (others are skipped).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const REPO = path.resolve(opt('--repo', path.join(here, '..')));
const BIN = path.resolve(opt('--bin', path.join(here, '..', 'bin', 'graph-indexer.mjs')));
const RUNS = Math.max(1, Number(opt('--runs', 20)));
const EVENTS = opt('--events', 'prompt,post-tool').split(',');
const LAUNCH = opt('--launch', 'direct,npx').split(',');
const README = opt('--readme', 'npx -y --prefix / graph-indexer@3').split(/\s+/);
const CODE = opt('--code', 'Who calls promptContext?|What does changing ensureFresh affect?').split('|');
const PROSE = opt('--prose', 'Fix the avatar in the CLI and the PNG export.|Sigue con el plan.').split('|');
// as a session the user types into, so the hook does not skip the prompt as a program's brief
const ENV = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', GRAPH_INDEXER_PROMPT_HOOK: 'all' };
const WIN = process.platform === 'win32';

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const { version } = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), '..', 'package.json'), 'utf8'));

/** One run of `cmd`: wall time in ms and the length of the context it printed (0 for none). */
function run(cmd, argv, input, env, cwd) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(cmd[0], [...cmd.slice(1), ...argv], { input, encoding: 'utf8', env, cwd, shell: WIN && cmd[0] !== process.execPath });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    let chars = 0;
    try { chars = JSON.parse(r.stdout).hookSpecificOutput.additionalContext.length; } catch { /* nothing printed */ }
    return { ms, chars, out: `${r.stdout}${r.stderr}` };
}

// a new session for each post-tool call, so the crawl detector never counts earlier ones
let sessions = 0;
const session = () => `gi-bench-${process.pid}-${sessions++}`;

/** The payloads of each event: [event, kind, [stdin JSON for each]]. */
function payloads(root) {
    const sets = [];
    if (EVENTS.includes('prompt')) {
        const prompt = (p) => () => JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', prompt: p });
        sets.push(['prompt', 'code', CODE.map(prompt)], ['prompt', 'prose', PROSE.map(prompt)]);
    }
    if (EVENTS.includes('post-tool')) {
        const read = path.join(root, 'src/cli/hook.mjs'), edited = path.join(root, 'src/cli/prompt.mjs');
        if (fs.existsSync(read)) sets.push(['post-tool', 'read', [() => JSON.stringify({ session_id: session(), cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: read, offset: 400, limit: 80 } })]]);
        if (fs.existsSync(edited)) sets.push(['post-tool', 'edit', [() => JSON.stringify({ session_id: session(), cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: edited, old_string: 'a', new_string: 'a' } })]]);
    }
    return sets;
}

function measure(root, launch, cmd, mode, env) {
    const rows = [];
    for (const [event, kind, inputs] of payloads(root)) {
        const ms = [], chars = [];
        for (let i = 0; i < RUNS; i++) for (const input of inputs) { const r = run(cmd, ['hook', event], input(), env, root); ms.push(r.ms); chars.push(r.chars); }
        rows.push({ launch, mode, event, kind, calls: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), max: Math.max(...ms), withContext: chars.filter(Boolean).length });
    }
    return rows;
}

/** The launcher alone: the command with --help, which opens no index. */
function start(launch, cmd, cwd) {
    const ms = [];
    let out = '';
    for (let i = 0; i < RUNS; i++) { const r = run(cmd, ['--help'], '', ENV, cwd); ms.push(r.ms); out = r.out; }
    const runs = /graph-indexer (\d+\.\d+\.\d+)/.exec(out)?.[1] ?? '?';
    return { launch, mode: '-', event: 'start', kind: '--help', calls: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), max: Math.max(...ms), withContext: null, runs };
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-prompt-hook-'));
const root = path.join(work, path.basename(REPO));
let daemon = null;
try {
    spawnSync('git', ['clone', '-q', '--local', '--no-hardlinks', REPO, root], { stdio: 'inherit' });
    const ix = spawnSync(process.execPath, [BIN, 'index', '--repo', root], { encoding: 'utf8', env: { ...ENV, GRAPH_INDEXER_RESIDENT: '0' } });
    if (ix.status !== 0) throw new Error(`index failed: ${ix.stderr}`);

    const launches = [];
    for (const l of LAUNCH) {
        if (l === 'direct') launches.push(['direct', [process.execPath, BIN]]);
        else if (l === 'npx') {
            const p = spawnSync('npm', ['pack', '--silent', '--pack-destination', work], { cwd: path.join(path.dirname(BIN), '..'), encoding: 'utf8', shell: WIN });
            const tgz = p.stdout.trim().split('\n').pop();
            if (p.status !== 0 || !tgz) throw new Error(`npm pack failed: ${p.stderr}`);
            launches.push(['npx', ['npx', '-y', '--prefix', '/', `--package=${path.join(work, tgz)}`, 'graph-indexer']]);
        } else if (l === 'readme') launches.push(['readme', README]);
        else throw new Error(`unknown launch ${l}`);
    }
    // the README's command is timed at its start whatever it runs: what npx adds to every hook call
    if (!launches.some(([l]) => l === 'readme')) launches.push(['readme', README, { startOnly: true }]);

    const rows = [];
    for (const [l, cmd] of launches) rows.push(start(l, cmd, root));
    const hooked = launches.filter(([, , o]) => !o?.startOnly);
    for (const [l, cmd] of hooked) rows.push(...measure(root, l, cmd, 'no resident', { ...ENV, GRAPH_INDEXER_RESIDENT: '0' }));

    daemon = spawn(process.execPath, [BIN, 'daemon', '--repo', root], { stdio: 'ignore', env: ENV });
    const { askResident } = await import(path.join(path.dirname(BIN), '..', 'src', 'cli', 'resident.mjs'));
    let up = false;
    for (let i = 0; i < 300 && !up; i++) { up = !!(await askResident(root, { op: 'ping' }, { version, totalMs: 500 })); if (!up) await sleep(100); }
    if (!up) throw new Error('the daemon did not answer in 30 s');
    for (const [l, cmd] of hooked) rows.push(...measure(root, l, cmd, 'resident', ENV));

    const files = spawnSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
    console.log(`${path.basename(REPO)} (${files} files) · ${BIN} (${version}) · node ${process.versions.node} · ${os.cpus()[0]?.model ?? os.arch()} · ${RUNS} runs per payload`);
    console.log('launch  mode         event      payload  calls   p50 ms   p95 ms   max ms  with context');
    for (const r of rows) console.log(`${r.launch.padEnd(7)} ${r.mode.padEnd(12)} ${r.event.padEnd(10)} ${r.kind.padEnd(7)} ${String(r.calls).padStart(6)} ${r.p50.toFixed(0).padStart(8)} ${r.p95.toFixed(0).padStart(8)} ${r.max.toFixed(0).padStart(8)}  ${r.withContext == null ? `runs ${r.runs}` : `${r.withContext}/${r.calls}`}`);
    const readme = rows.find(r => r.launch === 'readme' && r.event === 'start');
    if (readme && readme.runs !== version) console.log(`\nThe README's command (${README.join(' ')}) runs graph-indexer ${readme.runs}, not this checkout (${version}): its hook rows would not measure this code. npx may have run a release from its cache (~/.npm/_npx) rather than the newest on npm. Its start row is what it adds to every hook call; the npx rows run this code through npx.`);
    const out = opt('--json', null);
    if (out) fs.writeFileSync(out, JSON.stringify({ repo: path.basename(REPO), files, bin: BIN, version, node: process.versions.node, runs: RUNS, readme: README.join(' '), code: CODE, prose: PROSE, rows }, null, 2) + '\n');
} finally {
    daemon?.kill('SIGTERM');
    await sleep(200);
    fs.rmSync(work, { recursive: true, force: true });
    const states = path.join(os.tmpdir(), `graph-indexer-hooks-${process.getuid?.() ?? 'user'}`);
    try { for (const f of fs.readdirSync(states)) if (f.startsWith(`gi-bench-${process.pid}-`)) fs.rmSync(path.join(states, f), { force: true }); } catch { /* none */ }
}

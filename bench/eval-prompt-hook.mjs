#!/usr/bin/env node
/**
 * How long `hook prompt` (UserPromptSubmit) holds a prompt up: the wall time of the hook command,
 * from start to exit, as Claude Code waits for it, with and without a resident process.
 *
 * The repository is cloned to a temporary directory and indexed there, so no MCP server or daemon
 * of a running session answers for it. Each prompt then runs `--runs` times, in turn:
 *   no resident    GRAPH_INDEXER_RESIDENT=0: the hook opens and syncs the index itself
 *   resident       a `graph-indexer daemon` started for the clone answers it
 * Prompts that name no code (`--prose`) show the cost of the hook on most prompts, where it opens
 * nothing; prompts that name code (`--code`) show the cost of the answer.
 *
 *   node bench/eval-prompt-hook.mjs [--repo DIR] [--runs 20] [--bin bin/graph-indexer.mjs]
 *        [--code "Who calls promptContext?|What does changing ensureFresh affect?"]
 *        [--prose "Fix the avatar in the CLI and the PNG export.|Sigue con el plan."] [--json out.json]
 *
 * `--bin` runs another checkout's CLI (an earlier commit, to compare). The defaults name code of
 * graph-indexer itself, the default repository.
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
const CODE = opt('--code', 'Who calls promptContext?|What does changing ensureFresh affect?').split('|');
const PROSE = opt('--prose', 'Fix the avatar in the CLI and the PNG export.|Sigue con el plan.').split('|');
// as a session the user types into, so the hook does not skip the prompt as a program's brief
const ENV = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli', GRAPH_INDEXER_PROMPT_HOOK: 'all' };

const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** One hook call: wall time in ms and the length of the context it printed (0 for none). */
function hook(root, prompt, env) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', prompt }), encoding: 'utf8', env });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    let chars = 0;
    try { chars = JSON.parse(r.stdout).hookSpecificOutput.additionalContext.length; } catch { /* nothing printed */ }
    return { ms, chars };
}

function measure(root, mode, env) {
    const rows = [];
    for (const [kind, prompts] of [['code', CODE], ['prose', PROSE]]) {
        const ms = [], chars = [];
        for (let i = 0; i < RUNS; i++) for (const p of prompts) { const r = hook(root, p, env); ms.push(r.ms); chars.push(r.chars); }
        rows.push({ mode, kind, calls: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), max: Math.max(...ms), withContext: chars.filter(Boolean).length });
    }
    return rows;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-prompt-hook-'));
const root = path.join(work, path.basename(REPO));
let daemon = null;
try {
    spawnSync('git', ['clone', '-q', '--local', '--no-hardlinks', REPO, root], { stdio: 'inherit' });
    const ix = spawnSync(process.execPath, [BIN, 'index', '--repo', root], { encoding: 'utf8', env: { ...ENV, GRAPH_INDEXER_RESIDENT: '0' } });
    if (ix.status !== 0) throw new Error(`index failed: ${ix.stderr}`);
    const rows = measure(root, 'no resident', { ...ENV, GRAPH_INDEXER_RESIDENT: '0' });

    daemon = spawn(process.execPath, [BIN, 'daemon', '--repo', root], { stdio: 'ignore', env: ENV });
    const { askResident } = await import(path.join(path.dirname(BIN), '..', 'src', 'cli', 'resident.mjs'));
    const { version } = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), '..', 'package.json'), 'utf8'));
    let up = false;
    for (let i = 0; i < 300 && !up; i++) { up = !!(await askResident(root, { op: 'ping' }, { version, totalMs: 500 })); if (!up) await sleep(100); }
    if (!up) throw new Error('the daemon did not answer in 30 s');
    rows.push(...measure(root, 'resident', ENV));

    const files = spawnSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).length;
    console.log(`${path.basename(REPO)} (${files} files) · ${BIN} · node ${process.versions.node} · ${os.cpus()[0]?.model ?? os.arch()} · ${RUNS} runs per prompt`);
    console.log('mode          prompts  calls   p50 ms   p95 ms   max ms  with context');
    for (const r of rows) console.log(`${r.mode.padEnd(13)} ${r.kind.padEnd(7)} ${String(r.calls).padStart(6)} ${r.p50.toFixed(0).padStart(8)} ${r.p95.toFixed(0).padStart(8)} ${r.max.toFixed(0).padStart(8)}  ${r.withContext}/${r.calls}`);
    const out = opt('--json', null);
    if (out) fs.writeFileSync(out, JSON.stringify({ repo: path.basename(REPO), files, bin: BIN, node: process.versions.node, runs: RUNS, code: CODE, prose: PROSE, rows }, null, 2) + '\n');
} finally {
    daemon?.kill('SIGTERM');
    await sleep(200);
    fs.rmSync(work, { recursive: true, force: true });
}

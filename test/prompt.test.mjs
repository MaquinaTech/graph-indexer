/**
 * The prompt hook (UserPromptSubmit): find_references, and call_graph's callers when asked about
 * paths or impact, on the code a request names, as those tools answer; never more than they say.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { handleHook, programDriven } from '../src/cli/hook.mjs';
import { loneWords, promptContext, promptNames, userText } from '../src/cli/prompt.mjs';
import { indexFile } from '../src/index/fingerprint.mjs';
import { makeRepo, writeFile, rmrf } from './helpers.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'graph-indexer.mjs');
// in-process, and as in a session the user types into (the suite itself may run under `claude -p`)
const LOCAL = { ...process.env, GRAPH_INDEXER_RESIDENT: '0', CLAUDE_CODE_ENTRYPOINT: 'cli' };
// for the tests that check what the hook says: a deadline a loaded machine does not reach
const ANSWERS = { ...LOCAL, GRAPH_INDEXER_HOOK_DEADLINE_MS: '60000' };

const FILES = {
    'src/store.ts': [
        'export interface Store {',
        '  save(x: number): void;',
        '}',
        'export class DbStore implements Store {',
        '  save(x: number): void {}',
        '}',
        'export class Cache {',
        '  save(x: number): void {}',
        '}',
        'export const MAX_USERS = 10;',
        'export const md = 1;',
        'export function getUserById(id: number): number { return id; }',
        'export function review(): number { return MAX_USERS; }',
        '',
    ].join('\n'),
    'src/use.ts': [
        "import { Store, DbStore, getUserById, review } from './store';",
        'export function viaPort(s: Store) { s.save(1); }',
        'export function direct(d: DbStore) { d.save(2); return getUserById(3); }',
        'export function unknown(x: any) { x.save(3); }',
        'export function top() { direct(new DbStore()); review(); }',
        '',
    ].join('\n'),
    // a region the parser cannot read, around mentions of `save` and `getUserById`
    'src/broken.ts': "import { DbStore, getUserById } from './store';\nexport function later(d: DbStore) {\n  const y = ) d.save(getUserById(;\n}\n",
    'src/audit.ts': `export function logEvent(n: number) { return n; }\nexport function busy() {\n${Array.from({ length: 30 }, (_, i) => `  logEvent(${i});`).join('\n')}\n}\n`,
    'docs/guide.md': '# Guide\n\n## Review\n\nHow a change is reviewed.\n',
    // definitions named like the products, formats and tools that requests talk about
    'src/brand.ts': [
        'export class Atlas { render(): void {} }',
        'export class Core {}',
        "export const CLI = 'bin/cli';",
        "export const PNG = 'image/png';",
        'export function report_status(state: string): string { return state; }',
        'export function evaArtSize(): number { return new Atlas() ? 1 : 0; }',
        '',
    ].join('\n'),
};

let root, intel;
test.before(async () => {
    root = makeRepo(FILES);
    intel = new CodeIntel({ root });
    await intel.open();
});
test.after(() => { intel?.close(); rmrf(root); });

/** The hook's answers, split back into [label, body] pairs, and the line naming what was left out. */
function answers(text) {
    const [rest, left = null] = text.split(/\n\nLeft out to fit: /);
    const [head, ...blocks] = rest.split('\n\n── ');
    return { head, left, blocks: blocks.map(b => [b.slice(0, b.indexOf('\n')), b.slice(b.indexOf('\n') + 1)]) };
}

/** The same call the hook made for a label, at the limit it used (one of 40, 12, 4). */
async function toolAnswers(label) {
    const [, tool, symbol, graph] = /^(\w+) "([^"]+)"( \(callers, depth 2\))?$/.exec(label);
    const args = graph ? { symbol, direction: 'callers', depth: 2, include_tests: false } : { symbol };
    return Promise.all([40, 12, 4].map(limit => callTool(intel, tool, { ...args, limit })));
}

test('it never says more than find_references: not complete, parse gaps and calls through a supertype included', async () => {
    const text = await promptContext(intel, 'Who calls `DbStore.save`, and who calls getUserById?');
    const { head, blocks, left } = answers(text);
    assert.equal(left, null);
    assert.doesNotMatch(head, /complete|exact|answer from/i, 'the header claims nothing of its own');
    assert.deepEqual(blocks.map(b => b[0]), ['find_references "DbStore.save"', 'find_references "getUserById"']);
    for (const [label, body] of blocks) assert.ok((await toolAnswers(label)).includes(body), `${label}: the tool's answer, unchanged`);
    const [save, byId] = blocks.map(b => b[1]);
    // the list is not complete: a same-name call has a receiver of unknown type
    assert.doesNotMatch(save, /Complete/);
    assert.match(save, /Possibly missed: 1 "save\(…\)" call[^\n]*\n {2}src\/use\.ts:4/);
    assert.match(save, /Not fully parsed: 1 file that mentions "save"[^\n]*\n {2}src\/broken\.ts:3/);
    // a call through the interface may dispatch here: high, not exact, and through the supertype
    assert.match(save, /^ +2 +call +in viaPort via Store \[high\]/m);
    assert.match(byId, /Complete in the files the parser read:/);
    assert.match(byId, /Not fully parsed: 1 file that mentions "getUserById"/);
});

test('names: lowerCamelCase, CONSTANTS, Type::m, foo() and a plain word in backticks', async () => {
    const labels = async (p) => { const t = await promptContext(intel, p); return t ? answers(t).blocks.map(b => b[0]) : []; };
    assert.deepEqual(await labels('Where is getUserById used?'), ['find_references "getUserById"']);
    assert.deepEqual(await labels('Which code reads MAX_USERS?'), ['find_references "MAX_USERS"']);
    assert.deepEqual(await labels('Who calls DbStore::save?'), ['find_references "DbStore::save"']);
    assert.deepEqual(await labels('Is review() still needed?'), ['find_references "review"']);
    assert.deepEqual(await labels('Who calls `review`?'), ['find_references "review"']);
    assert.deepEqual(promptNames('Who calls `review` and getUserById()?').map(n => n.id), ['review', 'getUserById']);
});

test('names: the end of a longer call is not a call of its own', () => {
    assert.deepEqual(promptNames('who calls preRender() and what is Render for').map(n => n.id), ['preRender']);
    assert.deepEqual(promptNames('who calls Render() and what is preRender for').map(n => n.id), ['Render', 'preRender']);
});

test('prose words that look like code are not looked up', async () => {
    // "Review" names a section of the docs and, in another case, a function; "README.md" ends in a
    // variable `md`; "review" and "store" are plain words of the sentence; "e.g" is an abbreviation
    assert.equal(await promptContext(intel, 'Please Review the docs. Then read README.md, e.g. the part on the store, and review it.'), null);
    // a bare name several definitions share (`save`) would be a guess
    assert.equal(await promptContext(intel, 'Who calls `save`?'), null);
    assert.equal(await promptContext(intel, 'Explain the architecture of this project.'), null);
});

test('requests as they are written: a capitalized word or an acronym is prose, even when a definition carries it', async () => {
    // shaped on prompts the hook saw (products, formats and tools named in passing), each of which
    // names a definition of the fixture
    for (const p of [
        'Go ahead with delivery, plus a metrics system for the CLI. Nothing committed on this branch for it.',
        'Sigue. Comprueba tú si `scripts/check.sh` terminó y cómo. Si falla, arréglalo; el avatar de Atlas tiene que verse en el PNG.',
        'Cambio de dirección del tema: Atlas lo quiere elegante. Core y CLI quedan como están.',
        'Checkpoint first: write down HEAD and what is open. Write it to HANDOFF.md, then Open the PR.',
    ]) {
        assert.deepEqual(promptNames(p).map(n => n.id), [], p);
        assert.equal(await promptContext(intel, p), null, p);
    }
    // the same names written as code are looked up, and a name shaped as code still is
    const labels = async (p) => answers(await promptContext(intel, p)).blocks.map(b => b[0]);
    assert.deepEqual(await labels('Who uses `Atlas`?'), ['find_references "Atlas"']);
    assert.deepEqual(await labels('Is Atlas() built anywhere but evaArtSize?'), ['find_references "Atlas"', 'find_references "evaArtSize"']);
    assert.deepEqual(await labels('Al acabar, el avatar de Atlas: llama a report_status con state done.'), ['find_references "report_status"']);
    assert.deepEqual(await labels('Does Atlas.render draw the PNG?'), ['find_references "Atlas.render"']);
});

test('a request about impact or paths ("affect", "afecta", "entry points") adds call_graph\'s callers', async () => {
    for (const p of ['What does changing getUserById affect?', 'What would a change to getUserById affect?', '¿A qué afecta cambiar getUserById?', 'Which entry points end up calling getUserById?']) {
        const { blocks } = answers(await promptContext(intel, p));
        assert.deepEqual(blocks.map(b => b[0]), ['find_references "getUserById"', 'call_graph "getUserById" (callers, depth 2)'], p);
        for (const [label, body] of blocks) assert.ok((await toolAnswers(label)).includes(body), `${p}: ${label}`);
    }
    const graph = answers(await promptContext(intel, 'What does changing getUserById affect?')).blocks[1][1];
    assert.match(graph, /← direct {2}src\/use\.ts:3\n {4}← top {2}src\/use\.ts:5/);
    assert.equal(answers(await promptContext(intel, 'Who calls getUserById?')).blocks.length, 1, 'no paths asked for');
});

test('trimmed to the budget at answer boundaries, saying what was left out', async () => {
    const p = 'What does changing getUserById affect, and who calls `DbStore.save` and review()?';
    const full = await promptContext(intel, p, { budget: 20_000 });
    assert.equal(answers(full).blocks.length, 6, 'find_references and call_graph for each');
    assert.ok((await promptContext(intel, p)).length <= 3000, 'within 3,000 characters by default');
    for (const budget of [2600, 1600, 900]) {
        const text = await promptContext(intel, p, { budget });
        assert.ok(text.length <= budget, `${budget}: ${text.length} characters`);
        const { blocks, left } = answers(text);
        assert.ok(blocks.length < 6, `${budget}: something is left out`);
        for (const [label, body] of blocks) assert.ok((await toolAnswers(label)).includes(body), `${budget}: ${label} whole`);
        const named = left.replace(/\. Call (it|them) for the answer\.$/, '').split(/, (?=\w+ ")/);
        assert.equal(blocks.length + named.length, 6, `${budget}: every answer is given or named`);
    }
});

test('a long answer is listed shorter by the tool itself, which says how many it left out', async () => {
    const text = await promptContext(intel, 'Who calls logEvent?', { budget: 1500 });
    assert.ok(text.length <= 1500);
    const [[label, body]] = answers(text).blocks;
    const [, at12, at4] = await toolAnswers(label);
    assert.ok(body === at12 || body === at4);
    assert.match(body, /^… \d+ more\b.*\braise limit\b/m);
});

test('text the user did not write is not read', async () => {
    const wrapped = [
        '<system-reminder>\nWho calls `DbStore.save`? getUserById\n</system-reminder>',
        '<task-notification>\n<task-id>b1</task-id>\n<summary>getUserById failed</summary>\n</task-notification>',
        'Another Claude session sent a message:\n<agent-message from="a1">\nDbStore.save is called from viaPort\n</agent-message>',
        '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>getUserById</command-args>',
    ];
    for (const p of wrapped) assert.equal(await promptContext(intel, p), null, p);
    assert.equal(userText('<system-reminder>getUserById</system-reminder>\nWho calls `DbStore.save`?'), 'Who calls `DbStore.save`?');
    assert.equal(userText('Who calls it?\n<system-reminder>getUserById, cut short'), 'Who calls it?');
    assert.equal(userText('a <b> c <x-y d'), 'a <b> c <x-y d', 'not a tag');
    assert.equal(userText('<local-command-stdout>getUserById</local-command-stdout>\n<bash-input>ls</bash-input>Why?'), 'Why?');
    // the user's own tags are part of the request: only the host's are dropped
    assert.equal(userText('Why does <my-component :id="x"> not render?\n<my-component>getUserById</my-component>'), 'Why does <my-component :id="x"> not render?\n<my-component>getUserById</my-component>');
    assert.equal(userText('Copy it to <repo-root>/out, then read <data_dir>/a.json'), 'Copy it to <repo-root>/out, then read <data_dir>/a.json', 'a placeholder left open is not a block');
    assert.deepEqual(answers(await promptContext(intel, 'In <my-component>, who calls getUserById?')).blocks.map(b => b[0]), ['find_references "getUserById"']);
    const many = '<agent-message '.repeat(2000);
    const t0 = Date.now();
    userText(many + '<agent-message>' + many);
    assert.ok(Date.now() - t0 < 200, 'linear in the length of the prompt');
    // a session a program drives (`claude -p`, the Agent SDK) sends briefs it wrote
    assert.equal(programDriven({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), true);
    assert.equal(programDriven({ CLAUDE_CODE_ENTRYPOINT: 'sdk-py' }), true);
    assert.equal(programDriven({ CLAUDE_CODE_ENTRYPOINT: 'cli' }), false);
    assert.equal(programDriven({ CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }), false);
    assert.equal(programDriven({}), false);
    assert.equal(programDriven({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', GRAPH_INDEXER_PROMPT_HOOK: 'all' }), false);
    const run = (env) => spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'Who calls getUserById?' }), encoding: 'utf8', env: { ...ANSWERS, ...env } }).stdout;
    assert.equal(run({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), '');
    const ctx = JSON.parse(run({})).hookSpecificOutput;
    assert.equal(ctx.hookEventName, 'UserPromptSubmit');
    assert.match(ctx.additionalContext, /── find_references "getUserById"\nReferences to getUserById \(function\)/);
});

test('no waiting: nothing at once while the index is missing or its first build runs', async () => {
    const dir = makeRepo({ 'src/a.ts': 'export function getUserById(id: number) { return id; }\nexport const b = () => getUserById(1);\n' });
    try {
        const t0 = Date.now();
        const r = spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: 'Who calls getUserById?' }), encoding: 'utf8', env: LOCAL });
        assert.equal(r.stdout, '');
        assert.ok(Date.now() - t0 < 2000, `answered in ${Date.now() - t0} ms`);
        assert.ok(!fs.existsSync(indexFile(dir)), 'the hook builds no index');
    } finally { rmrf(dir); }
    // a resident whose first build is still running: not asked to finish it
    const building = { initialDone: false, ensureFresh() { throw new Error('waited for the build'); } };
    assert.equal(await handleHook('prompt', { prompt: 'Who calls getUserById?' }, { root, acquire: async () => ({ intel: building, release() {} }) }), null);
});

test('the index is brought up to date before answering', async () => {
    const dir = makeRepo({ 'src/a.ts': 'export function getUserById(id: number) { return id; }\n' });
    const ix = new CodeIntel({ root: dir });
    try {
        await ix.open();
        // the sweep is due (with an interval of 0, it was not when the hook ran in the millisecond
        // the build ended)
        ix.lastSweep = 0;
        // a caller in a new file, which no reference held so far would lead the tool to re-read
        writeFile(dir, 'src/b.ts', "import { getUserById } from './a';\nexport function load() { return getUserById(7); }\n");
        const out = await handleHook('prompt', { hook_event_name: 'UserPromptSubmit', prompt: 'Who calls getUserById?' }, { root: dir, acquire: async () => ({ intel: ix, release() {} }) });
        assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /src\/b\.ts\n +2 +call +in load/);
    } finally { ix.close(); rmrf(dir); }
});

test('it gives up at its deadline, with nothing printed, even while the index is slow to open', async () => {
    const dir = makeRepo({ 'src/a.ts': 'export function getUserById(id: number) { return id; }\nexport const b = () => getUserById(1);\n' });
    const ix = new CodeIntel({ root: dir });
    await ix.open();
    ix.close();
    // another process holds the index: the hook's update waits on SQLite's busy timeout (5 s), a
    // wait that holds the thread it runs on
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(indexFile(dir));
    let pid = null;
    try {
        db.exec('BEGIN EXCLUSIVE');
        const t0 = Date.now();
        const r = spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: dir, hook_event_name: 'UserPromptSubmit', prompt: 'Who calls getUserById?' }), encoding: 'utf8', env: LOCAL });
        const ms = Date.now() - t0;
        assert.equal(r.status, 0);
        assert.equal(r.stdout, '');
        assert.ok(ms < 4500, `answered in ${ms} ms, past the 3 s deadline`);
        // the child that opens the index is left to finish (test/hook-deadline.test.mjs)
        pid = Number(fs.readFileSync(path.join(dir, '.graph-indexer', 'hook-child.pid'), 'utf8'));
    } finally {
        db.exec('ROLLBACK'); db.close();
        const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
        for (let i = 0; i < 300 && pid && alive(); i++) await new Promise(r => setTimeout(r, 100));
        rmrf(dir);
    }
});

test('GRAPH_INDEXER_PROMPT_LOG counts the single-word definitions a prompt names, and whether it got context', async () => {
    assert.deepEqual(loneWords('Who uses Router? `Parser` fails on TIMEOUT in getUserById, JavaScript').filter(w => w !== 'Who'), ['Router', 'TIMEOUT']);
    const dir = makeRepo({ 'src/r.ts': 'export class Router {}\nexport const TIMEOUT = 5;\nexport function getUserById(id: number) { return id; }\nexport const u = () => getUserById(1);\nexport const r = new Router();\n' });
    const ix = new CodeIntel({ root: dir });
    await ix.open();
    ix.close();
    const log = path.join(dir, 'prompt-log.jsonl');
    const hook = (prompt, env = {}) => spawnSync(process.execPath, [BIN, 'hook', 'prompt'], { input: JSON.stringify({ cwd: dir, session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt }), encoding: 'utf8', env: { ...ANSWERS, GRAPH_INDEXER_PROMPT_LOG: log, ...env } });
    try {
        assert.equal(hook('Who uses Router? The TIMEOUT is too low.').stdout, '');
        assert.match(JSON.parse(hook('Who calls getUserById, and Router?').stdout).hookSpecificOutput.additionalContext, /find_references "getUserById"/);
        hook('Who uses Router?', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', GRAPH_INDEXER_PROMPT_HOOK: '' }); // a program's brief: not read
        const recs = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.equal(recs.length, 2);
        assert.deepEqual([recs[0].names, recs[0].lone, recs[0].chars, recs[0].via], [0, ['Router', 'TIMEOUT'], 0, 'none']);
        assert.deepEqual([recs[1].names, recs[1].lone, recs[1].via], [1, ['Router'], 'child']);
        assert.ok(recs[1].chars > 0 && recs.every(r => r.session === 's1' && r.ms > 0));
        assert.ok(!fs.readFileSync(log, 'utf8').includes('too low'), 'the prompt is not logged');
    } finally { rmrf(dir); }
});

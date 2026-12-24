import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// A test makes its repositories where it says. git sets these for what it runs itself (a hook, the command of
// `rebase --exec`): with them, a suite started from one would create and commit in the repository of whoever runs it
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete process.env[k];

/** Create a temporary repository from a { 'path': 'content' } map (optionally git-initialised). */
export function makeRepo(files, { git = true } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-test-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    if (git) {
        // without the configuration of whoever runs the tests (hooks, signing, templates), and failing here if git does
        // (git knows /dev/null by that name on Windows too, and not by os.devNull's)
        const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
        const run = (...a) => { const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', env }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.error?.message ?? r.stderr}`); };
        run('init', '-q');
        run('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A');
        run('-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
    }
    return root;
}

export function writeFile(root, rel, content) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    // make sure mtime changes even on coarse-grained filesystems
    const t = new Date(Date.now() + 2000);
    fs.utimesSync(abs, t, t);
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * Remove a temporary directory. A hook's child left at its deadline may still have the index open
 * (src/cli/hook.mjs): it is waited for (it takes its mark down when it exits), since Windows cannot
 * remove a directory a process holds a file of, and removal is retried for the moment it takes the
 * system to let go of them.
 */
export function rmrf(p) {
    const mark = path.join(p, '.graph-indexer', 'hook-child.pid');
    for (let i = 0; i < 600; i++) {
        let pid = 0;
        try { pid = Number(fs.readFileSync(mark, 'utf8')); } catch { break; }
        if (!(pid > 0 && alive(pid))) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

/** Commit everything in a repository made by makeRepo. */
export function commitAll(root, message) {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    for (const a of [['add', '-A'], ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', message]]) {
        const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', env });
        if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.error?.message ?? r.stderr}`);
    }
    return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', env }).stdout.trim();
}

/** `n` commits in one process, each changing `filler.txt` and nothing else: a long history, quickly. */
export function fillerCommits(root, n) {
    const git = (input, ...a) => { const r = spawnSync('git', a, { cwd: root, input, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.error?.message ?? r.stderr}`); return r.stdout.trim(); };
    const head = git('', 'rev-parse', 'HEAD'), branch = git('', 'symbolic-ref', 'HEAD');
    let s = '';
    for (let i = 0; i < n; i++) {
        const data = `filler ${i}\n`, msg = `chore ${i}: housekeeping`;
        s += `commit ${branch}\ncommitter t <t@t> ${1700000000 + i} +0000\ndata ${msg.length}\n${msg}\n${i ? '' : `from ${head}\n`}M 100644 inline filler.txt\ndata ${data.length}\n${data}\n`;
    }
    git(s, 'fast-import', '--quiet');
    git('', 'reset', '-q', '--hard');
}

/**
 * The uses of a repository's definitions, written beside the code: a line that uses `Item.on` ends in `//= Item.on` (`#=` in
 * Python). Every definition named in a mark, or in `unused`, must be found used on the marked lines and on no other. A name
 * declared in several files is written with its file: `b/decoy.ts:Item.on`.
 */
export async function checkUses(t, files, { unused = [], family = false } = {}) {
    const { CodeIntel } = await import('../src/query/intel.mjs');
    const root = makeRepo(files);
    const intel = new CodeIntel({ root });
    await intel.open();
    t.after(() => { intel.close(); rmrf(root); });
    const want = new Map(unused.map(d => [d, []]));
    for (const [file, text] of Object.entries(files)) text.split('\n').forEach((l, i) => {
        for (const d of /(?:\/\/|#)= (.+)$/.exec(l)?.[1].trim().split(/\s+/) ?? []) (want.get(d) ?? want.set(d, []).get(d)).push(`${file}:${i + 1}`);
    });
    const wrong = [];
    for (const [d, lines] of want) {
        const colon = d.lastIndexOf(':'), file = colon > 0 ? d.slice(0, colon) : null, qname = d.slice(colon + 1);
        const found = intel.store.all('SELECT s.id, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qname = ?', qname).filter(s => !file || s.path === file);
        if (!found.length) { wrong.push(`${d}: no such definition`); continue; }
        const got = new Set(found.flatMap(s => [...intel.references(s.id, { family }).groups.values()].flat().filter(r => r.kind !== 'import').map(r => `${r.path}:${r.line}`)));
        const missing = lines.filter(l => !got.has(l)), extra = [...got].filter(l => !lines.includes(l));
        if (missing.length || extra.length) wrong.push(`${d}:${missing.length ? ' missing ' + missing.join(' ') : ''}${extra.length ? ' extra ' + extra.join(' ') : ''}`);
    }
    if (wrong.length) throw new Error('uses that differ from the marks\n  ' + wrong.join('\n  '));
    return { root, intel };
}

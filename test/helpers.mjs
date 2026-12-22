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
        const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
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

export function rmrf(p) { fs.rmSync(p, { recursive: true, force: true }); }

/** Commit everything in a repository made by makeRepo. */
export function commitAll(root, message) {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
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

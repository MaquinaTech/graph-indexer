import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Create a temporary repository from a { 'path': 'content' } map (optionally git-initialised). */
export function makeRepo(files, { git = true } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-test-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(root, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    }
    if (git) {
        const run = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
        run('init', '-q');
        run('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A');
        run('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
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
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

#!/usr/bin/env node
/**
 * The plugin's hook command: hands the hook payload to the graph-indexer resident process of the
 * repository (the plugin's MCP server keeps one running) and prints its answer.
 *
 * Starting graph-indexer through `npx` costs about a second on every call; this client only
 * connects to a local socket (tens of milliseconds). When no resident answers, it runs the full
 * hook through npx once, which also starts a resident for the next calls.
 *
 *   node gi-hook.mjs session-start|stop   (hook payload on stdin)
 *
 * The socket location must match socketPath() in graph-indexer's src/cli/resident.mjs.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PROTOCOL = 1;
// the exact release this plugin version runs through npx (never a range): keep it equal to package.json's version
export const VERSION = '3.3.0';
const WIN = process.platform === 'win32';

export function findRepoRoot(start) {
    let dir = path.resolve(start);
    for (;;) {
        if (fs.existsSync(path.join(dir, '.git'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return path.resolve(start);
        dir = parent;
    }
}

/** The home directory, anything above it and the filesystem root are never a project (src/mcp/roots.mjs tooBroad). */
function broad(dir) {
    const norm = (p) => { let r; try { r = fs.realpathSync.native(p); } catch { r = path.resolve(p); } r = path.resolve(r); return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r; };
    const d = norm(dir), h = norm(os.homedir()), rel = path.relative(d, h);
    return d === path.parse(d).root || (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) || d === h;
}

/**
 * The folder to serve: the repository around the session's directory, or the directory itself where that repository is the
 * home directory (dotfiles). null when there is none that is not too broad.
 */
export function sessionRoot(start) {
    const top = findRepoRoot(start);
    if (!broad(top)) return top;
    const here = path.resolve(start);
    return broad(here) ? null : here;
}

export function socketPath(root) {
    const abs = path.resolve(root);
    const hash = crypto.createHash('sha256').update(abs).digest('hex').slice(0, 16);
    // a pipe name anyone could compute would let another user of the machine create it first and
    // answer as the resident: the name carries a random id kept in the user's profile
    if (WIN) {
        let id = '';
        // in the user's profile, never in the repository (which could ship a known id)
        try { id = fs.readFileSync(path.join(process.env.LOCALAPPDATA || os.homedir(), 'graph-indexer', 'pipes', `${hash}.id`), 'utf8').trim(); } catch { /* no resident yet */ }
        return /^[0-9a-f]{32}$/.test(id) ? `\\\\.\\pipe\\graph-indexer-${hash}-${id}` : null;
    }
    const inRepo = path.join(abs, '.graph-indexer', 'resident.sock');
    if (Buffer.byteLength(inRepo) <= 100) return inRepo;
    return path.join(os.tmpdir(), `graph-indexer-${process.getuid?.() ?? 'user'}`, `${hash}.sock`);
}

function trusted(file, root) {
    if (WIN) return true;
    const mine = (st) => !process.getuid || st.uid === process.getuid();
    try {
        const sock = fs.lstatSync(file), dir = fs.lstatSync(path.dirname(file));
        const inRepo = path.dirname(file) === path.join(path.resolve(root), '.graph-indexer');
        // the socket and its directory are ours, not links or listeners planted by the repository or another user
        return sock.isSocket() && mine(sock) && dir.isDirectory() && mine(dir) && (inRepo || (dir.mode & 0o077) === 0);
    } catch { return false; }
}

/** The resident's answer ({ out }) or null. `any: true`: this client has no logic of its own to match. */
function ask(root, request, totalMs) {
    const file = socketPath(root);
    if (!file || !trusted(file, root)) return Promise.resolve(null);
    return new Promise((resolve) => {
        let done = false, buf = '';
        const sock = net.createConnection(file);
        const finish = (v) => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); resolve(v); } };
        const timer = setTimeout(() => finish(null), totalMs);
        sock.setEncoding('utf8');
        sock.on('connect', () => sock.write(JSON.stringify({ v: PROTOCOL, any: true, ...request }) + '\n'));
        sock.on('data', (d) => {
            buf += d;
            const i = buf.indexOf('\n');
            if (i < 0) return;
            let r = null;
            try { r = JSON.parse(buf.slice(0, i)); } catch { /* garbled */ }
            finish(r?.ok ? r : null);
        });
        sock.on('error', () => finish(null));
        sock.on('close', () => finish(null));
    });
}

async function main() {
    const event = process.argv[2] ?? '';
    const chunks = [];
    if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let input = {};
    try { input = JSON.parse(raw || '{}'); } catch { return; }
    const root = sessionRoot(input.cwd || process.cwd());
    if (!root) return;
    // what `stop` says is said once: given up on early, a busy resident would count as said what nobody heard
    const reply = await ask(root, { op: 'hook', event, input }, event === 'stop' ? 8000 : 2500);
    if (reply) { if (reply.out) process.stdout.write(reply.out + '\n'); return; }
    // no resident yet: the full hook through npx (it starts one for the next calls); --prefix keeps
    // npx from running a graph-indexer that the repository ships in its own node_modules
    // (on Windows npx.cmd needs a shell, so the home directory is quoted for cmd.exe)
    // It runs from the home directory with the repository passed explicitly: cmd.exe looks for
    // npx.cmd in the working directory first, which here would be the repository's.
    if (WIN && /["%\r\n]/.test(root)) return;
    const q = (a) => (WIN ? `"${a}"` : a);
    const child = spawn(WIN ? 'npx.cmd' : 'npx', ['-y', '--prefix', q(os.homedir()), `graph-indexer@${VERSION}`, 'hook', event, '--repo', q(root)], { cwd: os.homedir(), stdio: ['pipe', 'inherit', 'ignore'], shell: WIN });
    child.on('error', () => { /* fail open */ });
    child.stdin.on('error', () => { /* fail open */ });
    child.stdin.end(raw);
    await new Promise((resolve) => child.on('close', resolve).on('error', resolve));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const timer = setTimeout(() => process.exit(0), 9000); // fail open before the host's 10 s timeout
    main().catch(() => { /* fail open */ }).finally(() => clearTimeout(timer));
}

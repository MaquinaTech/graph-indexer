/**
 * git, run so that an indexed repository's own config cannot make it execute anything: no
 * fsmonitor, no hooks, no signature verification, no external diff or textconv, every
 * clean/smudge/process filter switched off, and no descent into submodules (whose own config the
 * overrides below do not cover). A repository copied with its .git directory (an archive, a shared
 * folder) is not trusted, and git never fetches: a partial clone's lazy fetch would run the
 * repository's own transport commands. Every git call graph-indexer makes goes through gitSync or
 * gitStream.
 */
import { unsafeName } from './safe-text.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const COMMAND_KEY = /^(filter\.[^\n]+)\.(clean|smudge|process)$|^diff\.[^\n]+\.(textconv|command)$/;

let gitBin = null;
/**
 * The git executable. On Windows a bare `git` is looked up in the working directory before PATH,
 * so a `git.exe` committed at the repository root would run instead: look it up on PATH only.
 */
export function gitExecutable() {
    if (gitBin != null) return gitBin || null;
    gitBin = 'git';
    if (process.platform === 'win32') {
        const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean);
        for (const dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
            if (!dir || !path.isAbsolute(dir)) continue;
            const hit = exts.map(e => path.join(dir, 'git' + e.toLowerCase())).find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
            if (hit) { gitBin = hit; break; }
        }
        // not on PATH: a bare `git` would be looked up in the working directory first, so run none
        if (gitBin === 'git') gitBin = '';
    }
    return gitBin || null;
}

/**
 * Always in git's environment. GIT_NO_LAZY_FETCH: a repository that declares itself a partial clone
 * (extensions.partialClone, remote.*.promisor) makes git fetch a missing object on its own, and the
 * fetch runs whatever that repository's config names (core.sshCommand, a remote helper). Read-only
 * commands never need it. GIT_OPTIONAL_LOCKS: `status` would otherwise refresh and rewrite .git/index,
 * and a user's own git command could fail on the lock (`diff` still refreshes it, git ignores the flag
 * there). GIT_TERMINAL_PROMPT: never wait on a credential prompt.
 */
const SAFE_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
/**
 * Never in it: what tells git of a repository other than the one the working directory is in. git sets these for
 * what it runs itself (a hook, the command of `rebase --exec`), and with them every call made here would read that
 * repository, its index or its objects, whatever `root` is. GIT_CONFIG: the one file `git config` would read
 * instead of the repository's, so the overrides below would be made for another configuration. GIT_DIFF_OPTS: the
 * context lines of a diff, over what its own options ask for.
 */
const REPO_ENV = new Set(['GIT_DIFF_OPTS', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_CONFIG']);
/** The environment git is run in: the process's own without REPO_ENV, then `more`, then SAFE_ENV. */
function gitEnv(...more) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!REPO_ENV.has(k.toUpperCase())) env[k] = v;
    return Object.assign(env, ...more, SAFE_ENV);
}
const PROMISOR_KEY = /^extensions\.partialclone$|^remote\..+\.(promisor|partialclonefilter)$/i;

let gitVersion = null;
/** Whether the git on PATH is at least `major.minor`. */
export function gitAtLeast(major, minor) {
    if (gitVersion == null) {
        const m = gitExecutable() ? /(\d+)\.(\d+)/.exec(spawnSync(gitExecutable(), ['--version'], { encoding: 'utf8', windowsHide: true }).stdout ?? '') : null;
        gitVersion = m ? [+m[1], +m[2]] : [0, 0];
    }
    return gitVersion[0] > major || (gitVersion[0] === major && gitVersion[1] >= minor);
}
/** git ≥ 2.31 takes config from GIT_CONFIG_COUNT/KEY/VALUE, which carry a key verbatim. */
const supportsEnvConfig = () => gitAtLeast(2, 31);
/** git ≥ 2.44 honours GIT_NO_LAZY_FETCH. */
const supportsNoLazyFetch = () => gitAtLeast(2, 44);

/**
 * The overrides for `root`: fixed ones, plus one blanking each command its config names. Those go
 * in the environment, not as `-c key=`: git splits a `-c` at the first `=`, and a driver may be
 * named `x=y`, so `-c filter.x=y.clean=` would set `filter.x` and leave the real command on.
 * Returns null when the overrides cannot be expressed (an old git and such a name): git is not run.
 */
function hardening(root) {
    const r = spawnSync(gitExecutable(), CONFIG_QUERY, { cwd: root, encoding: 'utf8', windowsHide: true, env: gitEnv(), timeout: timeFor(root, CONFIG_MS) });
    if (timedOut(root, r)) return null;
    return hardeningFor(r.status === 0 ? r.stdout : '');
}

/**
 * git waits for ever on a file that never ends (a repository whose config includes a named pipe, or names one as its
 * excludes file): a call that is given no time of its own ends after GIT_MS, and once one has, those that follow in that
 * repository are given little. It is then as if git could not answer.
 */
const GIT_MS = 60_000, CONFIG_MS = 5000, AGAIN_MS = 1000;
const stuck = new Set();
const timeFor = (root, ms) => (stuck.has(root) ? Math.min(ms, AGAIN_MS) : ms);
const timedOut = (root, r) => { const over = r.error?.code === 'ETIMEDOUT'; if (over) stuck.add(root); return over; };

const CONFIG_QUERY = ['config', '-z', '--name-only', '--get-regexp', '^(filter|diff|extensions|remote)\\.'];

/** `hardening` for the config keys git printed (`-z`, names only). */
function hardeningFor(names) {
    // core.quotePath off: a path with an accent is printed as it is, not as "\303\272til.py"
    const pairs = [['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['diff.external', ''], ['log.showSignature', 'false'], ['core.quotePath', 'false'],
        // the a/ and b/ prefixes the diff headers are read with: a user's diff.noprefix, diff.mnemonicPrefix or (git 2.45)
        // diff.srcPrefix / diff.dstPrefix would change them
        ['diff.noprefix', 'false'], ['diff.mnemonicPrefix', 'false'], ['diff.srcPrefix', 'a/'], ['diff.dstPrefix', 'b/'],
        // what a log prints is read as UTF-8 (UTF-16 would leave no line as it is looked for), and a file is compared
        // as text up to git's own default size, not a smaller one a repository sets to have its diffs say nothing
        ['i18n.logOutputEncoding', 'UTF-8'], ['core.bigFileThreshold', '512m'],
        // the files of a diff in git's own order (a diff.orderFile that is missing makes every diff fail), and renames looked
        // for as far as git does by default
        ['diff.orderFile', '/dev/null'], ['diff.renameLimit', '1000']];
    const keys = names.split('\0');
    // git < 2.44 does not know GIT_NO_LAZY_FETCH: a partial clone is not run there at all
    if (!supportsNoLazyFetch() && keys.some(k => PROMISOR_KEY.test(k))) return null;
    for (const key of keys) {
        const m = COMMAND_KEY.exec(key);
        if (!m) continue;
        pairs.push([key, '']);
        // a required filter (Git LFS sets one) would otherwise fail the diff once its command is blank
        if (m[1]) pairs.push([`${m[1]}.required`, 'false']);
    }
    if (supportsEnvConfig()) {
        const base = Number(process.env.GIT_CONFIG_COUNT) || 0;
        const env = { GIT_CONFIG_COUNT: String(base + pairs.length) };
        pairs.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${base + i}`] = k; env[`GIT_CONFIG_VALUE_${base + i}`] = v; });
        return { args: [], env };
    }
    if (pairs.some(([k]) => k.includes('='))) return null;
    return { args: pairs.flatMap(([k, v]) => ['-c', `${k}=${v}`]), env: {} };
}

const NO_TOOLS = {
    diff: ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'],
    log: ['--no-ext-diff', '--no-textconv', '--no-show-signature', '--ignore-submodules=all'],
    status: ['--ignore-submodules=all'],
};

/** A command as it is run: diff and log with what keeps them from running anything. */
const command = (args) => (NO_TOOLS[args[0]] ? [args[0], ...NO_TOOLS[args[0]], ...args.slice(1)] : args);

const NO_GIT = { status: 1, stdout: '', stderr: 'git not found on PATH', error: null };

/**
 * spawnSync('git', args) in `root`, hardened as above; diff and log never run external tools. Every
 * git call is spawned with windowsHide: from a process with no console (the detached child of a hook,
 * a resident), Windows would otherwise make a console for each one, which takes long enough for a
 * hook to miss its deadline.
 */
export function gitSync(root, args, opts = {}) {
    if (!gitExecutable()) return NO_GIT;
    const h = hardening(root);
    if (!h) return { status: 1, stdout: '', stderr: 'git not run: the repository config could not be read, or names a filter or diff driver, or a partial clone, this git cannot make safe', error: null };
    const r = spawnSync(gitExecutable(), [...h.args, ...command(args)], { cwd: root, encoding: 'utf8', windowsHide: true, ...opts, timeout: opts.timeout ?? timeFor(root, GIT_MS), env: gitEnv(opts.env, h.env) });
    if (opts.timeout == null) timedOut(root, r);
    return r;
}

/**
 * gitSync without holding the process: for a process that answers others meanwhile (the MCP server, answering a hook).
 * One clock for the whole call, the check of the repository's config included: past `timeoutMs` git is killed and the
 * result is a failure. Resolves, never rejects: `{ status, stdout }`, status 0 when git succeeded.
 */
export async function gitAsync(root, args, { timeoutMs = 2000, maxBuffer = 1 << 26 } = {}) {
    const failed = { status: 1, stdout: '' };
    if (!gitExecutable()) return failed;
    const until = Date.now() + timeoutMs;
    const run = (argv, env) => new Promise((resolve) => {
        const left = until - Date.now();
        if (left <= 0) return resolve(failed);
        let child, out = '', over = false;
        try { child = spawn(gitExecutable(), argv, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env }); } catch { return resolve(failed); }
        const timer = setTimeout(() => child.kill(), left);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => { if (over) return; out += d; if (out.length > maxBuffer) { over = true; child.kill(); } });
        child.on('error', () => { clearTimeout(timer); resolve(failed); });
        child.on('close', (status) => { clearTimeout(timer); resolve(over || status == null ? failed : { status, stdout: out }); });
    });
    if (gitVersion == null) {   // (gitAtLeast would otherwise ask git, and wait for it, in the middle of the process)
        const v = await run(['--version'], gitEnv());
        const m = v.status === 0 ? /(\d+)\.(\d+)/.exec(v.stdout) : null;
        if (!m) return failed;
        gitVersion = [+m[1], +m[2]];
    }
    const keys = await run(CONFIG_QUERY, gitEnv());
    const h = hardeningFor(keys.status === 0 ? keys.stdout : '');
    if (!h) return failed;
    return run([...h.args, ...command(args)], gitEnv(h.env));
}

/** What `gitAsync` printed, or null when it failed or the time `until` (a timestamp) is over: one clock for several calls. */
export async function gitUntil(root, until, ...args) {
    const left = until - Date.now();
    if (left <= 0) return null;
    const r = await gitAsync(root, args, { timeoutMs: left });
    return r.status === 0 ? String(r.stdout ?? '') : null;
}

/**
 * git, hardened as gitSync, with its output handed over in chunks as it is produced: for a command
 * whose output can be large (a log with patches), so that none of it is held. `onData(chunk, stop)`
 * may call `stop()` to end the command early; `timeoutMs` ends it after that long. Resolves, never
 * rejects: `{ ok, stopped, timedOut }`, ok when git ran to its end or was stopped on purpose (by `signal` too),
 * timedOut when it was the clock that stopped it. An exception thrown by `onData` ends the
 * command and is an `ok: false`, not an exception of the process.
 */
export function gitStream(root, args, onData, { timeoutMs = 0, signal = null } = {}) {
    return new Promise((resolve) => {
        const h = gitExecutable() ? hardening(root) : null;
        if (!h) return resolve({ ok: false, stopped: false, timedOut: false });
        let child;
        try {
            child = spawn(gitExecutable(), [...h.args, ...command(args)], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv(h.env) });
        } catch { return resolve({ ok: false, stopped: false, timedOut: false }); }
        let stopped = false, failed = false, timedOut = false;
        const stop = () => { if (!stopped) { stopped = true; child.kill(); } };
        const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = !stopped; stop(); }, timeoutMs) : null;
        if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
        // bytes as they are: a path or a message is decoded where it is read, a chunk may end inside a character
        child.stdout.setEncoding('latin1');
        child.stdout.on('data', (chunk) => {
            if (stopped) return;
            try { onData(chunk, stop); } catch { failed = true; stop(); }
        });
        child.on('error', () => { if (timer) clearTimeout(timer); resolve({ ok: false, stopped, timedOut }); });
        child.on('close', (status) => { if (timer) clearTimeout(timer); resolve({ ok: !failed && (stopped || status === 0), stopped, timedOut }); });
    });
}

/**
 * The path a `+++ b/…` or `--- a/…` line of a diff names, or null for /dev/null. git ends a path
 * that holds a space with a tab, and writes one that holds a quote, a backslash or a control
 * character in C quotes.
 */
export const diffHeaderPath = (line) => diffPath(line.slice(4));

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ESCAPES = { 0x6e: 10, 0x74: 9, 0x72: 13, 0x61: 7, 0x62: 8, 0x66: 12, 0x76: 11 }; // n t r a b f v

/**
 * A path as a diff prints it, with its `a/` or `b/` in front (`prefixed`) or bare as after `rename from `.
 * `raw`: the text is the bytes git printed, one character each (a stream read as latin1). The path is then decoded
 * here, and one that is not UTF-8 is null like a name that cannot be reported: read with replacement characters,
 * two such names would be one name, and what happened to a file would be told of another.
 */
export function diffPath(p, prefixed = true, raw = false) {
    if (p.endsWith('\t')) p = p.slice(0, -1);
    const quoted = p.length > 1 && p.startsWith('"') && p.endsWith('"');
    if (quoted || raw) {
        // as bytes: an escape stands for one, and the bytes of a character are not to be told apart from it one by one
        let b = Buffer.from(p, raw ? 'latin1' : 'utf8');
        if (quoted) {
            const out = [], end = b.length - 1;
            const octal = (i) => (i < end && b[i] >= 0x30 && b[i] <= 0x37 ? b[i] - 0x30 : -1);
            for (let i = 1; i < end; i++) {
                if (b[i] !== 0x5c || i + 1 >= end) { out.push(b[i]); continue; }
                const [x, y, z] = [octal(i + 1), octal(i + 2), octal(i + 3)];
                if (x >= 0 && y >= 0 && z >= 0) { out.push((x << 6 | y << 3 | z) & 0xff); i += 3; }
                else { out.push(ESCAPES[b[i + 1]] ?? b[i + 1]); i++; }
            }
            b = Buffer.from(out);
        }
        try { p = UTF8.decode(b); } catch { return null; }
    }
    // a name with a control character is not reported (null, like /dev/null): it could forge lines of an answer
    if (p === '/dev/null') return null;
    if (prefixed) p = p.replace(/^[ab]\//, '');
    return unsafeName(p) ? null : p;
}

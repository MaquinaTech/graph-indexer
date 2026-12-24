/**
 * What the judges of the five languages share. A judge reads a repository with a compiler or a type checker and says, on
 * its own, what is declared there and where each declaration is used; no tool's index takes part.
 *
 *   openJudge(root, options) → {
 *     name           what it is, with its version
 *     follows        'dispatch': a call through a base type or an interface counts as a use of what it may run;
 *                    'definition': only of the definition it names
 *     files          Set of the repository-relative files it read
 *     declared()     every declaration at the top level of a file or in a type: { path, line, col, name, qname, kind } and
 *                    the lines it spans, { start, end }
 *     answers(list)  for each declaration { uses } — the Set of `path:line` that use it — or null when it has no answer.
 *                    Some judges add another reading of the same question ({ exact }, { rename })
 *     skips(path, line)  lines nobody is scored on: imports, code the build leaves out
 *     silent(name, path, line)  lines where the judge does not say whether that is this name: not scored either
 *     close()
 *   }
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { escapeRegExp } from '../../src/util/regex.mjs';

export const KINDS = {
    function: ['function', 'method'],
    type: ['class', 'interface', 'struct', 'enum', 'trait', 'type'],
    value: ['constant', 'variable', 'field', 'enum_member'],
};

/** The repository's files with these extensions: what git tracks, or what is on disk outside node_modules and hidden folders. */
export function sourceFiles(root, extensions) {
    const wanted = (f) => extensions.some(e => f.endsWith(e)) && fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.isFile();
    const git = fs.existsSync(path.join(root, '.git')) ? spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }) : null;
    if (git?.status === 0) return git.stdout.split('\0').filter(Boolean).filter(wanted).sort();
    const out = [];
    const walk = (dir) => { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!e.name.startsWith('.') && e.name !== 'node_modules') walk(rel); } else if (wanted(rel)) out.push(rel);
    } };
    walk('');
    return out.sort();
}

/** The lines of a repository's files, each read once. */
export function reader(root) {
    const cache = new Map();
    return (f) => { let l = cache.get(f); if (!l) { try { l = fs.readFileSync(path.join(root, f), 'utf8').split('\n'); } catch { l = []; } cache.set(f, l); } return l; };
}

/** Tests, examples, documentation and benchmarks: what they declare is not asked about (their uses of the rest count). */
export const isAside = (d) => !!d.test || !/(^|\/)src\/main\//.test(d.path) && /(^|\/)(tests?|__tests__|__mocks__|androidTest|testdata|fixtures?|e2e|specs?|examples?|samples?|demos?|docs?|docs_src|bench(es|marks?)?)\/|(^|\/)(test_[^/]*|conftest|[^/]*(_test|[.-](test|spec|stories)))\.\w+$/i.test(d.path);

/** `n` of a list, at random and always the same for a seed. */
export function draw(list, n, seed) {
    const pool = [...list], out = [];
    const rand = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    while (out.length < n && pool.length) out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
    return out;
}

export const wordOf = (name) => new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);

/** A minimal client of a language server over stdio. `onNotify` hears what the server says unasked. */
export async function startServer(command, args, { cwd, root, config = {}, capabilities, onNotify = () => {}, env = process.env }) {
    const { pathToFileURL } = await import('node:url');
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], env });
    let buf = Buffer.alloc(0), nextId = 0;
    const pending = new Map();
    const gone = new Promise((_, reject) => { child.on('error', reject); child.on('exit', (code) => reject(new Error(`${command} ended (${code})`))); });
    gone.catch(() => {});
    const send = (msg) => { const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg })); child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`); child.stdin.write(body); };
    const request = (method, params) => Promise.race([gone, new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); send({ id, method, params }); })]);
    const notify = (method, params) => send({ method, params });
    child.stdout.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
            const sep = buf.indexOf('\r\n\r\n');
            if (sep < 0) return;
            const len = Number(/Content-Length: (\d+)/i.exec(buf.slice(0, sep).toString())?.[1]);
            if (buf.length < sep + 4 + len) return;
            const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString());
            buf = buf.slice(sep + 4 + len);
            if (msg.id != null && pending.has(msg.id) && !msg.method) {
                const p = pending.get(msg.id); pending.delete(msg.id);
                if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
            } else if (msg.id != null && msg.method) {
                // what the server asks for: its configuration (the defaults but for `config`), registrations, progress
                send({ id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params?.items ?? []).map(() => config) : null });
            } else if (msg.method) onNotify(msg.method, msg.params);
        }
    });
    const rootUri = pathToFileURL(root).href;
    const init = await request('initialize', { processId: process.pid, rootUri, workspaceFolders: [{ uri: rootUri, name: path.basename(root) }], capabilities, initializationOptions: config });
    notify('initialized', {});
    return { request, notify, init, stop: () => { gone.catch(() => {}); child.kill(); } };
}

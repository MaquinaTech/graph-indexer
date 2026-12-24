/**
 * One hook call answered from an index this process opens (runHook in src/cli/hook.mjs). Opening
 * and syncing an index is synchronous work, and SQLite may wait seconds on another process's lock:
 * done here, the hook can return at its deadline while it goes on, which a thread blocked in native
 * code would not let it do. Reads { event, input, root, until } on stdin and prints what the hook
 * prints; `until` is the hook's clock for its git work.
 *
 * Past the deadline the hook has returned and this process finishes its update on its own: what it
 * prints then goes to a pipe nobody reads any more, and the write fails (EPIPE) unheard. The hook
 * marked it as finishing then (hook-child.pid), and it takes that mark down when it exits.
 */
import fs from 'node:fs';
import { handleHook, localIndex, finishingMark } from './hook.mjs';

process.stdout.on('error', () => { /* the hook returned at its deadline */ });

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const { event, input, root, until } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
process.on('exit', () => {
    const mark = finishingMark(root);
    try { if (Number(fs.readFileSync(mark, 'utf8')) === process.pid) fs.rmSync(mark, { force: true }); } catch { /* not marked */ }
});
const out = await handleHook(event, input, { root, acquire: localIndex(root), until });
if (out) process.stdout.write(out);

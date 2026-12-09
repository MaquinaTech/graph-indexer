/**
 * One hook call answered from an index this process opens (runHook in src/cli/hook.mjs). Opening
 * and syncing an index is synchronous work, and SQLite may wait seconds on another process's lock:
 * done here, the hook can return at its deadline while it goes on, which a thread blocked in native
 * code would not let it do. Reads { event, input, root } on stdin and prints what the hook prints.
 *
 * Past the deadline the hook has returned and this process finishes its update on its own: what it
 * prints then goes to a pipe nobody reads any more, and the write fails (EPIPE) unheard.
 */
import { handleHook, localIndex } from './hook.mjs';

process.stdout.on('error', () => { /* the hook returned at its deadline */ });

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const { event, input, root } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const out = await handleHook(event, input, { root, acquire: localIndex(root) });
if (out) process.stdout.write(out);

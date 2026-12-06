/**
 * One hook call answered from an index this process opens (runHook in src/cli/hook.mjs). Opening
 * and syncing an index is synchronous work, and SQLite may wait seconds on another process's lock:
 * done here, it can always be stopped at the hook's deadline, which a thread blocked in native code
 * cannot be. Reads { event, input, root } on stdin and prints what the hook prints.
 */
import { handleHook, localIndex } from './hook.mjs';

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const { event, input, root } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const out = await handleHook(event, input, { root, acquire: localIndex(root) });
if (out) process.stdout.write(out);

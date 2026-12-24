#!/usr/bin/env node
// The control of the review at the end: its words with nothing of the repository in them. They won the second test, and are the ones the product says
// since (src/cli/hook.mjs). Once a session, when it changed something besides documents and does not end by asking. `--words`: prints them and nothing else (run.py).
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawnSync } from 'node:child_process';
const words = ['Before you finish. Go over the change as a maintainer of this repository would:',
    '1. The request, sentence by sentence, against what you changed: is anything missing, or done otherwise than asked?',
    '2. What goes with the change: tests for the new behaviour; the documents, translations, changelogs and configuration that speak of what changed.',
    'Do what belongs to this change, and leave alone what does not. Say in a document only what the code now does. Open together the files you need.',
    'Your edits are above: print the diff only if you no longer have them. Then end with the summary of the whole change.'].join('\n');
if (process.argv.includes('--words')) { process.stdout.write(words); process.exit(0); }
let raw = ''; for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw || '{}'); if (input.stop_hook_active || /\?[\s*_)"'”]*$/.test(String(input.last_assistant_message ?? ''))) process.exit(0);
const st = spawnSync('git', ['-C', input.cwd, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout ?? '';
if (!st.split('\n').some(l => l.length > 3 && !/\.(md|mdx|markdown|rst|adoc|txt)$/i.test(l))) process.exit(0);
const mark = path.join(os.tmpdir(), `generic-stop-${String(input.session_id).replace(/[^\w-]/g, '')}`);
if (fs.existsSync(mark)) process.exit(0); fs.writeFileSync(mark, '');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: words } }));

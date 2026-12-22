#!/usr/bin/env node
// The control of the review at the end: the same words without anything of the repository in them. Once a session, when it changed something besides documents.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { spawnSync } from 'node:child_process';
let raw = ''; for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw || '{}'); if (input.stop_hook_active) process.exit(0);
const st = spawnSync('git', ['-C', input.cwd, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout ?? '';
if (!st.split('\n').some(l => l.length > 3 && !/\.(md|mdx|markdown|rst|adoc|txt)$/i.test(l))) process.exit(0);
const mark = path.join(os.tmpdir(), `generic-stop-${String(input.session_id).replace(/[^\w-]/g, '')}`);
if (fs.existsSync(mark)) process.exit(0); fs.writeFileSync(mark, '');
const text = ['Before you finish. Go over the change as a maintainer of this repository would:',
    '1. The request, sentence by sentence, against `git diff`: is anything missing, or done otherwise than asked?',
    '2. What has to follow the change: tests for the new behaviour; the documents, translations, changelogs and configuration that speak of what changed.',
    'Do what belongs to this change, and leave alone what does not. Say in a document only what the code now does. Then end with the summary of the whole change.'].join('\n');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: text } }));

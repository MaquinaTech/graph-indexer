#!/usr/bin/env node
/**
 * Code questions for real sessions in any of the five languages, answered by the language's judge (bench/judges), with no
 * tool's index taking part. Run for each repository of the arena by `arena.mjs questions`, in the sandbox.
 *
 *   uses       every place where a function or method is used, of a name that other declarations have too
 *   callers-2  the functions and methods that call one, directly or through one other
 *
 * Asked of functions and methods outside tests and examples, drawn with a seed, with no relative that a call may run in
 * their place (an override, an implementation of an interface), so that each question has one answer.
 */
import { KINDS, isAside, draw, reader, wordOf } from '../judges/common.mjs';

const WANT = 2, SEED = 33, USES = [4, 25], DIRECT = [2, 8], CALLERS = [5, 30];
// (methods the standard library calls through its own interfaces: which call runs them has no one answer)
const LIBRARY = /^(String|Error|Read|Write|Close|Flush|Len|Less|Swap|Scan|Value|ServeHTTP|Unwrap|(Unm|M)arshal\w+|toString|equals|hashCode|compareTo|compare|close|run|call|get|accept|apply|test)$/;

const [root, spec] = process.argv.slice(2), r = JSON.parse(spec);
const judge = await (await import(`../judges/${r.language}.mjs`)).openJudge(root, r.judge ?? {});
const declared = (await judge.declared()).filter(d => judge.files.has(d.path)), functions = declared.filter(d => KINDS.function.includes(d.kind));
const linesOf = reader(root), namesakes = Map.groupBy(declared, d => d.name), byFile = Map.groupBy(functions, d => d.path);
const key = (d) => `${d.path}:${d.line}`, split = (x) => { const i = x.lastIndexOf(':'); return [x.slice(0, i), Number(x.slice(i + 1))]; };
const within = (x) => { const [f, l] = split(x); return (byFile.get(f) ?? []).filter(d => d.start <= l && l <= d.end).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0]; };

const memo = new Map();
/** The uses of a declaration, or null when a call may run another in its place. */
async function usesOf(d) {
    if (!memo.has(key(d))) {
        const [a] = await judge.answers([d]).catch(() => [null]); // (one the judge cannot answer is not asked)
        const alone = a && [a.exact, a.rename].every(other => !other || (other.size === a.uses.size && [...other].every(x => a.uses.has(x))));
        memo.set(key(d), alone && !/\b(override|@Override)\b/.test((linesOf(d.path)[d.line - 2] ?? '') + linesOf(d.path)[d.line - 1]) ? [...a.uses].sort() : null);
    }
    return memo.get(key(d));
}
const isCall = (x, d) => { const [f, l] = split(x), text = linesOf(f)[l - 1] ?? ''; return new RegExp(`${wordOf(d.name).source}\\s*(?:<[^()]*>|::<[^()]*>|\\[[^()]*\\])?\\s*\\(`).test(text); };
const silentOf = (d) => [...judge.files].flatMap(f => linesOf(f).flatMap((l, i) => wordOf(d.name).test(l) && (judge.silent(d.name, f, i + 1) || judge.skips(f, i + 1)) ? [`${f}:${i + 1}`] : []));

const pool = draw(functions.filter(d => d.name.length > 3 && !/^__\w+__$/.test(d.name) && !LIBRARY.test(d.name) && !isAside(d)), Infinity, SEED), out = [], taken = new Set();
const base = { family: 'qa', repo: r.name, base: r.commit };
const kindOf = (d) => d.qname.includes('.') ? 'method' : 'function', title = (d) => `the ${kindOf(d)} \`${d.qname}\` (declared in \`${d.path}\`, line ${d.line})`;

for (const d of pool) {
    if (out.length >= WANT) break;
    if (namesakes.get(d.name).length < 2 || taken.has(d.name)) continue;
    const uses = await usesOf(d);
    if (!uses || uses.length < USES[0] || uses.length > USES[1] || new Set(uses.map(x => split(x)[0])).size < 2) continue;
    taken.add(d.name);
    // (where the judge cannot say, or the line declares one of the same name: neither required nor counted against)
    const free = [...new Set([...silentOf(d), ...namesakes.get(d.name).map(key)])].filter(x => !uses.includes(x) && !x.startsWith('..')); // (nor a file cgo generates outside the repository)
    out.push({
        id: `qa-arena-${r.name}-uses-${out.length + 1}`, kind: 'uses', ...base,
        statement: `Find every place in this repository where ${title(d)} is used: called, or passed or assigned as a value, in tests too. Leave out its own declaration and the lines that only import or export it. Other declarations share the name \`${d.name}\`; what uses those must not be listed.`,
        answerFormat: 'One use per line as `path:LINE`, where path is relative to the repository root and LINE is the line containing the name. Nothing else.',
        gold: { type: 'lines', tolerance: 1, items: [...uses.map(x => ({ path: split(x)[0], line: split(x)[1] })), ...free.map(x => ({ path: split(x)[0], line: split(x)[1], optional: true }))] },
        meta: { target: d.qname, path: d.path, line: d.line, sameName: namesakes.get(d.name).length - 1 },
    });
}
const n = out.length;
for (const d of pool) {
    if (out.length - n >= WANT) break;
    if (taken.has(d.name)) continue;
    const uses = await usesOf(d);
    if (!uses || uses.length < DIRECT[0] || uses.length > 20) continue;
    const found = new Map(); // key → { d, level, sure }
    const add = (c, level, sure) => { const had = found.get(key(c)); if (key(c) !== key(d) && !had) found.set(key(c), { d: c, level, sure }); else if (had && sure) had.sure = true; };
    let whole = true;
    for (const x of uses) { const c = within(x); if (c) add(c, 1, isCall(x, d)); else if (isCall(x, d)) whole = false; } // (a call in no function: nothing to list for it)
    const direct = [...found.values()];
    if (!whole || direct.filter(c => c.sure).length < DIRECT[0] || direct.length > DIRECT[1]) continue;
    for (const c of direct) {
        const next = await usesOf(c.d);
        if (!next || next.length > 60) { whole = false; break; }
        for (const x of next) { const e = within(x); if (e) add(e, 2, c.sure && isCall(x, c.d)); }
    }
    const sure = [...found.values()].filter(c => c.sure), second = sure.filter(c => c.level === 2).length;
    if (!whole || second < 2 || sure.length < CALLERS[0] || found.size > CALLERS[1]) continue;
    taken.add(d.name);
    found.set(key(d), { d, level: 0, sure: false }); // (one that calls itself, or a caller of its own: neither required nor counted against)
    out.push({
        id: `qa-arena-${r.name}-callers-${out.length - n + 1}`, kind: 'callers-2', ...base,
        statement: `I plan to change the behaviour of ${title(d)}. List every function or method of this repository that calls it directly, plus every function or method that calls one of those direct callers (two levels in all), tests included. A call inside an anonymous function counts for the named function or method around it.`,
        answerFormat: 'One function or method per line as `path:LINE`, where LINE is the line on which that function or method is declared. Nothing else.',
        gold: { type: 'spans', items: [...found.values()].sort((a, b) => a.level - b.level).map(c => ({ path: c.d.path, start: c.d.start, end: c.d.end, name: c.d.qname, level: c.level, ...(c.sure ? {} : { optional: true }) })) },
        meta: { target: d.qname, path: d.path, line: d.line, direct: direct.length, total: sure.length },
    });
}
judge.close();
process.stdout.write(JSON.stringify(out), () => process.exit(0));

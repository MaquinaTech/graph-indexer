/**
 * The questions of a repository and their right answers, by the judge of its language (bench/judges). Run by `arena.mjs truth`
 * in the sandbox, since a judge may run what a repository brings to be built (cargo's build scripts and macros).
 *
 *   node bench/arena/truth.mjs ROOT '{"name":"…","language":"go","judge":{…}}' > truth.json
 */
import { KINDS, isAside, draw, reader, wordOf } from '../judges/common.mjs';

/** How many questions of each kind a repository gives, and the seed they are drawn with. */
const DRAWN = { callable: { kinds: [...KINDS.function, ...KINDS.type], n: 150 }, value: { kinds: KINDS.value, n: 75 } }, SEED = 20261223;

const [root, spec] = process.argv.slice(2), r = JSON.parse(spec);
const judge = await (await import(`../judges/${r.language}.mjs`)).openJudge(root, r.judge ?? {});
const declared = (await judge.declared()).filter(d => judge.files.has(d.path));
const questions = [];
for (const [group, { kinds, n }] of Object.entries(DRAWN)) {
    // (a name of one or two letters, or one the language calls by itself, is not looked up by name)
    const pool = draw(declared.filter(d => kinds.includes(d.kind) && d.name.length > 2 && !/^__\w+__$/.test(d.name) && !isAside(d)), Infinity, SEED), mine = [];
    // the judge may have no answer for one: the next drawn takes its place
    for (let i = 0; i < pool.length && mine.length < n; i += 25) {
        const some = pool.slice(i, i + 25), answers = await judge.answers(some);
        some.forEach((d, k) => { if (answers[k] && mine.length < n) mine.push({ path: d.path, line: d.line, col: d.col, name: d.name, qname: d.qname, kind: d.kind, group, uses: [...answers[k].uses].sort(), aside: [...answers[k].aside ?? []] }); });
    }
    questions.push(...mine);
}

// what nobody is scored on, and the functions of each file (for the tools that name a function and not a line)
const linesOf = reader(root), skip = {}, functions = {};
for (const f of judge.files) {
    const out = [];
    for (let l = 1; l <= linesOf(f).length; l++) if (judge.skips(f, l)) { if (out.at(-1)?.[1] === l - 1) out.at(-1)[1] = l; else out.push([l, l]); }
    if (out.length) skip[f] = out;
}
for (const d of declared) if (KINDS.function.includes(d.kind)) (functions[d.path] ??= []).push([d.start, d.end]);
const namesakes = Map.groupBy(declared, d => d.name);
for (const q of questions) {
    // (the line that declares a member it overrides or implements, or a type that implements it, is no use of it, and a tool that lists it has not said that it is one;
    // a call through a type of a library that the method implements may run it, and nobody can say that it does)
    const word = wordOf(q.name), silent = [...q.aside, ...namesakes.get(q.name).map(d => `${d.path}:${d.line}`)].concat([...judge.files].flatMap(f => linesOf(f).flatMap((l, i) => word.test(l) && judge.silent(q.name, f, i + 1) ? [`${f}:${i + 1}`] : [])));
    q.silent = [...new Set(silent)]; delete q.aside;
}
// (a judge that says nothing of a line without the name says so of any such line)
const byName = judge.silent('no such name', [...judge.files][0], 1);
judge.close();
process.stdout.write(JSON.stringify({ name: r.name, url: r.url, commit: r.commit, language: r.language, judge: judge.name, follows: judge.follows, byName, seed: SEED, declared: declared.length, files: [...judge.files].sort(), questions, skip, functions }), () => process.exit(0));

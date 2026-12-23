/**
 * graph-indexer's references against a language's judge (bench/judges): what the eval-graph scripts share.
 *
 * For a seeded random sample of what the judge says is declared outside tests, the lines find_references gives are compared
 * with the lines the judge gives, at (file, line) granularity and by file. Imports, the declaration itself and the lines the
 * judge says nothing about are left out on both sides. Scored on the same sample:
 *   - graph-indexer   its default answer, calls through a base type or an interface included;
 *   - gi (exact)      without those calls, where the judge follows the definition alone and counts them as wrong;
 *   - gi (>=likely)   without the uses it is least sure of;
 *   - name-only       every syntactic reference with that name, unresolved;
 *   - grep            every line that has the name as a word (what an agent does by default);
 *   - v2              graph-indexer 2.x, with --v2 DIR (bench/v2-client.mjs).
 * Other tools are measured by bench/arena.
 *
 *   --fixture NAME --fixture-dir DIR   the repository (test/fixtures by default)
 *   --scope a/,b/    draw only what is declared under these paths      --kinds a,b   …and is of these kinds
 *   --n 150 --seed 7                                                   --db-dir DIR  where the index is kept
 *   --sample FILE    freezes the sample (one `path:line:qname` per line): used if it exists, written if not, so that two
 *                    builds are scored on the same symbols
 *   --debug          prints the lines missed and the ones in excess    --json FILE   writes the figures
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodeIntel } from '../src/query/intel.mjs';
import { callTool } from '../src/mcp/tools.mjs';
import { v2Comparison, answerSizes } from './v2-client.mjs';
import { isAside, draw, reader, wordOf } from './judges/common.mjs';

const args = process.argv.slice(2);
export const opt = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
export const DEBUG = args.includes('--debug');

/** Grades the repository with `judge` = a module of bench/judges; returns what a script may go on to measure. */
export async function grade(judges, { fixture: usual, scope: within = '', kinds: asked, options = {} }) {
    const fixture = opt('--fixture', usual), scope = opt('--scope', within).split(',').filter(Boolean), kinds = new Set(opt('--kinds', asked).split(','));
    const root = fs.realpathSync(path.resolve(opt('--fixture-dir', path.join(path.dirname(fileURLToPath(import.meta.url)), '../test/fixtures')), fixture));
    const intel = new CodeIntel({ root, dbPath: path.join(opt('--db-dir', path.join(os.tmpdir(), 'graph-indexer-bench')), fixture + '.db') });
    await intel.open();
    const t0 = Date.now(), judge = await judges.openJudge(root, options);
    const declared = await judge.declared();
    console.log(`${judge.name}: ${judge.files.size} files, ${declared.length} declarations, ${Date.now() - t0} ms`);

    // ── sample ──
    const inIndex = (where, ...values) => intel.store.all(`SELECT s.id, s.name, s.qname, s.kind, s.name_line AS line, s.name_col AS col, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.name_line = ? ${where}`, ...values)[0];
    const file = opt('--sample');
    let sample = draw(declared.filter(d => kinds.has(d.kind) && d.name.length > 2 && !/^__\w+__$/.test(d.name) && !isAside(d) && (!scope.length || scope.some(p => d.path.startsWith(p)))), Number(opt('--n', 150)), Number(opt('--seed', 7)));
    if (file && fs.existsSync(file)) {
        const at = new Map(declared.map(d => [`${d.path}:${d.line}:${d.name}`, d])), keys = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        // (a sample may hold what only the index lists: a function inside a function)
        sample = keys.map(k => { const [, f, line, q] = /^(.*?):(\d+):(.*)$/.exec(k), name = q.slice(q.lastIndexOf('.') + 1); return at.get(`${f}:${line}:${name}`) ?? inIndex('AND s.qname = ?', f, Number(line), q); }).filter(Boolean);
        console.log(`sample from ${file}: ${sample.length} of ${keys.length} symbols found`);
    } else if (file) fs.writeFileSync(file, sample.map(d => `${d.path}:${d.line}:${d.qname}`).join('\n') + '\n');
    for (const d of sample) d.id ??= inIndex('AND s.name = ?', d.path, d.line, d.name)?.id;

    // ── what each system answers, as `path:line` ──
    const linesOf = reader(root);
    const counted = (d, f, line) => judge.files.has(f) && !(f === d.path && line === d.line) && !judge.skips(f, line) && !judge.silent(d.name, f, line);
    const kept = (d, rows) => new Set(rows.filter(r => counted(d, r.path, r.line)).map(r => `${r.path}:${r.line}`));
    // (a type that satisfies an interface without naming it is no use of it: the Go script scores those apart)
    const ours = (d, o) => d.id == null ? new Set() : kept(d, [...intel.references(d.id, o).groups.values()].flat().filter(x => x.kind !== 'import' && !(x.kind === 'inherit' && x.line === x.src_line && !wordOf(d.name).test(linesOf(x.path)[x.line - 1] ?? ''))));
    const systems = {
        'graph-indexer': (d) => ours(d, {}),
        ...(judge.follows === 'definition' ? { 'gi (exact)': (d) => ours(d, { family: false }) } : {}),
        'gi (>=likely)': (d) => ours(d, { minConf: 0.4, family: judge.follows === 'dispatch' }),
        'name-only': (d) => kept(d, intel.store.all('SELECT f.path, r.line FROM refs r JOIN files f ON f.id = r.file_id WHERE r.name = ?', d.name)),
        grep: (d) => { const word = wordOf(d.name); return kept(d, [...judge.files].flatMap(f => linesOf(f).flatMap((l, i) => word.test(l) ? [{ path: f, line: i + 1 }] : []))); },
    };
    const v2Root = opt('--v2') && path.resolve(opt('--v2').replace(/^~/, os.homedir()));
    const v2 = v2Root ? await v2Comparison({ v2Root, root, sample: sample.filter(d => d.id != null).map(d => ({ ...d, name_line: d.line })), intel, fileRe: new RegExp(`(${judges.extensions.map(e => '\\' + e).join('|')})$`), linesOf, reindex: args.includes('--v2-reindex'), callTool }) : null;
    if (v2) for (const [name, o] of [['v2', {}], ['v2 (high)', { highOnly: true }]]) systems[name] = (d) => kept(d, [...v2.refs({ ...d, name_line: d.line }, o)].map(x => ({ path: x.slice(0, x.lastIndexOf(':')), line: Number(x.slice(x.lastIndexOf(':') + 1)) })));

    // ── the comparison ──
    const answers = await judge.answers(sample), filesOf = (set) => new Set([...set].map(x => x.slice(0, x.lastIndexOf(':'))));
    const readings = { [judge.follows]: (a) => a.uses, ...(answers.some(a => a?.exact) ? { exact: (a) => a.exact } : {}), ...(answers.some(a => a?.rename) ? { rename: (a) => a.rename } : {}) };
    const tables = [...Object.entries(readings).map(([name, of]) => ({ name, of, by: (s) => s })), { name: `${judge.follows}, by file`, of: (a) => a.uses, by: filesOf }];
    const result = Object.fromEntries(tables.map(t => [t.name, Object.fromEntries(Object.keys(systems).map(k => [k, { tp: 0, fp: 0, fn: 0, p: 0, r: 0, whole: 0 }]))]));
    let n = 0, used = 0;
    const main = judge.follows === 'definition' ? 'gi (exact)' : 'graph-indexer';
    sample.forEach((d, i) => {
        const a = answers[i];
        if (!a) return;
        n++; if (a.uses.size) used++;
        for (const [name, of] of Object.entries(systems)) {
            const got = of(d);
            if (DEBUG && name === main) {
                const missed = [...a.uses].filter(x => !got.has(x)), extra = [...got].filter(x => !a.uses.has(x));
                if (missed.length || extra.length) console.log(`\n${d.qname} (${d.kind}) ${d.path}:${d.line}  gold=${a.uses.size} ours=${got.size}${d.id == null ? '  NOT IN THE INDEX' : ''}`);
                for (const [word, list] of [['MISS ', missed.slice(0, 6)], ['EXTRA', extra.slice(0, 4)]]) for (const x of list) { const k = x.lastIndexOf(':'); console.log(`   ${word} ${x}  ${linesOf(x.slice(0, k))[Number(x.slice(k + 1)) - 1]?.trim().slice(0, 110)}`); }
            }
            for (const t of tables) {
                const g = t.by(t.of(a)), h = t.by(got), r = result[t.name][name];
                let tp = 0; for (const x of h) if (g.has(x)) tp++;
                r.tp += tp; r.fp += h.size - tp; r.fn += g.size - tp;
                r.p += h.size ? tp / h.size : (g.size ? 0 : 1); r.r += g.size ? tp / g.size : 1;
                if (tp === g.size && tp === h.size) r.whole++;
            }
        }
    });
    console.log(`\n${fixture}${scope.length ? ` (${scope.join(', ')})` : ''}: ${n} symbols (${used} with a use), judge = ${judge.name}`);
    const MEANS = { dispatch: 'dispatch (the definition, and what a call through it, a base type or an interface may run)', definition: 'definition (what the judge binds to the definition itself)', exact: 'exact (uses of the definition itself)', rename: "rename (the editor's rename set, siblings that share a base included)" };
    for (const t of tables) {
        console.log(`\nreading: ${MEANS[t.name] ?? t.name}\nsystem          micro-P  micro-R  micro-F1 | macro-P  macro-R | exact-set`);
        for (const [name, r] of Object.entries(result[t.name])) {
            const P = r.tp / Math.max(1, r.tp + r.fp), R = r.tp / Math.max(1, r.tp + r.fn), f = { microP: P, microR: R, microF1: 2 * P * R / Math.max(1e-9, P + R), macroP: r.p / n, macroR: r.r / n, exactSet: r.whole / n };
            result[t.name][name] = f;
            const c = (x, w) => x.toFixed(3).padStart(w);
            console.log(`${name.padEnd(15)} ${c(f.microP, 7)}  ${c(f.microR, 7)}  ${c(f.microF1, 8)} | ${c(f.macroP, 7)}  ${c(f.macroR, 7)} | ${c(f.exactSet, 0)}`);
        }
    }
    return { fixture, scope, n, result, intel, judge, declared, answers: v2 ? answerSizes(v2.answers) : {}, linesOf };
}

/** Writes the figures (--json) and closes what `grade` opened. */
export function finish({ fixture, scope, n, result, answers, intel, judge }) {
    if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify({ fixture, scope, n, judge: judge.name, result, answers }, null, 2));
    judge.close();
    intel.close();
}

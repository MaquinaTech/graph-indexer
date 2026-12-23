#!/usr/bin/env node
/**
 * Reference accuracy for Go against the Go type checker (bench/judges/go.mjs); options and rows in bench/grade.mjs.
 *
 * A type that satisfies an interface names it nowhere: the types graph-indexer lists for each interface are scored apart,
 * against types.Implements.
 *
 *   node bench/eval-graph-go.mjs [--fixture gin] [--scope .] [--n 150] [--oracle ~/.gi-agentic/oracle-go]
 */
import * as go from './judges/go.mjs';
import { grade, finish, opt, DEBUG } from './grade.mjs';

const run = await grade(go, { fixture: 'gin', kinds: 'function,method,struct,interface,type', options: opt('--oracle') ? { oracle: opt('--oracle') } : {} });
const { intel, judge } = run;
const interfaces = run.declared.filter(d => d.kind === 'interface' && !/_test\.go$/.test(d.path) && (!run.scope.length || run.scope.some(p => d.path.startsWith(p))));
const f = { tp: 0, fp: 0, fn: 0 };
(await judge.answers(interfaces)).forEach((a, i) => {
    const d = interfaces[i], id = intel.store.all('SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.name_line = ? AND s.name = ?', d.path, d.line, d.name)[0]?.id;
    if (!a) return;
    const got = new Set(id == null ? [] : [...intel.references(id).groups.values()].flat().filter(x => x.kind === 'inherit' && x.line === x.src_line && judge.files.has(x.path)).map(x => `${x.path}:${x.line}`));
    for (const x of got) if (a.impls.has(x)) f.tp++; else { f.fp++; if (DEBUG) console.log(`   IMPL EXTRA ${d.qname} ← ${x}`); }
    for (const x of a.impls) if (!got.has(x)) { f.fn++; if (DEBUG) console.log(`   IMPL MISS ${d.qname} ← ${x}`); }
});
const precision = f.tp / Math.max(1, f.tp + f.fp), recall = f.tp / Math.max(1, f.tp + f.fn);
console.log(`\nimplicit implementations (${interfaces.length} interfaces, judge = types.Implements): precision ${precision.toFixed(3)} (${f.tp}/${f.tp + f.fp}) · recall ${recall.toFixed(3)} (${f.tp}/${f.tp + f.fn})`);
run.result.implementations = { n: interfaces.length, precision, recall };
finish(run);

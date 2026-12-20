#!/usr/bin/env node
/**
 * Call-site census for Go against the Go type checker: what the index decided for every call
 * written `x.name(…)` in a module, next to what go/types binds `name` to (bench/oracle-go, mode
 * `calls`). eval-graph-go.mjs samples definitions and scores their reference lists; this one walks
 * every call, so it also measures what a reference list cannot show: how many calls the index
 * leaves undecided (a receiver whose type it does not know). An answer can only say "complete"
 * for a name with no undecided call.
 *
 * Each call is one of:
 *   bound      the index binds it to a definition of the repository   (right when it is the checker's)
 *   external   the index holds it as a call that leaves the repository (right when the checker's
 *              declaration is outside the module)
 *   undecided  the index keeps it with no target
 *   absent     the index has no call of that name on that line
 *
 *   node bench/eval-calls-go.mjs [--fixture gin] [--fixture-dir test/fixtures] [--oracle ~/.gi-agentic/oracle-go]
 *                                [--debug] [--json out.json]
 * Needs Go on PATH and the fixture's modules downloaded (go mod download).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CodeIntel } from '../src/query/intel.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const fixture = opt('--fixture', 'gin');
const root = path.resolve(opt('--fixture-dir', path.join(here, '../test/fixtures')).replace(/^~/, os.homedir()), fixture);
const oracleBin = opt('--oracle', path.join(os.homedir(), '.gi-agentic/oracle-go')).replace(/^~/, os.homedir());
const debug = args.includes('--debug');

const intel = new CodeIntel({ root, dbPath: path.join(opt('--db-dir', path.join(os.tmpdir(), 'graph-indexer-bench')), fixture + '.db') });
await intel.open();

const run = spawnSync(oracleBin, ['-dir', root, '-mode', 'calls'], { encoding: 'utf8', maxBuffer: 1 << 30 });
if (run.status !== 0) { console.error(run.stderr || `oracle failed (${run.status})`); process.exit(2); }
const oracle = JSON.parse(run.stdout);
const checked = new Set(oracle.files);

// the index's calls by file:line:name (a line may hold the same name twice: matched in column order)
const KINDS = "('call','new','type','value','read')";
const bound = intel.store.all(`SELECT f.path, r.line, r.col, r.name, r.kind, r.recv_type, r.dst_id, r.conf, d.name_line AS dline, d.start_line AS dstart, df.path AS dpath, d.qname AS dqname
    FROM refs r JOIN files f ON f.id = r.file_id LEFT JOIN symbols d ON d.id = r.dst_id LEFT JOIN files df ON df.id = d.file_id
    WHERE f.lang = 'go' AND r.kind IN ${KINDS} AND r.recv IS NOT NULL`);
const aside = intel.store.all(`SELECT f.path, r.line, r.col, r.name, r.kind, r.recv_type FROM refs_unbound r JOIN files f ON f.id = r.file_id
    WHERE f.lang = 'go' AND r.kind IN ${KINDS} AND r.recv IS NOT NULL`);
const at = new Map();
const put = (r, state) => {
    const k = `${r.path}:${r.line}:${r.name}`;
    (at.get(k) ?? at.set(k, []).get(k)).push({ ...r, state });
};
for (const r of bound) put(r, r.dst_id != null ? 'bound' : 'undecided');
for (const r of aside) put(r, 'external');
// a call is recorded as a call; the same name on the line read as a value is a weaker match
const rank = (r) => (r.kind === 'call' || r.kind === 'new' ? 0 : 1);
for (const list of at.values()) list.sort((a, b) => rank(a) - rank(b) || a.col - b.col);

const tally = () => ({ n: 0, right: 0, wrong: 0, wrongExact: 0, external: 0, undecided: 0, absent: 0 });
// how the index read the receiver of a call it left undecided
const shape = (d) => (!d ? 'no type read' : /^call:[\w$]+\./.test(d) ? 'result of pkg.F(…)' : d.startsWith('call:') ? 'result of a local call' : d.startsWith('cb:') || d.startsWith('arg:') ? 'callback / argument' : d.includes('#') ? 'member chain T#a#b' : d.includes('.') ? 'pkg.T' : 'a name (type or variable)');
const shapes = new Map();
const inRepo = tally(), outside = tally();
const byKind = {};
const undecidedNames = new Map(), samples = { wrongBound: [], falseExternal: [], boundOutside: [], undecided: [], absent: [] };
const keep = (list, c, extra = '') => { if (list.length < (debug ? 1e9 : 12)) list.push(`${c.path}:${c.line} ${c.recv ?? ''}.${c.name} [${c.kind}${c.iface ? ', interface' : ''}] → ${c.target || c.pkg || 'builtin'}${extra}`); };

for (const c of oracle.calls) {
    if (!checked.has(c.path) || c.kind === 'unknown' || c.kind === 'type') continue;
    const list = at.get(`${c.path}:${c.line}:${c.name}`);
    const got = list?.shift() ?? null;
    const t = c.target ? inRepo : outside;
    const bk = (byKind[c.kind + (c.iface ? '/interface' : '')] ??= { in: tally(), out: tally() })[c.target ? 'in' : 'out'];
    t.n++; bk.n++;
    const mark = (f) => { t[f]++; bk[f]++; };
    // a call that leaves the module and that the index does not keep is as good as one held as external
    if (!got) { if (c.target) { mark('absent'); keep(samples.absent, c); } else mark('right'); continue; }
    if (got.state === 'undecided') {
        mark('undecided');
        undecidedNames.set(c.name, (undecidedNames.get(c.name) ?? 0) + 1);
        const sh = shape(got.recv_type) + (c.target ? ' · declared in the module' : ' · declared outside');
        shapes.set(sh, (shapes.get(sh) ?? 0) + 1);
        keep(samples.undecided, c, `   (receiver as the index reads it: ${got.recv_type ?? 'none'})`);
        continue;
    }
    if (c.target) {
        if (got.state === 'external') { mark('external'); keep(samples.falseExternal, c, `   (${got.recv_type ?? 'none'})`); continue; }
        const [tp, tl] = [c.target.slice(0, c.target.lastIndexOf(':')), Number(c.target.slice(c.target.lastIndexOf(':') + 1))];
        const same = got.dpath === tp && (got.dline === tl || got.dstart === tl);
        if (same) mark('right'); else { mark('wrong'); if (got.conf >= 0.9) mark('wrongExact'); keep(samples.wrongBound, c, `   index: ${got.dqname} ${got.dpath}:${got.dline} (conf ${got.conf})`); }
    } else if (got.state === 'external') mark('right');
    else { mark('wrong'); if (got.conf >= 0.9) mark('wrongExact'); keep(samples.boundOutside, c, `   index: ${got.dqname} ${got.dpath}:${got.dline} (conf ${got.conf})`); }
}

const pct = (a, b) => (b ? (100 * a / b).toFixed(1) + '%' : '–');
const row = (label, t, extName) => `${label.padEnd(34)} ${String(t.n).padStart(6)}  right ${pct(t.right, t.n).padStart(6)}  wrong ${pct(t.wrong, t.n).padStart(5)} (as exact ${pct(t.wrongExact, t.n).padStart(5)})  ${extName} ${pct(t.external, t.n).padStart(5)}  undecided ${pct(t.undecided, t.n).padStart(5)}  absent ${pct(t.absent, t.n).padStart(5)}`;
const all = inRepo.n + outside.n;
const decided = inRepo.right + outside.right;
console.log(`\n${fixture}: ${all} calls written x.name(…) in ${checked.size} type-checked files, oracle = go/types\n`);
console.log(row('declared in the module', inRepo, 'held as external'));
console.log(row('declared outside it', outside, '–               '));
console.log(`\ndecided and right ${pct(decided, all)} · wrong ${pct(inRepo.wrong + outside.wrong + inRepo.external, all)} · undecided ${pct(inRepo.undecided + outside.undecided, all)} · absent ${pct(inRepo.absent + outside.absent, all)}`);

// what an answer can promise: a method name with no undecided call anywhere has a complete list
const methods = intel.store.all("SELECT DISTINCT s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.lang = 'go' AND s.kind = 'method'").map(r => r.name);
const open = methods.filter(n => undecidedNames.has(n)).length;
console.log(`method names of the module with no undecided call of that name: ${methods.length - open}/${methods.length} (${pct(methods.length - open, methods.length)})`);
console.log('\nundecided calls, by how the index read the receiver:');
for (const [k, v] of [...shapes].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
console.log('\nby kind (in the module / outside):');
for (const [k, v] of Object.entries(byKind).sort()) console.log(`  ${row(k + ' · in', v.in, 'ext')}\n  ${row(k + ' · out', v.out, 'ext')}`);
for (const [title, list] of [['bound to another definition than the checker\'s', samples.wrongBound], ['held as external, declared in the module', samples.falseExternal],
    ['bound in the module, declared outside', samples.boundOutside], ['undecided', samples.undecided], ['absent', samples.absent]]) {
    if (!list.length) continue;
    console.log(`\n${title}:`);
    for (const l of list) console.log('  ' + l);
}
const result = { fixture, calls: all, inRepo, outside, shapes: Object.fromEntries(shapes), decidedRight: decided / all, undecided: (inRepo.undecided + outside.undecided) / all, methodNames: methods.length, methodNamesOpen: open };
if (opt('--json', null)) fs.writeFileSync(opt('--json'), JSON.stringify(result, null, 2));
await intel.close?.();

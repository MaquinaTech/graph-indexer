/**
 * View models: plain JSON built from the same query code the tools use (never by parsing tool text),
 * shown by the renderers in this folder (Mermaid, the HTML page). Every string in a model is raw
 * repository data (file names, symbol names, code text): renderers escape it for their own medium.
 *
 *   revealModel   a definition, every whole-word text match of its name, and the references the
 *                 index binds to it: what grep gives, versus what the index knows
 *   rippleModel   what changing a symbol (or files, or the working-tree diff) reaches
 *   checkModel    what `check_changes` finds in the working tree
 *   atlasModel    directories and files with aggregated call edges, bounded in size
 */
import { pickSymbol, BLIND_LOOKED } from '../mcp/tools.mjs';
import { textSearch } from '../query/textsearch.mjs';
import { checkChanges } from '../query/check.mjs';
import { confidenceLabel } from '../index/resolver.mjs';
import { safeText } from '../util/safe-text.mjs';
import { completeNote, impactRisk } from '../mcp/render.mjs';

export const MODEL_VERSION = 1;

/** The reference kinds `call_graph` follows (the text tool's own). */
const CALL_KINDS = ['call', 'new', 'value', 'decorator'];
/** How many dependents the analysis follows: the text tool's limit. `maxNodes` is only what is drawn of them. */
const ANALYSIS_NODES = 400;

/** Every string of a model is repository data: control and bidi characters are written as visible escapes (in place). */
function clean(v) {
    if (typeof v === 'string') return safeText(v);
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const x = v[i]; if (typeof x === 'string' || (x && typeof x === 'object')) v[i] = clean(x); } return v; }
    if (v && typeof v === 'object') { for (const k of Object.keys(v)) { const x = v[k]; if (typeof x === 'string' || (x && typeof x === 'object')) v[k] = clean(x); } return v; }
    return v;
}

const CALLABLE = new Set(['function', 'method', 'constructor']);
const CALLABLE_OR_TYPE = new Set([...CALLABLE, 'class', 'struct', 'interface', 'trait', 'enum', 'type', 'object', 'impl']);
const clipText = (t, n = 160) => { const s = String(t ?? '').replace(/\t/g, '  ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const symInfo = (s) => ({ id: s.id, name: s.name, qname: s.qname, kind: s.kind, path: s.path, line: s.start_line, endLine: s.end_line, lang: s.lang, test: !!s.is_test, sig: clipText(s.sig, 200) });

// ── reveal ──────────────────────────────────────────────────────────────────────

/**
 * The grep-versus-graph contrast for one definition.
 * `cat` of a match: def (the definition), ref (bound to this definition), missed (same-name call on a
 * receiver of unknown type in a file that plausibly uses it), other (bound to another definition of
 * that name), unbound (a call the index could not bind, not plausible), external (a call the index
 * proved is to a library or a builtin), text (comment, string, docs).
 * `maxKeep` caps the points drawn for what the index binds or might have missed (the definition always stays);
 * what is left out is counted in `omittedMatches`.
 * @returns {Promise<object|null>} null when no definition matches
 */
export async function revealModel(intel, target, { maxMatches = 1200, maxKeep = null, maxMissed = 200, grep: runGrep = true, kinds = null, path: under = null, includeTests = true, limit = null } = {}) {
    const found = pickSymbol(intel, target);
    if (!found.length) return null;
    const s = found[0];
    const all = intel.references(s.id, { kinds, includeTests });
    const inPath = (p) => !under || p === under || p.startsWith(under.endsWith('/') ? under : under + '/') || p.startsWith(under);
    const refs = [];
    for (const [file, rows] of all.groups) if (inPath(file)) for (const r of rows) refs.push({ path: file, line: r.line, kind: r.kind, conf: Number(Number(r.conf).toFixed(2)), confidence: r.confidence, encl: r.src_qname ?? null, via: r.via ?? null, test: !!r.is_test, recv: r.recv ?? null });
    const refKey = new Map(refs.map(r => [`${r.path}:${r.line}`, r]));
    // several uses on one line are one point: it says how many
    const usesAt = new Map();
    for (const r of refs) { const k = `${r.path}:${r.line}`; usesAt.set(k, (usesAt.get(k) ?? 0) + 1); }
    const missedRows = (all.unbound?.plausible ?? []).filter(r => inPath(r.path));
    // the references drawn: all of them, or the first `limit` (production code first, as the text answer lists them)
    const drawnRefs = new Set(limit ? refs.slice(0, limit).map(r => `${r.path}:${r.line}`) : refs.map(r => `${r.path}:${r.line}`));
    const missedKey = new Set(missedRows.map(r => `${r.path}:${r.line}`));

    // the text search reads every file: on a very large repository the caller may skip it (the model says so)
    const g = runGrep ? await textSearch(intel, { word: s.name, limit: 1, ...(under ? { path: under } : {}) }) : { error: 'skipped' };
    let grepAll = g.error ? [] : g.all;
    if (!includeTests) grepAll = grepAll.filter(m => !m.isTest);
    const filtered = !includeTests && !g.error && g.total <= g.annotated;   // the test lines are out of the count too
    let grepLines = g.error ? 0 : filtered ? grepAll.length : g.total;
    let grepFiles = g.error ? 0 : filtered ? new Set(grepAll.map(m => m.path)).size : g.files;
    // the definition is always a match of its own name, whatever the search made of the name's characters
    if (!g.error && inPath(s.path) && (includeTests || !s.is_test) && !grepAll.some(m => m.path === s.path && m.line === s.name_line)) {
        if (!grepAll.some(m => m.path === s.path)) grepFiles++;
        grepLines++;
        grepAll = [{ path: s.path, line: s.name_line, text: intel.fileLines(s.path)?.[s.name_line - 1] ?? s.name, what: 'def', target: s.qname, isTest: !!s.is_test }, ...grepAll];
    }
    const grep = { lines: grepLines, files: grepFiles, truncated: !g.error && g.total > g.annotated, ...(runGrep ? {} : { skipped: true }) };
    const seen = new Set();
    const matches = [];
    let cutRefs = 0;
    for (const m of grepAll) {
        const key = `${m.path}:${m.line}`;
        let cat;
        if (m.path === s.path && m.line === s.name_line) cat = 'def';
        else if (refKey.has(key)) cat = 'ref';
        else if (missedKey.has(key)) cat = 'missed';
        else if (m.what === 'def') cat = 'def2';
        else if (m.what === 'ref') cat = 'other';
        else if (m.what === 'unbound') cat = 'unbound';
        else if (m.what === 'external') cat = 'external';
        else cat = 'text';
        const r = refKey.get(key);
        seen.add(key);
        if (cat === 'ref' && !drawnRefs.has(key)) { cutRefs++; continue; }
        matches.push({ path: m.path, line: m.line, text: clipText(m.text), cat, encl: m.encl ?? null, target: cat === 'other' || cat === 'def2' ? (m.target ?? null) : null,
            ...(r ? { kind: r.kind, conf: r.conf, confidence: r.confidence, ...(usesAt.get(key) > 1 ? { n: usesAt.get(key) } : {}) } : {}), ...(m.isTest ? { test: true } : {}) });
    }
    // bound references the text search did not show (a different spelling, a re-export, an overload)
    for (const r of refs) {
        const key = `${r.path}:${r.line}`;
        if (seen.has(key)) continue;
        if (!drawnRefs.has(key)) { cutRefs++; continue; }
        const lines = intel.fileLines(r.path);
        matches.push({ path: r.path, line: r.line, text: clipText(lines?.[r.line - 1]), cat: 'ref', encl: r.encl, kind: r.kind, conf: r.conf, confidence: r.confidence, ...(usesAt.get(key) > 1 ? { n: usesAt.get(key) } : {}), ...(r.test ? { test: true } : {}), grepMiss: true });
    }
    // bound to a different definition elsewhere? Keep the points that tell the story: all the certain
    // ones, then the rest sampled evenly up to the cap
    const order = { def: 0, ref: 1, missed: 2, def2: 3, other: 4, unbound: 5, external: 6, text: 7 };
    const KEPT = new Set(['def', 'ref', 'missed', 'def2']);
    let keep = matches.filter(m => KEPT.has(m.cat));
    const rest = matches.filter(m => !KEPT.has(m.cat));
    // a cap on what is sent: the definition, then uses, then the possibly missed, then the other definitions
    if (maxKeep && keep.length > maxKeep) keep = keep.map((m, i) => [m, i]).sort((a, b) => order[a[0].cat] - order[b[0].cat] || a[1] - b[1]).slice(0, Math.max(1, maxKeep)).map(x => x[0]);
    const room = Math.max(0, maxMatches - keep.length);
    const step = rest.length > room && room ? rest.length / room : 1;
    const sample = [];
    if (room) for (let i = 0; i < rest.length && sample.length < room; i += step) sample.push(rest[Math.floor(i)]);
    const shown = keep.concat(sample).sort((a, b) => order[a.cat] - order[b.cat] || a.path.localeCompare(b.path) || a.line - b.line);

    // by the word the text answer gives each use (a call through a parent type is "high" though the index stored it as exact)
    const counts = { ref: 0, exact: 0, high: 0, uncertain: 0 };
    for (const r of refs) { counts.ref++; if (r.confidence === 'exact') counts.exact++; else if (r.confidence === 'high') counts.high++; else counts.uncertain++; }
    const drawnUses = shown.filter(m => m.cat === 'ref').reduce((n, m) => n + (m.n ?? 1), 0);
    const owner = found.slice(1, 9).map(m => ({ qname: m.qname, path: m.path, line: m.start_line, kind: m.kind, refs: intel.store.get('SELECT COUNT(*) AS n FROM refs WHERE dst_id = ?', m.id)?.n ?? 0 }));
    const gaps = intel.filesWithParseErrors(s.name, { lang: s.lang, max: 20 });
    const complete = CALLABLE.has(s.kind) && (!kinds || kinds.includes('call')) && all.total > 0 && !all.unbound?.total;
    const outside = complete ? intel.outsideNamed(s, all, { includeTests }) : null;
    return clean({
        type: 'reveal', v: MODEL_VERSION,
        symbol: symInfo(s),
        grep,
        graph: { refs: refs.length, drawn: drawnUses, files: new Set(refs.map(r => r.path)).size, ...counts,
            // the tool's own condition and wording
            complete: complete ? completeNote(s.name, { gaps: gaps.length, includeTests, elsewhere: !!all.elsewhere?.length, outside: outside.n, near: outside.near }) : null },
        matches: shown,
        omittedMatches: Math.max(0, matches.length - shown.length) + cutRefs,
        possiblyMissed: { total: all.unbound?.total ?? 0, plausible: missedRows.length, types: all.unbound?.typeNames ?? [],
            sites: missedRows.slice(0, maxMissed).map(r => ({ path: r.path, line: r.line, recv: r.recv ?? null })) },
        otherDefinitions: { total: found.length - 1, items: owner },
        elsewhere: (all.elsewhere ?? []).map(e => ({ qname: e.qname, path: e.path, n: e.n })),
        notFullyParsed: gaps.map(x => ({ path: x.path, line: x.line })),
    });
}

// ── ripple ──────────────────────────────────────────────────────────────────────

/**
 * What changing symbols reaches, by distance: callers level by level, overrides, subclasses that
 * inherit the change, the tests that cover it (as `change_impact` computes them).
 * `target` is a symbol name; or pass `{ symbols, files, diff }` for several seeds.
 * @returns {object|null} null when nothing matches
 */
export function rippleModel(intel, target, depth = 3, { symbols = null, files = [], diff = false, base = 'HEAD', maxNodes = 300, includeTests = true, kinds = null } = {}) {
    const names = symbols ?? (target ? [target] : []);
    const seeds = new Set(), labels = [], seedFiles = new Set(files);
    const roots = [], notFound = [];
    if (diff) {
        const d = intel.diffSeeds(base);
        if (d.error) return { type: 'ripple', v: MODEL_VERSION, error: d.error };
        for (const id of d.seeds) seeds.add(id);
        for (const f of d.files) seedFiles.add(f);
        labels.push(`uncommitted changes (${d.files.length} files)`);
    }
    for (const t of names) {
        const m = pickSymbol(intel, t);
        if (!m.length) { notFound.push(t); continue; }
        seeds.add(m[0].id); seedFiles.add(m[0].path); labels.push(m[0].qname);
    }
    for (const f of files) {
        const rows = intel.store.all(`SELECT s.id FROM symbols s JOIN files fl ON fl.id = s.file_id WHERE fl.path = ? AND (s.parent_id IS NULL OR s.kind IN ('method','function'))`, f.replace(/^\.\//, ''));
        for (const r of rows) seeds.add(r.id);
        labels.push(f);
    }
    if (!seeds.size) return null;
    const { nodes, fileLevel, truncated, overflow } = intel.dependents([...seeds], { depth, maxNodes: ANALYSIS_NODES, ...(kinds ? { kinds } : {}) });
    for (const id of seeds) { const s = intel.sym(id); if (s) roots.push(symInfo(s)); }
    const single = seeds.size === 1 ? roots[0] : null;
    const levels = new Map(), overrides = [], testsByFile = new Map();
    const addTest = (file, what) => { const a = testsByFile.get(file) ?? testsByFile.set(file, []).get(file); if (!a.includes(what)) a.push(what); };
    const list = [];
    const affectedFiles = new Set();
    for (const [id, info] of nodes) {
        const s = intel.sym(id);
        if (!s) continue;
        affectedFiles.add(s.path);
        const n = { id, name: s.name, qname: s.qname, kind: s.kind, path: s.path, line: s.start_line, conf: Number(info.conf.toFixed(2)), confidence: confidenceLabel(info.conf), depth: info.depth, via: seeds.has(info.via) ? null : info.via, test: !!s.is_test, sites: (info.sites ?? []).slice(0, 5).map(x => (typeof x === 'object' ? { path: x.path, line: x.line } : x)) };
        if (s.is_test) { addTest(s.path, s.name); n.test = true; }
        if (info.kind === 'override') { n.override = true; overrides.push(n); } else (levels.get(info.depth) ?? levels.set(info.depth, []).get(info.depth)).push(n);
        list.push(n);
    }
    const modules = [];
    for (const [file, info] of fileLevel) {
        const isTest = !!intel.store.get('SELECT is_test FROM files WHERE path = ?', file)?.is_test;
        if (isTest) addTest(file, '(module level)');
        else modules.push({ path: file, line: info.sites[0], conf: Number(info.conf.toFixed(2)), depth: info.depth });
    }
    const inheritors = new Map();
    for (const id of seeds) { const h = intel.inheritance(id); for (const x of [...h.inherit, ...h.extend]) inheritors.set(x.id, x); }
    for (const t of intel.conventionTests([...seedFiles])) if (!testsByFile.has(t)) testsByFile.set(t, ['(by naming convention)']);
    for (const x of inheritors.values()) if (x.is_test) { addTest(x.path, x.name); inheritors.delete(x.id); }
    const blind = [];
    let blindSpots = 0;   // as the text tool counts them (it also lists fields and attributes)
    for (const id of [...seeds].slice(0, BLIND_LOOKED)) {
        const s = intel.sym(id);
        if (!s) continue;
        if (s.kind === 'field' || s.kind === 'property') blindSpots++;
        const u = intel.unboundFor(id);
        if (u.plausible.length) blindSpots++;
        if (u.plausible.length) blind.push({ kind: 'possibly-missed', qname: s.qname, n: u.plausible.length, sites: u.plausible.slice(0, 8).map(r => ({ path: r.path, line: r.line, recv: r.recv ?? null })) });
        const sm = intel.stringMentions(id);
        if (sm.length) blindSpots++;
        if (sm.length) blind.push({ kind: 'string', qname: s.qname, n: sm.length, sites: sm.slice(0, 6).map(m => ({ path: m.path, line: m.line })) });
    }
    if (seeds.size > BLIND_LOOKED) blind.push({ kind: 'unlooked', qname: `not looked for in ${seeds.size - BLIND_LOOKED} more definitions`, n: seeds.size - BLIND_LOOKED, sites: [] });
    const tests = includeTests ? [...testsByFile].map(([path, names]) => ({ path, names: names.slice(0, 6) })) : [];
    const total = list.filter(n => !n.test).length + inheritors.size + modules.length;
    const exported = [...seeds].map(id => intel.sym(id)).filter(x => x && x.exported && !x.is_test).length;
    const risk = impactRisk({ total, files: affectedFiles.size, blind: blindSpots, exported });
    // what is drawn: the nearest and surest callers first; the rest is in the totals, and counted in `omitted`
    const callers = [...list.filter(n => !n.test)].sort((a, b) => a.depth - b.depth || b.conf - a.conf);
    const drawn = new Set(callers.slice(0, maxNodes).map(n => n.id));
    const inheritorList = [...inheritors.values()];
    return clean({
        type: 'ripple', v: MODEL_VERSION,
        label: labels.join(', '),
        symbol: single, roots, notFound,
        depth,
        levels: [...levels.keys()].sort((a, b) => a - b).map(d => ({ depth: d, nodes: levels.get(d).filter(n => !n.test && drawn.has(n.id)).sort((a, b) => b.conf - a.conf || a.path.localeCompare(b.path)) })),
        overrides: overrides.filter(n => !n.test && drawn.has(n.id)),
        inheritors: inheritorList.slice(0, 40).map(x => ({ qname: x.qname, path: x.path, line: x.start_line, kind: x.kind })),
        testCallers: (includeTests ? list.filter(n => n.test).slice(0, 60) : []).map(n => ({ id: n.id, qname: n.qname, path: n.path, line: n.line, depth: n.depth, via: n.via, conf: n.conf })),
        moduleUses: modules.slice(0, 60),
        tests: tests.slice(0, 60),
        testsTotal: tests.length,
        blind,
        truncated: !!truncated, overflow: overflow ?? 0,
        affected: total,
        omitted: { nodes: Math.max(0, callers.length - maxNodes), inheritors: Math.max(0, inheritorList.length - 40), modules: Math.max(0, modules.length - 60) },
        risk: risk.level, riskText: risk.text,
        totals: { callers: list.filter(n => !n.test && !n.override).length, overrides: overrides.length, inheritors: inheritors.size, modules: modules.length, tests: tests.length },
    });
}

// ── check ───────────────────────────────────────────────────────────────────────

/**
 * What `check_changes` finds in the working tree, as a flat list: `error` entries are breaks the index
 * can see, `review` entries are places to look at, `maybe` entries are guesses the index flags as such.
 */
export async function checkModel(intel, { base = 'HEAD', files = null, maxItems = 80, byName = false, complete = false } = {}) {
    const r = await checkChanges(intel, { base, files: files?.length ? files : null, byName, complete });
    if (r.error) return { type: 'check', v: MODEL_VERSION, error: r.error };
    const items = [];
    // the numbers are the report's own totals (as the text answer counts them): the report keeps only some uses of each, `items` only those
    const tally = { error: 0, review: 0, maybe: 0 };
    const count = (sev, n) => { tally[sev] += n; };
    const add = (sev, kind, title, path, line, text, extra = {}) => items.push({ sev, kind, title, path, line, text: clipText(text, 200), ...extra });
    count('error', r.syntax.length);
    for (const e of r.syntax) add('error', 'syntax', `syntax error${e.missing ? ` (missing ${e.missing})` : ''}`, e.path, e.line, e.text);
    for (const a of r.arity) count('error', a.sites.length);
    for (const a of r.arity) for (const x of a.sites) add('error', 'arity', a.newCall ? `call does not fit ${a.target}` : `call no longer fits ${a.target} (now ${a.is}, was ${a.was})`, x.path, x.line, x.text ?? '', { target: a.target, in: x.src_qname ?? null });
    for (const m of r.imports ?? []) count('error', m.total);
    for (const m of r.imports ?? []) for (const x of m.sites) add('error', 'import', `${m.path} was ${m.movedTo ? `moved to ${m.movedTo}` : 'deleted'} but is still imported`, x.path, x.line, x.text || x.source);
    for (const m of r.removed) {
        count('error', m.total + m.imports.length);
        for (const u of m.uses) add('error', 'removed', `${m.qname} was removed or renamed but is still used`, u.path, u.line, u.recv ? `${u.recv}.${m.name ?? m.qname.split('.').pop()}` : '', { target: m.qname, in: u.src_qname ?? null });
        for (const i of m.imports) add('error', 'removed', m.unexported ? `${m.qname} of ${m.path} is no longer exported but still imported` : `${m.qname} was removed or renamed but is still imported`, i.path, i.line, '', { target: m.qname });
    }
    for (const m of (r.maybeRemoved ?? [])) count('maybe', m.total);
    for (const m of (r.maybeRemoved ?? [])) for (const u of m.uses) add('maybe', 'maybe-removed', `${m.qname} was removed or renamed; this call may be to it (receiver type unknown)`, u.path, u.line, u.recv ? `${u.recv}.${m.qname.split('.').pop()}` : '', { target: m.qname });
    for (const u of r.loose ?? []) count('review', u.sites.length);
    for (const u of r.loose ?? []) for (const x of u.sites) add('review', 'loose', `${u.target} now declares ${u.is} parameters (was ${u.was})`, x.path, x.line, x.text ?? '', { target: u.target });
    for (const u of r.untouched) count('review', u.sites.length);
    for (const u of r.untouched) for (const x of u.sites) add('review', 'untouched', `${u.target} changed signature; caller in a file you did not modify`, x.path, x.line, x.text ?? '', { target: u.target, in: x.src_qname ?? null });
    for (const u of r.changed ?? []) count('review', u.total ?? u.sites.length);
    for (const u of r.changed ?? []) for (const x of u.sites) add('review', 'changed', `${u.target} changed its signature (same argument count)`, x.path, x.line, '', { target: u.target });
    for (const f of r.family ?? []) count('review', f.sites.length);
    for (const f of r.family ?? []) for (const x of f.sites) add('review', 'family', `${f.target} ${f.change === 'removed' ? 'was removed' : 'changed'}; the same method is declared here`, x.path, x.line, x.qname ?? '', { target: f.target });
    // what changed, for the page: the changed source files and the definitions the edits touch
    const d = intel.diffSeeds(base);
    const scope = (p) => !files?.length || files.some(x => p === x || p.startsWith(x.replace(/\/?$/, '/')));
    const changedFiles = (d.files ?? []).filter(p => scope(p) && intel.store.get('SELECT 1 AS x FROM files WHERE path = ?', p)).sort();
    const changedSyms = (d.seeds ?? []).map(id => intel.sym(id)).filter(s => s && changedFiles.includes(s.path) && CALLABLE_OR_TYPE.has(s.kind))
        .sort((a, b) => a.path.localeCompare(b.path) || a.start_line - b.start_line);
    return clean({
        type: 'check', v: MODEL_VERSION, base,
        changed: { files: changedFiles.slice(0, complete ? 200 : 60), filesTotal: changedFiles.length, symbols: changedSyms.slice(0, 60).map(s => ({ qname: s.qname, kind: s.kind, path: s.path, line: s.start_line })), symbolsTotal: changedSyms.length },
        testsTotal: r.tests.length,
        files: r.files, errors: tally.error, review: tally.review, maybe: tally.maybe,
        items: items.slice(0, maxItems), omitted: Math.max(0, tally.error + tally.review + tally.maybe - Math.min(items.length, maxItems)),
        tests: r.tests.slice(0, 40), cases: (r.cases ?? []).slice(0, 40).map(c => ({ path: c.path, cls: c.cls ?? null, name: c.name })), commands: (r.commands ?? []).slice(0, 4).map(c => clipText(c, 400)),
        notes: r.notes ?? [], unlooked: r.unlooked ?? [],
    });
}

// ── atlas ───────────────────────────────────────────────────────────────────────

/**
 * The repository as directories and files with aggregated reference edges between files, in a
 * compact array form. Bounded: the `maxNodes` files of highest degree are kept (with their edges),
 * edges are aggregated per file pair and the heaviest `maxEdges` kept; directories deeper than
 * `maxDirDepth` are folded into their parent.
 *
 *   dirs   [path, parent index (-1 = root), files, symbols]
 *   nodes  [file path, dir index, symbols, degree, flags (1 = test), lang index]
 *   edges  [node index, node index, weight (references), uncertain share 0..1 ×100]
 */
export function atlasModel(intel, { maxNodes = 20000, maxEdges = 40000, maxDirDepth = 6, maxDirs = 3000 } = {}) {
    const files = intel.store.all(`SELECT f.id, f.path, f.lang, f.is_test, (SELECT COUNT(*) FROM symbols s WHERE s.file_id = f.id) AS syms FROM files f`);
    const edgeRows = intel.store.all(`SELECT r.file_id AS a, d.file_id AS b, COUNT(*) AS n, SUM(CASE WHEN r.conf < 0.7 THEN 1 ELSE 0 END) AS u
        FROM refs r JOIN symbols d ON d.id = r.dst_id WHERE d.file_id != r.file_id AND r.kind IN ('call','new','inherit','type','value','decorator') GROUP BY r.file_id, d.file_id`);
    const degree = new Map();
    for (const e of edgeRows) { degree.set(e.a, (degree.get(e.a) ?? 0) + e.n); degree.set(e.b, (degree.get(e.b) ?? 0) + e.n); }
    // directories: kept up to maxDirDepth; if there are too many, the deepest are folded away
    const dirOf = (p) => { const parts = p.split('/'); parts.pop(); return parts.slice(0, maxDirDepth).join('/'); };
    const dirStats = new Map();
    const bump = (d, fileN, symN) => { const x = dirStats.get(d) ?? dirStats.set(d, { files: 0, syms: 0 }).get(d); x.files += fileN; x.syms += symN; };
    for (const f of files) {
        let d = dirOf(f.path);
        for (;;) { bump(d, 1, f.syms); if (!d) break; d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : ''; }
    }
    let keepDirs = [...dirStats.keys()];
    let limit = maxDirDepth;
    while (keepDirs.length > maxDirs && limit > 1) { limit--; keepDirs = keepDirs.filter(d => !d || d.split('/').length <= limit); }
    const dirList = keepDirs.sort((a, b) => (a ? a.split('/').length : 0) - (b ? b.split('/').length : 0) || a.localeCompare(b));
    const dirIndex = new Map(dirList.map((d, i) => [d, i]));
    const nearest = (d) => { while (d && !dirIndex.has(d)) d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : ''; return dirIndex.get(d); };
    const dirs = dirList.map(d => [d, d ? nearest(d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '') : -1, dirStats.get(d).files, dirStats.get(d).syms]);
    // nodes: the highest-degree files (ties: more symbols), plus none that touch nothing when there are many
    const ranked = files.slice().sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || b.syms - a.syms || a.path.localeCompare(b.path));
    const picked = ranked.slice(0, maxNodes);
    const langs = [...new Set(picked.map(f => f.lang))];
    const nodeIndex = new Map(picked.map((f, i) => [f.id, i]));
    const nodes = picked.map(f => [f.path, nearest(dirOf(f.path)), f.syms, degree.get(f.id) ?? 0, f.is_test ? 1 : 0, langs.indexOf(f.lang)]);
    const kept = edgeRows.filter(e => nodeIndex.has(e.a) && nodeIndex.has(e.b)).sort((x, y) => y.n - x.n || x.a - y.a || x.b - y.b);
    const edges = kept.slice(0, maxEdges).map(e => [nodeIndex.get(e.a), nodeIndex.get(e.b), e.n, Math.round(100 * e.u / e.n)]);
    const st = intel.stats();
    return clean({
        type: 'atlas', v: MODEL_VERSION,
        root: intel.root.split('/').pop(),
        stats: { files: st.files, symbols: st.symbols, refs: st.refs, resolved: st.resolved, exact: st.exact },
        langs, dirs, nodes, edges,
        omitted: { files: Math.max(0, files.length - picked.length), edges: Math.max(0, edgeRows.length - edges.length) },
    });
}

// ── helpers shared by the surfaces ──────────────────────────────────────────────

/** The view model for a tool call (what MCP Apps and the CLI formats show), or null for tools without one. */
export async function modelForTool(intel, name, args = {}, { compact = false } = {}) {
    switch (name) {
        // inside a chat the page is small and the answer should be quick: fewer points, and no text search of a huge repository
        case 'find_references': return revealModel(intel, args.symbol, {
            kinds: args.kind && args.kind !== 'all' ? [args.kind] : null, path: args.path || null, includeTests: args.include_tests !== false,
            ...(compact ? { maxMatches: 400, maxKeep: 400, grep: intel.stats().files <= 8000 } : {}) });
        // the picture is who calls it: for the callees there is no picture, and the text answer stands alone
        case 'call_graph': return args.direction === 'callees' ? null : rippleModel(intel, args.symbol, args.depth ?? 2, { includeTests: args.include_tests !== false, kinds: CALL_KINDS });
        case 'change_impact': return rippleModel(intel, null, args.depth ?? 3, { symbols: args.symbols ?? [], files: args.files ?? [], diff: !!args.diff });
        case 'check_changes': return checkModel(intel, { base: args.base ?? 'HEAD', files: args.files, byName: !!args.by_name });
        default: return null;
    }
}

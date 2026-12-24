#!/usr/bin/env node
/**
 * The arena: code-intelligence tools for agents, asked the same questions through their own MCP servers and judged by the
 * compilers and type checkers of the languages (bench/judges). Its steps, each kept in files, in this order:
 *
 *   fetch   clones the repositories of repos.json at their commits, with the dependencies their judges need (network)
 *   truth   draws the questions of each repository from what its judge says is declared there, and has the judge answer them:
 *           no tool has run yet
 *   ask     indexes a copy of each repository with each tool, asks it every question and keeps its answers as they came
 *   score   reads the answers by the rules of systems.json and says what each tool got right
 * and apart from them
 *   speed   cold index time and index size
 *   fresh   whether a tool's answers follow an edit, and how soon
 *   questions  code questions for sessions of real agents (bench/agentic), answered by the judges, into bench/agentic/tasks
 *   tools   the MCP tools a server exposes, to write its entry
 *
 *   node bench/arena/arena.mjs STEP [--repos NAMES] [--only NAMES] [--repositories FILE] [--systems FILE] [--work DIR] [--again]
 *   node bench/arena/arena.mjs score [--kinds function,type] [--language L] [--strict] [--json OUT]
 *   node bench/arena/arena.mjs tools --system NAME --repo DIR
 *
 * Judges and tools run in the benchmarks' sandbox (bench/agentic/sandbox.sb). How the figures are to be read, and how to add a
 * tool: bench/arena/CONTRIBUTING.md. Sessions of real agents are measured by bench/agentic.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sandboxed, WORK, slug } from '../agentic/lib.mjs';
import { KINDS, reader, wordOf } from '../judges/common.mjs';
import { loadSystems, startSystem, indexWith, ask, readAnswer, onlyInComment, fill, homeOf, CHARS_PER_TOKEN } from './mcp-system.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2), step = args.shift();
const opt = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const work = path.resolve(opt('--work', path.join(WORK, 'arena')));
const systemsFile = path.resolve(opt('--systems', path.join(HERE, 'systems.json')));
const named = (list, only) => !only || only.split(',').some(o => list.startsWith(o));
const repositories = JSON.parse(fs.readFileSync(path.resolve(opt('--repositories', path.join(HERE, 'repos.json'))), 'utf8')).repositories.filter(r => named(r.name, opt('--repos')) && (!opt('--language') || r.language === opt('--language')));
const checkout = (r) => r.dir ? path.resolve(r.dir.replace(/^~/, process.env.HOME)) : path.join(work, 'repos', r.name);
const file = (...p) => { const f = path.join(work, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
const readTruth = (r) => JSON.parse(fs.readFileSync(path.join(work, 'truth', `${r.name}.json`), 'utf8'));

/** A copy of a repository for one tool or judge alone, so that none reads what another leaves in it (a clone on APFS: no space). */
function copyOf(r, name) {
    const to = path.join(work, 'copies', name, r.name);
    if (!fs.existsSync(to)) {
        fs.mkdirSync(path.dirname(to), { recursive: true }); fs.cpSync(checkout(r), to, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
        spawnSync('git', ['clean', '-xfdq'], { cwd: to }); // an index some tool left in the checkout is not one of this run
    }
    return fs.realpathSync(to);
}

/** Go modules and cargo crates, downloaded by `fetch` into the work area and read by judges and tools. */
for (const [k, v] of Object.entries({ GOMODCACHE: path.join(WORK, 'sandbox-cache', 'gomod'), CARGO_HOME: path.join(WORK, 'sandbox-cache', 'cargo'), GOTOOLCHAIN: 'local', RUSTUP_HOME: path.join(process.env.HOME, '.rustup') })) process.env[k] ??= v;

if (step === 'fetch') {
    const run = (cmd, a, cwd) => { const r = spawnSync(cmd, a, { cwd, stdio: 'inherit' }); if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')} failed in ${cwd}`); };
    for (const r of repositories) {
        const dir = checkout(r);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
            for (const a of [['init', '-q'], ['fetch', '-q', '--depth', '1', r.url, r.commit], ['checkout', '-q', 'FETCH_HEAD']]) run('git', a, dir);
        }
        for (const m of r.modules ?? ['.']) {
            if (r.language === 'go') run('go', ['mod', 'download'], path.join(dir, m));
            if (r.language === 'rust') run('cargo', ['fetch', '--locked'], path.join(dir, m));
        }
        console.log(`${r.name}: ${dir}`);
    }
} else if (step === 'truth') {
    for (const r of repositories) {
        if (fs.existsSync(path.join(work, 'truth', `${r.name}.json`)) && !args.includes('--again')) { console.log(`${r.name}: already answered`); continue; }
        const root = copyOf(r, 'judge'), quote = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
        const run = spawnSync('/bin/bash', ['-c', sandboxed([process.execPath, path.join(HERE, 'truth.mjs'), root, JSON.stringify(r)].map(quote).join(' '), { checkout: root })], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] });
        if (run.status !== 0) { console.log(`${r.name}: the judge failed (${run.status ?? run.signal})`); process.exitCode = 1; continue; }
        fs.writeFileSync(file('truth', `${r.name}.json`), run.stdout);
        const t = JSON.parse(run.stdout), used = t.questions.filter(q => q.uses.length);
        console.log(`${r.name}: ${t.judge}, ${t.files.length} files, ${t.declared} declarations; ${t.questions.length} questions, ${used.length} of them about something used, ${used.reduce((n, q) => n + q.uses.length, 0)} uses`);
    }
} else if (step === 'questions') {
    const all = [];
    for (const r of repositories) {
        const root = copyOf(r, 'judge'), quote = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
        const run = spawnSync('/bin/bash', ['-c', sandboxed([process.execPath, path.join(HERE, '../agentic/gen-qa-judge.mjs'), root, JSON.stringify(r)].map(quote).join(' '), { checkout: root })], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] });
        if (run.status !== 0) throw new Error(`${r.name}: the judge failed (${run.status ?? run.signal})`);
        all.push(...JSON.parse(run.stdout));
        console.log(`${r.name}: ${JSON.parse(run.stdout).map(t => `${t.kind} ${t.meta.target} (${t.gold.items.filter(g => !g.optional).length})`).join(' · ')}`);
    }
    fs.writeFileSync(path.resolve(opt('--out', path.join(HERE, '../agentic/tasks/qa-arena.json'))), JSON.stringify(all, null, 1) + '\n');
} else if (step === 'ask') {
    for (const r of repositories) {
        const truth = readTruth(r);
        for (const sys of loadSystems(systemsFile, opt('--only') ?? '')) {
            const to = path.join(work, 'answers', slug(sys.name), `${r.name}.jsonl`);
            if (fs.existsSync(to) && !args.includes('--again')) continue;
            const where = { repo: copyOf(r, slug(sys.name)), lang: r.language }, rows = [];
            let srv = null, indexed = null, broke = null;
            try { indexed = indexWith(sys, where); srv = await startSystem(sys, where); } catch (e) { broke = e.message; }
            for (const q of truth.questions) {
                const t = performance.now();
                let a; try { a = srv ? await ask(srv, sys.references, q, where.repo) : { error: broke }; } catch (e) { a = { error: e.message }; }
                rows.push({ q: `${q.path}:${q.line}:${q.qname}`, ms: Math.round(performance.now() - t), ...a, text: a.text?.replaceAll(where.repo + '/', '') });
            }
            srv?.stop();
            fs.writeFileSync(file('answers', slug(sys.name), `${r.name}.jsonl`), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
            const errors = rows.filter(x => x.error), ms = rows.map(x => x.ms).sort((a, b) => a - b)[rows.length >> 1];
            console.log(`${r.name} · ${sys.name}: ${indexed == null ? '' : `indexed in ${(indexed / 1000).toFixed(1)} s, `}${rows.length} answers, ${ms} ms each${errors.length ? `, ${errors.length} FAILED (${errors[0].error.slice(0, 200)})` : ''}`);
        }
    }
} else if (step === 'score') {
    const kinds = opt('--kinds')?.split(',').flatMap(k => KINDS[k] ?? [k]);
    const systems = [...loadSystems(systemsFile, opt('--only') ?? ''), { name: 'grep' }].filter(s => s.name === 'grep' || repositories.some(r => fs.existsSync(path.join(work, 'answers', slug(s.name), `${r.name}.jsonl`))));
    const strict = args.includes('--strict'); // counts as mistakes the rows an answer marks as reached through a base type, where the judge follows the definition alone
    const rows = []; // one per question and tool
    for (const r of repositories) {
        const t = readTruth(r), root = checkout(r), files = new Set(t.files), linesOf = reader(root);
        const skipped = (f, l) => (t.skip[f] ?? []).some(([a, b]) => a <= l && l <= b);
        const aroundOf = (f, l) => (t.functions[f] ?? []).filter(([a, b]) => a <= l && l <= b).sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0];
        const answers = systems.map(s => s.name === 'grep' ? null : fs.existsSync(path.join(work, 'answers', slug(s.name), `${r.name}.jsonl`)) ? new Map(fs.readFileSync(path.join(work, 'answers', slug(s.name), `${r.name}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(a => [a.q, a])) : undefined);
        for (const q of t.questions) {
            if (kinds && !kinds.includes(q.kind)) continue;
            const gold = new Set(q.uses.filter(x => files.has(x.slice(0, x.lastIndexOf(':'))))), silent = new Set(q.silent), word = wordOf(q.name);
            const scored = (x) => { const i = x.lastIndexOf(':'), f = x.slice(0, i), l = Number(x.slice(i + 1)); return gold.has(x) || (!(f === q.path && l === q.line) && !skipped(f, l) && !silent.has(x) && !(t.byName && !word.test(linesOf(f)[l - 1] ?? '')) && !onlyInComment(linesOf(f)[l - 1] ?? '', word, r.language)); };
            systems.forEach((s, k) => {
                const a = answers[k];
                if (a === undefined) return;
                const kept = a?.get(`${q.path}:${q.line}:${q.qname}`);
                const { at, through, spans = [] } = s.name === 'grep' ? { at: new Set(t.files.flatMap(f => linesOf(f).flatMap((l, i) => word.test(l) ? [`${f}:${i + 1}`] : []))), through: new Set() }
                    : kept?.text ? readAnswer(s.references, kept.text, q, { root, files, linesOf, aroundOf }) : { at: new Set(), through: new Set() };
                const wrong = spans.filter(l => l.length && l.every(scored) && !l.some(x => gold.has(x))).map(l => l[0]);
                const claimed = new Set([...at, ...spans.flat().filter(x => gold.has(x)), ...wrong]);
                const got = [...claimed].filter(x => scored(x) && !(t.follows === 'definition' && !strict && through.has(x) && !gold.has(x)));
                const tp = got.filter(x => gold.has(x)).length, of = (set) => new Set([...set].map(x => x.slice(0, x.lastIndexOf(':')))), gf = of(gold), hf = of(got), ftp = [...hf].filter(f => gf.has(f)).length;
                rows.push({ system: s.name, repo: r.name, language: t.language, q: `${q.path}:${q.line}:${q.qname}`, kind: q.kind, used: gold.size > 0, tp, fp: got.length - tp, fn: gold.size - tp, ftp, ffp: hf.size - ftp, ffn: gf.size - ftp, whole: !kept?.error && tp === gold.size && got.length === tp, failed: !!kept?.error, tokens: kept?.size == null ? null : Math.round(kept.size / CHARS_PER_TOKEN), ms: kept?.ms ?? null,
                    ...(args.includes('--lines') ? { missed: [...gold].filter(x => !claimed.has(x)), extra: got.filter(x => !gold.has(x)) } : {}) });
            });
        }
    }
    const { summary, table } = await import('./score.mjs');
    const out = summary(rows, systems.map(s => s.name));
    console.log(table(out));
    if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify({ figures: out, rows }, null, 1) + '\n');
} else if (step === 'speed') {
    const runs = Number(opt('--runs', 3)), systems = loadSystems(systemsFile, opt('--only') ?? '').filter(s => s.index);
    const size = (p) => { const s = fs.lstatSync(p, { throwIfNoEntry: false }); return !s ? 0 : s.isDirectory() ? fs.readdirSync(p).reduce((n, e) => n + size(path.join(p, e)), 0) : s.size; };
    const out = JSON.parse(fs.existsSync(path.join(work, 'speed.json')) ? fs.readFileSync(path.join(work, 'speed.json'), 'utf8') : '[]');
    // cold: every run has a new copy of the repository and a new home; the tools take turns, so that a busy minute falls on all
    for (let n = 1; n <= runs; n++) for (const r of repositories) for (const sys of systems) {
        if (out.some(x => x.system === sys.name && x.repo === r.name && x.run === n) && !args.includes('--again')) continue;
        const where = { repo: copyOf(r, `speed-${n}-${slug(sys.name)}`), lang: r.language, home: homeOf(sys, sys.keepHome ? '' : `-speed-${n}-${r.name}`) };
        let ms = null, error; try { ms = Math.round(indexWith(sys, where)); } catch (e) { error = e.message.slice(0, 300); }
        const bytes = sys.indexDir ? size(fill(sys.indexDir, where)) : null;
        out.push({ system: sys.name, repo: r.name, run: n, ms, bytes, error });
        fs.writeFileSync(file('speed.json'), JSON.stringify(out, null, 1) + '\n');
        console.log(`${n} ${r.name} · ${sys.name}: ${ms == null ? error : `${(ms / 1000).toFixed(1)} s, ${(bytes / 1e6).toFixed(1)} MB`}`);
        for (const made of [where.repo, sys.keepHome ? null : where.home]) if (made) fs.rmSync(made, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); // (its own copy and home: the indexes of all the runs do not fit)
    }
} else if (step === 'fresh') {
    const waits = [0, 2, 10, 30, 60], added = 50, mark = { python: '#' }; // (fifty lines: a row that names a function by its old lines names another)
    for (const r of repositories) {
        const t = readTruth(r), src = { files: new Set(t.files), linesOf: null, aroundOf: () => null };
        // functions and types with a few uses in another file; each question has a file of its own
        const edited = new Set(), some = [];
        for (const q of t.questions) {
            const f = q.group === 'callable' && q.uses.length <= 20 ? q.uses.map(x => x.slice(0, x.lastIndexOf(':'))).find(f => f !== q.path && !edited.has(f)) : null;
            if (f && some.length < 10) { edited.add(f); some.push({ q, f }); }
        }
        for (const entry of loadSystems(systemsFile, opt('--only') ?? '')) {
            if (entry.fresh?.skip) { console.log(`${r.name} · ${entry.name}: not measured, ${entry.fresh.skip}`); continue; }
            const sys = { ...entry, ...entry.fresh }, where = { repo: copyOf(r, 'fresh-' + slug(sys.name)), lang: r.language };
            let srv; try { indexWith(sys, where); srv = await startSystem(sys, where); } catch (e) { console.log(`${r.name} · ${sys.name}: ${e.message}`); continue; }
            await new Promise(res => setTimeout(res, 10_000)); // (its watcher starts)
            const read = async (q) => { const a = await ask(srv, sys.references, q, where.repo).catch(() => ({ text: '' })); const { at, spans } = readAnswer(sys.references, a.text, q, { ...src, root: where.repo, linesOf: reader(where.repo) }); return new Set([...at, ...spans.flat()]); };
            // all the files are edited at once, and each question asked again at each moment until its answer follows
            const follows = Object.fromEntries(waits.map(w => [w, 0])), asked = [];
            for (const { q, f } of some) {
                const before = await read(q), full = path.join(where.repo, f);
                if ([...before].some(x => x.startsWith(f + ':'))) asked.push({ q, f, before, full, text: fs.readFileSync(full, 'utf8') }); // (or it did not list the use to begin with)
            }
            const n = asked.length, moved = (x) => { const i = x.lastIndexOf(':'), f = x.slice(0, i); return asked.some(a => a.f === f) ? `${f}:${Number(x.slice(i + 1)) + added}` : x; };
            for (const a of asked) { a.right = new Set([...a.before].map(moved)); fs.writeFileSync(a.full, `${mark[r.language] ?? '//'} one more line\n`.repeat(added) + a.text); }
            const t0 = Date.now();
            for (const w of waits) {
                await new Promise(res => setTimeout(res, Math.max(0, w * 1000 - (Date.now() - t0))));
                for (const a of asked) if (!a.followed) { const now = await read(a.q); a.followed = now.size === a.right.size && [...a.right].every(x => now.has(x)); }
                follows[w] = asked.filter(a => a.followed).length;
            }
            for (const a of asked) fs.writeFileSync(a.full, a.text);
            srv.stop();
            fs.appendFileSync(file('fresh.jsonl'), JSON.stringify({ system: sys.name, repo: r.name, n, follows }) + '\n');
            console.log(`${r.name} · ${sys.name}: of ${n} answers, right after ${waits.map(w => `${w} s: ${follows[w]}`).join(' · ')}`);
        }
    }
} else if (step === 'tools') {
    const sys = loadSystems(systemsFile).find(s => s.name === opt('--system'));
    if (!sys || !opt('--repo')) { console.error(sys ? 'Pass --repo DIR' : `No system "${opt('--system')}" in ${systemsFile}`); process.exit(2); }
    const srv = await startSystem(sys, { repo: fs.realpathSync(opt('--repo')) });
    try { for (const t of await srv.listTools()) console.log(`${t.name}\n  ${(t.description ?? '').replace(/\s+/g, ' ').slice(0, 700)}\n  input: ${JSON.stringify(t.inputSchema?.properties ?? {})}\n`); } finally { srv.stop(); }
} else {
    console.error('Usage: arena.mjs fetch|truth|ask|score|speed|fresh|questions|tools (see the header of bench/arena/arena.mjs)');
    process.exit(2);
}

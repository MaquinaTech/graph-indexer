/**
 * CodeIntel: the query facade used by the MCP tools and the CLI.
 *
 * Every public query first calls ensureFresh(): files touched since the last check are
 * re-indexed before answering, and the files a result points into are re-validated, so an agent
 * that just edited code never receives stale line numbers or stale call graphs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Store, damaged } from '../store/db.mjs';
import { Indexer } from '../index/indexer.mjs';
import { indexFile, dropUnusedIndexes } from '../index/fingerprint.mjs';
import { SearchEngine } from '../search/search.mjs';
import { computeCentrality, loadGraph } from '../index/graph.mjs';
import { confidenceLabel, familyOf } from '../index/resolver.mjs';
import { withinRoot, isRevision, DATA_DIR_NAME } from '../util/paths.mjs';
import { isConstructor } from '../parse/languages.mjs';
import { sigArity, sigParamTypes, simpleParamType } from '../parse/arity.mjs';
import { escapeRegExp } from '../util/regex.mjs';
import { gitSync, diffHeaderPath } from '../util/git.mjs';

const MAX_READ_BYTES = 16_000_000;

const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'trait', 'type', 'object', 'module', 'impl']);
const LOOKED_AT = 10_000;
const MEMBER = new Set(['method', 'property', 'field']);
const ECMA = new Set(['javascript', 'typescript', 'tsx', 'vue', 'svelte']);
const CALLABLE = new Set(['function', 'method', 'constructor', 'macro']);
const DEP_KINDS = ['call', 'new', 'inherit', 'type', 'decorator', 'value', 'read'];
// examples, docs snippets and sample apps are visited after library code and tests
const EXAMPLE_PATH = /(^|\/)(docs?_src|docs?|examples?|samples?|demos?|tutorials?|benchmarks?|playground)\//i;

export class CodeIntel {
    /** `history`: when what the repository's history says is read again (see Indexer): by default, after answering in a process that stays (`watch`). */
    constructor({ root, dbPath = null, log = () => {}, watch = false, history = watch ? 'after' : true }) {
        this.history = history;
        this.root = path.resolve(root);
        this.ownDb = dbPath == null;
        this.dbPath = dbPath ?? indexFile(this.root);
        this.log = log;
        this.watchEnabled = watch;
        this.dirty = new Set();
        this.lastSweep = 0;
        this.sweepIntervalMs = 3000;
        this.watcher = null;
        this.watcherHealthy = false;
        this.lastSyncStats = null;
        this.fileCache = new Map();
        this._centrality = null;
        this._centralityVersion = -1;
        this.indexing = null;
    }

    // ── lifecycle ────────────────────────────────────────────────────────────────
    /**
     * Open the store and reconcile with the working tree. With `background: true` the initial
     * sync runs asynchronously (queries answer from the partial index meanwhile) — used by the
     * MCP server so the first tool call never times out on a large repository.
     */
    async open({ onProgress = null, background = false } = {}) {
        // an index the repository ships (a crafted index.db, its -wal) is never opened: it was not
        // built here and would be answered from as if it had been
        if (this.ownDb) {
            // in any letter case: on macOS and Windows a committed .GRAPH-INDEXER/ is the same directory
            const r = gitSync(this.root, ['ls-files', '-z', '--', `:(icase)${DATA_DIR_NAME}`], { env: { GIT_LITERAL_PATHSPECS: '0', GIT_GLOB_PATHSPECS: '0', GIT_NOGLOB_PATHSPECS: '0' } });
            const tracked = r.status === 0 ? r.stdout.split('\0').filter(Boolean) : [];
            if (tracked.length) throw new Error(`${DATA_DIR_NAME}/ is committed to this repository (${tracked.length} file${tracked.length === 1 ? '' : 's'}); graph-indexer does not use an index it did not build. Remove it from the repository (git rm -r --cached ${DATA_DIR_NAME}) and run again.`);
        }
        this.store = new Store(this.dbPath);
        this.#attach();
        try { this.ix.load(); } catch (e) { this.#replace(e); }
        if (this.ownDb) dropUnusedIndexes(this.root);
        if (this.watchEnabled) this.#startWatcher();
        this.initialDone = false;
        this.progress = null;
        const told = { onProgress: (done, total) => { this.progress = { done, total }; onProgress?.(done, total); } };
        const p = this.#sync(told)
            .then((res) => { this.lastSyncStats = res; this.lastSweep = Date.now(); this.initialDone = true; this.progress = null; this.#readHistory(); return res; },
                // a failed first build (the store busy, the disk full) is not the end: the next answer sweeps again
                (e) => { this.initialDone = true; this.lastSweep = 0; this.progress = null; throw e; })
            .finally(() => { if (this.indexing === p) this.indexing = null; });
        this.indexing = p;
        this.ready = p;
        // in the background nothing awaits it but the calls: they go on (and retry the build), each not failing on the first one
        if (background) { p.catch((e) => this.log(`initial indexing failed (retried at the next call): ${e.message}`)); this.ready = p.catch(() => null); }
        if (!background) await p;
        return background ? null : p;
    }

    #attach() {
        this.ix = new Indexer({ root: this.root, store: this.store, log: this.log, history: this.history });
        this.search = new SearchEngine(this.ix, { centrality: () => this.centrality() });
        this._centrality = null; this.known = null;
    }
    /** A damaged index is written again, like one of another version: it is a cache of the files. Any other error is thrown on. */
    #replace(e) {
        if (!damaged(e)) throw e;
        this.log('the index is damaged: rebuilding');
        this.ix.stop();
        this.store.replace();
        this.#attach();
        this.ix.load();
    }
    /** An update of the whole index; where it runs into damage, a new index. */
    async #sync(opts) { try { return await this.ix.sync(opts); } catch (e) { this.#replace(e); return this.ix.sync(opts); } }
    /** An answer ran into damage no update had read: a new index, and whether there is one. */
    async mend(e) {
        if (!damaged(e)) return false;
        while (this.indexing) { try { await this.indexing; } catch { /* reported to the call that started it */ } }
        this.#replace(e);
        const p = this.indexing = this.ix.sync();
        try { await p; } finally { if (this.indexing === p) this.indexing = null; }
        return true;
    }

    close() {
        try { this.watcher?.close(); } catch { /* closed */ }
        this.ix?.stop();
        this.store?.close();
    }

    /** Once whoever waits for this update has its answer. */
    #readHistory() { setTimeout(() => this.ix.readHistory(), 50).unref(); }

    #startWatcher() {
        try {
            this.watcher = fs.watch(this.root, { recursive: true, persistent: false }, (_ev, file) => {
                if (!file) { this.lastSweep = 0; return; }
                const rel = String(file).split(path.sep).join('/');
                if (rel.startsWith('.git/') || rel.includes('/.git/') || rel.startsWith('.graph-indexer/') || rel.includes('node_modules/')) return;
                this.dirty.add(rel);
            });
            this.watcher.on?.('error', () => { this.watcherHealthy = false; });
            this.watcherHealthy = true;
        } catch (e) {
            this.log(`file watcher unavailable (${e.message}); falling back to periodic stat sweeps`);
            this.watcherHealthy = false;
        }
    }

    /**
     * Freshness contract: before answering, apply pending file changes. With a healthy watcher we
     * re-index only the dirty paths (plus a periodic full sweep as a safety net); without one we
     * do a stat sweep at most every few seconds (cheap: size+mtime compare).
     */
    async ensureFresh() {
        if (!this.initialDone) return null; // initial build in progress: answer from the partial index
        // an update another call started is waited for, and so is the one a third call starts
        // meanwhile: an answer is never given from under an update in flight
        while (this.indexing) { try { await this.indexing; } catch { /* reported to the call that started it */ } }
        const now = Date.now();
        // another process wrote the store: what is held in memory is read again; what it left half made (it was stopped, or it is of another version) is finished before anything is answered from it
        if (this.ix.reloadIfForeign()) this._centrality = null;
        // the system announces an edit up to a few tenths of a second late: a question asked right after one is answered from the files, not from the announcement
        const seen = this.watcherHealthy ? this.#lookedAt() : null;
        for (const p of seen?.edited ?? []) this.dirty.add(p);
        const sweepDue = this.ix.unfinished || !!seen?.moved || now - this.lastSweep > (this.watcherHealthy ? 30_000 : this.sweepIntervalMs);
        let res = null;
        if (sweepDue) {
            const kept = [...this.dirty];
            this.dirty.clear();
            const p = this.indexing = this.#sync();
            try { res = await p; this.lastSweep = Date.now(); this.#readHistory(); }
            catch (e) { for (const d of kept) this.dirty.add(d); this.lastSweep = 0; throw e; } // the sweep is due again at the next call: a new file it was for is announced once
            finally { if (this.indexing === p) this.indexing = null; }
        } else if (this.dirty.size) {
            const paths = [...this.dirty];
            this.dirty.clear();
            const p = this.indexing = this.ix.syncPaths(paths).catch((e) => { this.#replace(e); return this.ix.sync(); });
            try { res = await p; }
            catch (e) { for (const d of paths) this.dirty.add(d); throw e; } // an update that failed has not looked at them
            finally { if (this.indexing === p) this.indexing = null; }
        }
        if (res && this.known) this.known.version = null;
        if (res && (res.changed || res.added || res.removed)) this.lastSyncStats = { ...res, at: Date.now() };
        return res;
    }

    /**
     * Which indexed files are not as the index read them, and whether a folder that holds some gained or lost an entry: a stat of
     * each (some 2 µs), so not in a repository of more than LOOKED_AT files, where the watcher is all there is between sweeps.
     */
    #lookedAt() {
        if (this.known?.version !== this.ix.version) {
            const files = this.store.get('SELECT COUNT(*) AS n FROM files').n <= LOOKED_AT ? this.store.all('SELECT path, size, mtime_ms FROM files') : [];
            // (the manifests imports are resolved with are no rows of the index: looked at from here on)
            const reads = files.length ? [...new Set([...this.ix.modules?.manifestReads ?? [], ...this.ix.modules?.manifests ?? []])].map(p => [p, this.known?.reads?.get(p) ?? null]) : [];
            const dirs = new Map([...new Set(files.flatMap(f => { const up = []; for (let d = path.posix.dirname(f.path); ; d = path.posix.dirname(d)) { up.push(d); if (d === '.') return up; } }))].map(d => [d, this.known?.dirs.get(d) ?? null]));
            this.known = { version: this.ix.version, files, dirs, reads: new Map(reads) };
        }
        const stat = (rel) => { try { return fs.statSync(path.join(this.root, rel), { throwIfNoEntry: false }) ?? null; } catch { return null; } };
        const edited = [];
        for (const f of this.known.files) { const st = stat(f.path); if (!st || st.size !== f.size || Math.floor(st.mtimeMs) !== f.mtime_ms) edited.push(f.path); }
        let moved = false;
        for (const [p, was] of this.known.reads) { const st = stat(p), at = st ? `${st.size} ${st.mtimeMs}` : ''; if (was !== null && at !== was) edited.push(p); this.known.reads.set(p, at); }
        for (const [d, was] of this.known.dirs) { const at = stat(d)?.mtimeMs ?? 0; if (was !== null && at !== was) moved = true; this.known.dirs.set(d, at); }
        return { edited, moved };
    }

    async revalidate(paths) {
        const stale = this.ix.staleAmong(paths);
        if (stale.length) await this.ix.syncPaths(stale);
        return stale;
    }

    centrality() {
        if (this._centralityVersion !== this.ix.version || !this._centrality) {
            this._centrality = computeCentrality(this.store);
            this._centralityVersion = this.ix.version;
        }
        return this._centrality;
    }

    // ── source access ────────────────────────────────────────────────────────────
    fileLines(rel) {
        if (!withinRoot(this.root, rel)) return null;
        const abs = path.join(this.root, rel);
        let st;
        try { st = fs.statSync(abs); } catch { return null; }
        // a FIFO or a device would block the read forever (a tar can carry one), a huge file fill memory
        if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
        const key = rel;
        const c = this.fileCache.get(key);
        if (c && c.mtime === st.mtimeMs && c.size === st.size) return c.lines;
        let text;
        try { text = fs.readFileSync(abs, 'utf8'); } catch { return null; }
        const lines = text.split(/\r?\n/);
        this.fileCache.set(key, { mtime: st.mtimeMs, size: st.size, lines });
        if (this.fileCache.size > 256) this.fileCache.delete(this.fileCache.keys().next().value);
        return lines;
    }

    // ── symbol lookup ────────────────────────────────────────────────────────────
    sym(id) {
        return this.store.get(`SELECT s.*, f.path, f.lang, f.is_test FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?`, id) ?? null;
    }

    /** The types written to extend or implement a type, as rows with `src_id`: those with a clause for it, and the constants of a Java enum that have a body. */
    subtypes(id) {
        const rows = this.store.all("SELECT DISTINCT src_id FROM refs WHERE dst_id = ? AND kind = 'inherit' AND src_id IS NOT NULL", id);
        return this.ix.table.sym(id)?.kind !== 'enum' ? rows : [...rows, ...this.store.all("SELECT id AS src_id FROM symbols WHERE parent_id = ? AND kind = 'class' AND instr(bases, ?)", id, JSON.stringify(this.ix.table.sym(id).name))];
    }

    /**
     * Resolve a user-supplied target to symbols. Accepts:
     *   `name` · `Class.method` · `path/file.ts:Class.method` · `path/file.ts#qname` · `path/file.ts:42` ·
     * `path/file.ts:42:name` (of several declared on one line, that one)
     * @returns {{ matches: object[], how: string }}
     */
    findSymbols(target, { limit = 20 } = {}) {
        let t = String(target).trim().replace(/\(\)$/, '');
        if (t.startsWith(this.root + '/')) t = t.slice(this.root.length + 1); // absolute path inside the repository
        let m = /^(.+?\.[A-Za-z0-9]+):(\d+)(?::([^\d:].*))?$/.exec(t);
        if (m) {
            const [, file, line, named = ''] = m, name = named.replace(/::|->/g, '.');
            const rows = this.store.all(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.start_line <= ? AND s.end_line >= ?
                AND (? IN ('', s.name, s.qname)) ORDER BY (s.end_line - s.start_line) ASC LIMIT 1`, file.replace(/^\.\//, ''), Number(line), Number(line), name);
            return { matches: rows.map(r => this.sym(r.id)), how: 'location' };
        }
        m = /^([^:#]+?\.[A-Za-z0-9]+)[:#](.+)$/.exec(t);
        if (m) {
            const [, file, q] = m;
            const rows = this.store.all(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND (s.qname = ? OR s.name = ? OR s.qname LIKE ?) ORDER BY s.qname = ? DESC, s.start_line LIMIT ?`,
                file.replace(/^\.\//, ''), q, q, '%.' + q, q, limit);
            return { matches: rows.map(r => this.sym(r.id)), how: 'file+name' };
        }
        const norm = t.replace(/::|->|(?<=[\w$])#/g, '.'); // (`P.#n` is the private member `#n`)
        if (norm.includes('.')) {
            const qual = norm.split('.'), name = qual.pop();
            const rows = this.store.all(`SELECT s.id, s.qname, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = ?`, name);
            const exact = rows.filter(r => r.qname === norm || r.qname.endsWith('.' + norm));
            if (exact.length) return { matches: this.#rank(exact.map(r => r.id)).slice(0, limit).map(id => this.sym(id)), how: 'qualified' };
            // `module.func`, `pkg.mod.func`, `ns::Type::method`, `Foo.prototype.bar`: the owner named
            // last before the name is one of the definition's enclosing names, its file or a directory
            const owner = qual[qual.length - 1];
            const inModule = rows.filter(r => r.qname.split('.').slice(0, -1).includes(owner) || r.path.replace(/\.[^./]+$/, '').split('/').includes(owner));
            if (inModule.length) return { matches: this.#rank(inModule.map(r => r.id)).slice(0, limit).map(id => this.sym(id)), how: 'module' };
            // the qualifier names nothing that declares `name`: answering with another owner's
            // `name` would present the wrong definition's uses as the asked one's
            if (rows.length) return { matches: [], how: 'qualifier-unknown', sameName: this.#rank(rows.map(r => r.id)).slice(0, limit).map(id => this.sym(id)) };
        }
        const last = norm.split('.').pop();
        let rows = this.store.all('SELECT id FROM symbols WHERE name = ?', last);
        // (`Sq.side` where Sq declares no `side`: another class's `SIDE` is not what was asked for)
        if (!rows.length && norm.includes('.')) {
            const near = this.store.all('SELECT id, qname FROM symbols WHERE name_lc = ?', last.toLowerCase()), lc = norm.toLowerCase();
            const same = near.filter(r => r.qname.toLowerCase() === lc || r.qname.toLowerCase().endsWith('.' + lc));
            if (near.length && !same.length && this.store.get('SELECT 1 FROM symbols WHERE name = ?', norm.split('.').at(-2))) return { matches: [], how: 'qualifier-unknown', sameName: this.#rank(near.map(r => r.id)).slice(0, limit).map(id => this.sym(id)) };
        }
        if (!rows.length) rows = this.store.all('SELECT id FROM symbols WHERE name_lc = ?', last.toLowerCase());
        return { matches: this.#rank(rows.map(r => r.id)).slice(0, limit).map(id => this.sym(id)), how: 'name' };
    }

    /**
     * Order same-name candidates the way a developer means them: library code before tests and
     * example/sample apps, definitions that are used before unused copies, central before peripheral.
     */
    #rank(ids) {
        const cen = this.centrality();
        const meta = new Map(ids.map(id => [id, this.store.get(`SELECT f.is_test, f.path, s.kind, s.exported, (SELECT COUNT(*) FROM refs r WHERE r.dst_id = s.id) AS nrefs
            FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?`, id)]));
        const score = (id) => {
            const m = meta.get(id);
            return (cen.get(id) ?? 0) + (m?.is_test ? -1 : 0) + (m && EXAMPLE_PATH.test(m.path) ? -0.8 : 0) + (m?.exported ? 0.2 : 0)
                + (TYPE_KINDS.has(m?.kind) || CALLABLE.has(m?.kind) ? 0.3 : 0) + Math.log1p(m?.nrefs ?? 0) * 0.1;
        };
        return [...ids].sort((a, b) => score(b) - score(a) || a - b);
    }

    /**
     * Where `word` occurs in code the parser could not read (an ERROR region, give or take a
     * line): a declaration or a use of it there may be missing from the index or bound wrongly.
     * The first such line per file.
     * @returns {{ path: string, line: number }[]}
     */
    filesWithParseErrors(word, { lang = null, max = 50 } = {}) {
        if (!word || !/^[\w$]+$/.test(word)) return [];
        const re = new RegExp(`(?<![\\w$])${escapeRegExp(word)}(?![\\w$])`);
        const rows = this.store.all(`SELECT path, parse_error_lines FROM files WHERE parse_errors > 0${lang ? ' AND lang = ?' : ''} ORDER BY is_test, path LIMIT 5000`, ...(lang ? [lang] : []));
        const out = [];
        for (const r of rows) {
            let regions;
            try { regions = JSON.parse(r.parse_error_lines ?? '[]'); } catch { regions = []; }
            const lines = regions.length ? this.fileLines(r.path) : null;
            if (!lines) continue;
            hit: for (const [a, b] of regions) {
                for (let ln = Math.max(1, a - 1); ln <= Math.min(lines.length, b + 1); ln++) {
                    if (re.test(lines[ln - 1])) { out.push({ path: r.path, line: ln }); break hit; }
                }
            }
            if (out.length >= max) break;
        }
        return out;
    }

    members(id) {
        return this.store.all('SELECT id, name, qname, kind, start_line, end_line, sig, visibility FROM symbols WHERE parent_id = ? ORDER BY start_line', id);
    }

    /** Members declared outside the type body (Go/Rust/C++ receivers, JS prototype assignments). */
    ownedMembers(sym) {
        const t = this.ix.table;
        const ids = t.byOwner.get(sym.name) ?? [];
        const f = t.file(sym.file_id);
        return ids.map(id => t.sym(id)).filter(s => s && s.parentId !== sym.id && (t.file(s.fileId)?.dir === f?.dir || t.file(s.fileId)?.package === f?.package || s.fileId === sym.file_id))
            .map(s => this.store.get('SELECT s.id, s.name, s.qname, s.kind, s.start_line, s.end_line, s.sig, s.visibility, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?', s.id));
    }

    // ── references ───────────────────────────────────────────────────────────────
    /** The supertypes (resolved) of a type, nearest first, that a call can go through to one of its members. */
    #supertypes(typeId) {
        const t = this.ix.table, r = this.ix.resolver;
        const out = [];
        const seen = new Set();
        const visit = (typeSym, depth) => {
            if (!typeSym || depth > 5 || seen.has(typeSym.id)) return;
            seen.add(typeSym.id);
            for (const b of typeSym.bases ?? []) {
                const bt = r.resolveTypeName(b, typeSym.fileId);
                if (!bt || !this.#dispatches(bt)) continue;
                out.push(bt);
                visit(bt, depth + 1);
            }
        };
        if (typeId != null) visit(t.sym(typeId), 0);
        return out;
    }

    /** The members a member overrides or implements, for dispatch-aware references. */
    #supertypeMembers(sym) {
        const t = this.ix.table;
        return this.#supertypes(this.ix.resolver.enclosingType(sym.id)?.id).flatMap(bt =>
            this.#membersNamed(bt.id, sym.name).filter(mid => !t.sym(mid)?.isStatic && this.#sameArity(sym, mid)).map(mid => ({ id: mid, via: bt.name })));
    }

    /**
     * Go: the calls of a method through an interface from outside the repository that its type satisfies
     * (`w.Write(b)` on an `io.Writer`), or through one of the repository that has the method from such
     * a one (`interface { http.Flusher }`): no definition here is the one they name, and they may run this method.
     */
    #outsideCalls(sym) {
        const spec = this.ix.resolver.specs[sym.lang];
        const typeId = spec?.stdInterface ? this.ix.resolver.enclosingType(sym.id)?.id : null;
        if (typeId == null) return [];
        const via = new Map(this.store.all("SELECT via FROM refs_unbound WHERE src_id = ? AND file_id = ? AND kind = 'inherit' AND recv_type = '~structural'", typeId, this.sym(typeId).file_id)
            .filter(r => spec.stdInterface(r.via)?.has(sym.name)).map(r => [r.via, r.via.split('/').pop()]));
        for (const bt of this.#supertypes(typeId)) via.set('#' + bt.id, bt.name);
        if (!via.size) return [];
        return this.store.all(`SELECT r.id, r.kind, r.line, r.col, 0.8 AS conf, 0 AS ncand, r.recv, NULL AS dst_id, r.via, f.path, f.is_test, src.qname AS src_qname, src.kind AS src_kind, src.start_line AS src_line
            FROM refs_unbound r JOIN files f ON f.id = r.file_id LEFT JOIN symbols src ON src.id = r.src_id
            WHERE r.name = ? AND r.kind = 'call' AND r.via IN (${[...via].map(() => '?').join(',')})`, sym.name, ...via.keys()).map(r => ({ ...r, via: via.get(r.via), outside: r.via }));
    }

    /**
     * The subtypes of a member's type, transitively, split into those that inherit the member — they
     * run it as their own, so a change to it reaches them — those that extend it (they redeclare it,
     * but their version uses this one: `TRANSFORMS = {**Base.TRANSFORMS, …}`, `super().m()`; a change
     * still reaches them, and their subtypes that inherit their version), and those that override it
     * (their own version runs without this one).
     * @returns {{ inherit: object[], extend: object[], override: object[] }} index rows of the subtypes
     */
    inheritance(id, { max = 30 } = {}) {
        const out = { inherit: [], extend: [], override: [] };
        const sym = this.sym(id);
        if (!sym) return out;
        const type = this.ix.resolver.enclosingType(sym.id);
        if (!type || type.id == null || type.id === sym.id) return out;
        // every subtype, then which version each one runs: the first type of its method resolution
        // order that declares the member (so `class C(B, A)` runs B's override even when reached via A)
        const subs = [];
        const seen = new Set([type.id]);
        let frontier = [type.id];
        for (let depth = 0; depth < 8 && frontier.length && subs.length < 3000; depth++) {
            const next = [];
            for (const tid of frontier) {
                for (const { src_id } of this.subtypes(tid)) {
                    if (seen.has(src_id)) continue;
                    seen.add(src_id);
                    subs.push(src_id);
                    next.push(src_id);
                }
            }
            frontier = next;
        }
        const declares = new Map();
        const declared = (tid) => { if (!declares.has(tid)) declares.set(tid, this.#membersNamed(tid, sym.name)); return declares.get(tid).length > 0; };
        // a redeclaration that reads the member of a type after it in the resolution order uses that version
        const usesNext = (tid, rest) => {
            const later = new Set(rest.flatMap(t => declared(t) ? declares.get(t) : []));
            return declares.get(tid).some(id => this.store.all('SELECT dst_id FROM refs WHERE src_id = ? AND dst_id IS NOT NULL', id).some(r => later.has(r.dst_id)));
        };
        for (const sid of subs) {
            const order = this.ix.resolver.mro(sid);
            if (!order.includes(type.id)) continue;
            const declarers = order.filter(declared);
            const owner = declarers[0];
            // follow the redeclarations that use the next version down to this one
            let k = 0;
            while (declarers[k] !== type.id && k + 1 < declarers.length && usesNext(declarers[k], order.slice(order.indexOf(declarers[k]) + 1))) k++;
            let bucket = null;
            if (owner === type.id) bucket = out.inherit;
            else if (declarers[k] === type.id) bucket = out.extend;
            // its own version, where it would otherwise run this one
            else if (owner === sid && declarers[1] === type.id) bucket = out.override;
            if (!bucket) continue;
            const st = this.sym(sid);
            if (!st) continue;
            bucket.push(st);
            if (out.inherit.length + out.extend.length + out.override.length >= max) return out;
        }
        return out;
    }

    /** Members of a type with a name: declared in its body, or outside it with the type as owner (Go, Rust, C++). */
    /** Where overloads are methods of their own, an override has the parameters of what it overrides. */
    #sameArity(sym, otherId) {
        if (!this.ix.resolver.specs[sym.lang]?.distinctOverloads) return true;
        const o = this.store.get('SELECT name, sig, kind FROM symbols WHERE id = ?', otherId);
        if (o && o.kind !== sym.kind) return false; // a field called like a method is not an override of it (`valueComparator`)
        const a = sigArity(sym.sig, sym.name), b = o ? sigArity(o.sig, o.name) : null;
        if (a && b && (a.min !== b.min || a.max !== b.max)) return false;
        // … and, a type parameter aside (`K` may be any type), the same parameter types:
        // `putAll(Map)` does not override `putAll(MultiValuedMap)`
        const pa = sigParamTypes(sym.sig, sym.name), pb = o ? sigParamTypes(o.sig, o.name) : null;
        if (pa && pb && pa.length === pb.length) {
            const typeVar = (t) => !t || /^[A-Z]\w?(\[\])*$/.test(t);
            for (let i = 0; i < pa.length; i++) {
                const x = simpleParamType(pa[i].replace(/\.\.\.$/, '[]')), y = simpleParamType(pb[i].replace(/\.\.\.$/, '[]'));
                if (x !== y && !typeVar(x) && !typeVar(y)) return false;
            }
        }
        return true;
    }

    #membersNamed(typeId, name) {
        const t = this.ix.table;
        const ty = t.sym(typeId);
        const out = [...(t.byParent.get(typeId)?.get(name) ?? [])];
        if (ty) {
            const dir = path.posix.dirname(t.file(ty.fileId)?.path ?? '');
            for (const id of t.byOwner.get(ty.name) ?? []) {
                const m = t.sym(id);
                if (m && m.name === name && m.parentId !== typeId && path.posix.dirname(t.file(m.fileId)?.path ?? '') === dir && !out.includes(id)) out.push(id);
            }
        }
        return out;
    }

    /** Overload set: same qualified name, same file, same container (TS/Java/C#/C++ overloads). */
    overloads(sym) {
        // where each overload is a method of its own (Java, C#, Kotlin…), calls are bound to the one they reach
        if (this.ix.resolver.specs[sym.lang]?.distinctOverloads) return [];
        // methods of one name from impls of different traits or types (Rust `Debug::fmt` / `Display::fmt`,
        // `impl AsyncWrite for Cursor<Vec<u8>>` / `… for Cursor<&mut [u8]>`) are not redeclarations
        return this.store.all('SELECT id FROM symbols WHERE file_id = ? AND qname = ? AND kind = ? AND (parent_id IS ? OR parent_id = ?) AND is_static = ? AND (kind != \'method\' OR (bases IS ? AND (? != \'rust\' OR decorators IS ?)))',
            sym.file_id, sym.qname, sym.kind, sym.parent_id, sym.parent_id, sym.is_static ? 1 : 0, sym.bases ?? null, sym.lang, sym.decorators ?? null).map(r => r.id);
    }

    /**
     * A Rust trait method's implementations (`fn m` in each `impl Trait for X`): calls of them are
     * calls of the trait's method, as rust-analyzer counts them, so they are its references.
     */
    #traitImpls(sym) {
        if (sym.lang !== 'rust' || sym.kind !== 'method' || sym.parent_id == null) return [];
        const trait = this.sym(sym.parent_id);
        if (trait?.kind !== 'trait') return [];
        const r = this.ix.resolver;
        return this.store.all("SELECT s.id, s.file_id, s.bases FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = ? AND s.kind = 'method' AND f.lang = 'rust' AND s.bases LIKE ?", sym.name, `%${trait.name}"%`)
            .filter(m => m.id !== sym.id && JSON.parse(m.bases).some(b => (b === trait.name || b.endsWith('.' + trait.name)) && r.resolveTypeName(b, m.file_id)?.id === trait.id)).map(m => m.id);
    }

    /**
     * The Rust methods that are one name with `sym` through a trait: for a trait's method, its `fn` in each
     * `impl Trait for X`; for such an `fn`, the trait's method (and so its other impls). A rename changes them together.
     */
    traitFamily(sym) {
        if (sym.lang !== 'rust' || sym.kind !== 'method') return [];
        const ids = new Set(this.#traitImpls(sym));
        let bases = [];
        try { bases = JSON.parse(sym.bases ?? '[]'); } catch { /* no trait */ }
        for (const b of Array.isArray(bases) ? bases : []) {
            const trait = this.ix.resolver.resolveTypeName(b, sym.file_id);
            if (trait?.id == null || this.sym(trait.id)?.kind !== 'trait') continue;
            for (const m of this.store.all("SELECT id FROM symbols WHERE parent_id = ? AND name = ? AND kind = 'method'", trait.id, sym.name)) {
                ids.add(m.id);
                const ms = this.sym(m.id);
                if (ms) for (const id of this.#traitImpls(ms)) ids.add(id);
            }
        }
        ids.delete(sym.id);
        return [...ids].map(id => this.sym(id)).filter(Boolean);
    }

    /** Is `memberId` one of the members `sym` overrides (declared in a supertype)? */
    #isSupertypeMemberOf(memberId, sym) {
        return this.#supertypeMembers(sym).some(s => s.id === memberId);
    }

    /**
     * Can a call through this type run another type's method of the same name? Not through a struct
     * another struct embeds (Go): the outer type's method shadows the embedded one, each call names
     * one of the two. Through an interface, and through any supertype elsewhere, it can.
     */
    #dispatches(superSym) {
        if (!superSym) return false;
        const spec = this.ix.resolver.specs[this.ix.table.file(superSym.fileId)?.lang];
        return !spec?.staticEmbedding || superSym.kind === 'interface';
    }

    /** Members with the same name in subtypes (overrides/implementations), transitively. */
    #subtypeMembers(sym) {
        const t = this.ix.table, r = this.ix.resolver;
        const type = r.enclosingType(sym.id);
        if (!type || type.id == null) return [];
        const out = [];
        const seen = new Set([type.id]);
        let frontier = [type.id];
        for (let depth = 0; depth < 4 && frontier.length; depth++) {
            const next = [];
            for (const tid of frontier) {
                if (!this.#dispatches(t.sym(tid))) continue;
                const subs = this.subtypes(tid);
                for (const { src_id } of subs) {
                    if (seen.has(src_id)) continue;
                    seen.add(src_id);
                    next.push(src_id);
                    const st = t.sym(src_id);
                    for (const mid of this.#membersNamed(src_id, sym.name)) if (!t.sym(mid)?.isStatic && this.#sameArity(sym, mid)) out.push({ id: mid, via: st?.name ?? '?' });
                }
            }
            frontier = next;
        }
        return out;
    }

    /**
     * String literals naming a member in code that works with its class or a subclass —
     * `sinon.stub(obj, 'name')`, `jest.spyOn(x, 'name')`, `getattr(o, "name")`,
     * `patch.object(C, "name")`, `patch("pkg.mod.C.name")`: uses no type checker sees, which a
     * rename has to update too. Test titles (`describe('name', …)`) are left out.
     * @returns {{ path: string, line: number, text: string }[]}
     */
    stringMentions(id, { max = 20 } = {}) {
        const sym = this.sym(id);
        if (!sym || !['method', 'property', 'field', 'function'].includes(sym.kind) || sym.name.length < 3) return [];
        const files = new Set(this.references(id, { family: true })?.groups.keys() ?? []);
        const type = this.ix.resolver.enclosingType(sym.id);
        if (type?.id != null) {
            const family = new Set([type.id]);
            let frontier = [type.id];
            for (let depth = 0; depth < 4 && frontier.length; depth++) {
                const next = [];
                for (const tid of frontier) {
                    for (const { src_id } of this.subtypes(tid)) {
                        if (!family.has(src_id)) { family.add(src_id); next.push(src_id); }
                    }
                }
                frontier = next;
            }
            const ids = [...family];
            for (const { path: p } of this.store.all(`SELECT DISTINCT f.path FROM refs r JOIN files f ON f.id = r.file_id WHERE r.dst_id IN (${ids.map(() => '?').join(',')})`, ...ids)) files.add(p);
        } else files.add(sym.path);
        const name = escapeRegExp(sym.name);
        const lit = new RegExp(`(['"\`])(?:[\\w.]*\\.)?${name}\\1`);
        const title = /^\s*(?:describe|it|test|context|suite)(?:\.\w+)?\s*\(/;
        const out = [];
        for (const f of [...files].sort()) {
            const lines = this.fileLines(f) ?? [];
            for (let i = 0; i < lines.length && out.length < max; i++) {
                if (lit.test(lines[i]) && !title.test(lines[i])) out.push({ path: f, line: i + 1, text: lines[i].trim() });
            }
        }
        return out;
    }

    /**
     * All references to a symbol, grouped by file. Includes its overload set and, for members,
     * the method family: calls through a supertype (may dispatch here) and calls to overrides in
     * subtypes — each labelled so the agent can tell direct uses from dispatch-related ones.
     * @returns {{ groups: Map<string, object[]>, total: number, unresolvedSameName: number }}
     */
    references(id, { kinds = null, includeTests = true, minConf = 0, family = true } = {}) {
        const sym = this.sym(id);
        if (!sym) return null;
        const ids = [...new Set([id, ...this.overloads(sym), ...this.#traitImpls(sym)])];
        const via = new Map();
        if (family && !sym.is_static && (sym.kind === 'method' || sym.kind === 'property' || sym.kind === 'field')) {
            for (const s of this.#supertypeMembers(sym)) if (!ids.includes(s.id)) { ids.push(s.id); via.set(s.id, s.via); }
            for (const s of this.#subtypeMembers(sym)) if (!ids.includes(s.id)) { ids.push(s.id); via.set(s.id, s.via); }
        }
        const rows = this.store.all(`SELECT r.id, r.kind, r.line, r.col, r.conf, r.ncand, r.recv, r.dst_id, f.path, f.is_test, src.qname AS src_qname, src.kind AS src_kind, src.start_line AS src_line
            FROM refs r JOIN files f ON f.id = r.file_id LEFT JOIN symbols src ON src.id = r.src_id
            WHERE r.dst_id IN (${ids.map(() => '?').join(',')}) ORDER BY f.is_test, f.path, r.line`, ...ids); // production code before tests
        const out = [];
        for (const r of rows) {
            if (kinds && !kinds.includes(r.kind)) continue;
            if (!includeTests && r.is_test) continue;
            if (r.conf < minConf) continue;
            // `super().m()` binds statically to the parent's m: it cannot reach an override elsewhere
            if (r.recv === 'super' && via.has(r.dst_id) && this.#isSupertypeMemberOf(r.dst_id, sym)) continue;
            out.push({ ...r, via: via.get(r.dst_id) ?? null, confidence: confidenceLabel(via.has(r.dst_id) ? r.conf * 0.8 : r.conf) });
        }
        const through = family && sym.kind === 'method' ? this.#outsideCalls(sym).filter(r => (!kinds || kinds.includes(r.kind)) && (includeTests || !r.is_test) && r.conf >= minConf) : [];
        if (through.length) {
            for (const r of through) out.push({ ...r, confidence: confidenceLabel(r.conf * 0.8) });
            out.sort((a, b) => a.is_test - b.is_test || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
        }
        const unbound = this.#unboundSameName(sym, ids, { includeTests });
        const unresolved = unbound.total;
        // where the other references with this name went (lets an agent rule them out without grepping)
        const elsewhere = this.store.all(`SELECT d.id, d.qname, d.kind, df.lang, df.path, d.start_line AS line, COUNT(*) AS n FROM refs r JOIN symbols d ON d.id = r.dst_id JOIN files df ON df.id = d.file_id
            JOIN files f ON f.id = r.file_id WHERE r.name = ? AND r.dst_id NOT IN (${ids.map(() => '?').join(',')})${includeTests ? '' : ' AND f.is_test = 0'}
            GROUP BY r.dst_id ORDER BY n DESC LIMIT 4`, sym.name, ...ids);
        // …with where they are, so that a same-name use is told apart by its line, not searched for again
        for (const e of elsewhere) {
            e.sites = this.store.all(`SELECT DISTINCT f.path, r.line, f.is_test FROM refs r JOIN files f ON f.id = r.file_id WHERE r.name = ? AND r.dst_id = ?${includeTests ? '' : ' AND f.is_test = 0'}
                ORDER BY f.is_test, f.path, r.line LIMIT 6`, sym.name, e.id);
        }
        const elsewhereTotal = this.store.get(`SELECT COUNT(*) AS n, COUNT(DISTINCT r.dst_id) AS d FROM refs r JOIN files f ON f.id = r.file_id
            WHERE r.name = ? AND r.dst_id IS NOT NULL AND r.dst_id NOT IN (${ids.map(() => '?').join(',')})${includeTests ? '' : ' AND f.is_test = 0'}`, sym.name, ...ids);
        const groups = new Map();
        for (const r of out) (groups.get(r.path) ?? groups.set(r.path, []).get(r.path)).push(r);
        return { sym, groups, total: out.length, unresolvedSameName: unresolved, unbound, elsewhere, elsewhereTotal };
    }

    /**
     * The calls of a symbol's name taken for calls of something outside the repository, those `res` lists apart: how many, and
     * the ones a mistake is likeliest in, in files that use what declares the symbol.
     */
    outsideNamed(sym, res, { includeTests = true, max = 6 } = {}) {
        const listed = new Set();
        for (const [p, rows] of res?.groups ?? []) for (const r of rows) if (r.outside) listed.add(`${p}:${r.line}:${r.col}`);
        const rows = this.store.all(`SELECT r.line, r.col, r.recv, f.path FROM refs_unbound r JOIN files f ON f.id = r.file_id
            WHERE r.name = ? AND r.kind = 'call'${includeTests ? '' : ' AND f.is_test = 0'} ORDER BY f.is_test, f.path, r.line`, sym.name).filter(r => !listed.has(`${r.path}:${r.line}:${r.col}`));
        return { n: rows.length, near: rows.length ? this.#likely(sym, [sym.id], rows).plausible.slice(0, max) : [] };
    }

    /** Where the name of a field, a constant or a type is written and the index binds nothing, in files that use what declares it. */
    unreadNamed(sym, { includeTests = true } = {}) {
        const marks = "('read','value','type','new','inherit','call')", tests = includeTests ? '' : ' AND f.is_test = 0';
        const rows = this.store.all(`SELECT * FROM (SELECT r.line, r.recv, f.path, f.is_test FROM refs r JOIN files f ON f.id = r.file_id WHERE r.name = ? AND r.dst_id IS NULL AND r.kind IN ${marks}${tests}
            UNION SELECT r.line, r.recv, f.path, f.is_test FROM refs_unbound r JOIN files f ON f.id = r.file_id WHERE r.name = ? AND r.kind IN ${marks}${tests}) ORDER BY is_test, path, line`, sym.name, sym.name)
            .filter(r => !MEMBER.has(sym.kind) || r.recv != null);
        return rows.length ? this.#likely(sym, [sym.id], rows).plausible : [];
    }

    /** Python's Protocol classes and TypeScript's interfaces: may a value of the type that declares `sym` be passed as the one that declares `other`, whose members it all has, without saying so? */
    fitsShape(sym, other) {
        const a = sym?.parent_id != null ? this.sym(sym.parent_id) : null, b = other?.parent_id != null ? this.sym(other.parent_id) : null;
        if (!a || !b || a.id === b.id || !(a.lang === 'python' ? /(^|[".])Protocol\b/.test(b.bases ?? '') : ECMA.has(a.lang) && b.kind === 'interface')) return false;
        const names = this.store.all('SELECT DISTINCT name FROM symbols WHERE parent_id = ?', b.id).map(r => r.name);
        return names.length > 0 && names.every(n => this.store.get('SELECT 1 FROM symbols WHERE parent_id = ? AND name = ?', a.id, n) || (TYPE_KINDS.has(a.kind) && this.ix.resolver.membersOf({ id: a.id, name: a.name, fileId: a.file_id }, n).length));
    }

    /**
     * Same-name call sites whose receiver type is unknown, split by plausibility: a call to
     * `Reflector.get` has to obtain a Reflector somewhere, so a site is plausible when its file
     * mentions the declaring type (or a related type) or its receiver is named after it
     * (`this.reflector.get`). The rest are in files that never mention the type.
     */
    #unboundSameName(sym, ids, { includeTests = true } = {}) {
        const rows = this.store.all(`SELECT r.line, r.recv, f.path FROM refs r JOIN files f ON f.id = r.file_id
            WHERE r.name = ? AND r.dst_id IS NULL AND r.kind IN ('call','new','decorator')${includeTests ? '' : ' AND f.is_test = 0'} ORDER BY f.is_test, f.path, r.line`, sym.name);
        return rows.length ? this.#likely(sym, ids, rows) : { total: 0, plausible: [], typeNames: [] };
    }

    /** Which of these same-name uses may be uses of `sym`, by where they are (see #unboundSameName). */
    #likely(sym, ids, rows) {
        const typeNames = new Set();
        const owner = sym.parent_id != null ? this.sym(sym.parent_id) : null;
        // (a method declared outside its type: Go, Rust, C++)
        if (!owner && sym.owner) typeNames.add(sym.owner.split('.').pop());
        // the files that import the one it is in (in Go, its package): they can get a value of the type without naming it
        const importers = new Set(this.store.all('SELECT DISTINCT f.path FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id = ? OR (? = \'go\' AND i.target_dir = ?)', sym.file_id, sym.lang, path.posix.dirname(sym.path)).map(r => r.path));
        // a type is mentioned by its name; an anonymous class (`<anonymous>`) never is
        const named = (n) => n && !n.startsWith('<anonymous');
        if (owner && TYPE_KINDS.has(owner.kind)) {
            if (named(owner.name)) typeNames.add(owner.name);
            // subclasses that inherit the member without redeclaring it: `jsonSocket.send()` on a
            // JsonSocket extends TcpSocket runs TcpSocket.send
            if (!sym.is_static) for (const name of this.#inheritingSubtypes(owner.id, sym.name)) if (named(name)) typeNames.add(name);
        }
        for (const id of ids) {
            const s = id === sym.id ? null : this.sym(id);
            const o = s?.parent_id != null ? this.sym(s.parent_id) : null;
            if (o && TYPE_KINDS.has(o.kind) && named(o.name)) typeNames.add(o.name);
        }
        if (!typeNames.size) {
            // a free function: plausible where its file is imported, or next to it
            const dir = path.posix.dirname(sym.path);
            const plausible = rows.filter(r => importers.has(r.path) || path.posix.dirname(r.path) === dir);
            return { total: rows.length, plausible, rest: rows.filter(r => !plausible.includes(r)), typeNames: [] };
        }
        const names = [...typeNames];
        const wordRe = new RegExp(`\\b(${names.map(n => escapeRegExp(n)).join('|')})\\b`);
        const lower = names.map(n => n.toLowerCase());
        const mentions = new Map();
        const plausible = rows.filter(r => {
            const recv = (r.recv || '').toLowerCase();
            if (recv && lower.some(n => recv.includes(n))) return true;
            if (!mentions.has(r.path)) {
                const lines = this.fileLines(r.path);
                mentions.set(r.path, !!lines && lines.some(l => wordRe.test(l)));
            }
            // (Go: a value of the package's type is had by importing the package, and seldom named)
            return mentions.get(r.path) || (sym.lang === 'go' && importers.has(r.path));
        });
        return { total: rows.length, plausible, rest: rows.filter(r => !plausible.includes(r)), typeNames: names, byImport: plausible.some(r => mentions.get(r.path) === false) };
    }

    /** Names of the subtypes of a type (transitively) that inherit its member `name` without redeclaring it. */
    #inheritingSubtypes(typeId, name, max = 20) {
        const t = this.ix.table;
        const out = [], seen = new Set([typeId]);
        let frontier = [typeId];
        for (let depth = 0; depth < 4 && frontier.length && out.length < max; depth++) {
            const next = [];
            for (const tid of frontier) {
                for (const { src_id } of this.subtypes(tid)) {
                    if (seen.has(src_id)) continue;
                    seen.add(src_id);
                    if (this.#membersNamed(src_id, name).length) continue; // overrides it: its calls bind to its own member
                    const st = t.sym(src_id);
                    if (st && out.length < max) { out.push(st.name); next.push(src_id); }
                }
            }
            frontier = next;
        }
        return out;
    }

    /** Outgoing references of a symbol (what it calls/uses), including nested closures. */
    callees(id, { kinds = ['call', 'new'] } = {}) {
        const sym = this.sym(id);
        if (!sym) return [];
        const scope = [id, ...this.store.all(`SELECT id FROM symbols WHERE file_id = ? AND start_line >= ? AND end_line <= ? AND id != ? AND kind IN ('function','method')`, sym.file_id, sym.start_line, sym.end_line, id).map(r => r.id)];
        const rows = this.store.all(`SELECT r.kind, r.line, r.name, r.recv, r.conf, r.ncand, r.dst_id, d.qname AS dst_qname, d.kind AS dst_kind, df.path AS dst_path, d.start_line AS dst_line
            FROM refs r LEFT JOIN symbols d ON d.id = r.dst_id LEFT JOIN files df ON df.id = d.file_id
            WHERE r.src_id IN (${scope.map(() => '?').join(',')}) AND r.kind IN (${kinds.map(() => '?').join(',')}) ORDER BY r.line`, ...scope, ...kinds);
        return rows;
    }

    /** Transitive callers/dependents (BFS over reverse edges), confidence multiplied along paths. */
    dependents(startIds, { depth = 3, maxNodes = 300, minConf = 0.3, kinds = DEP_KINDS } = {}) {
        const seen = new Map(); // id -> { depth, conf, via, kind, sites }
        const fileLevel = new Map(); // path -> { depth, conf, via, sites } for module-level references
        const overflow = new Set();  // dependents beyond maxNodes: counted, not expanded
        let frontier = [];
        for (const id of startIds) {
            seen.set(id, { depth: 0, conf: 1, via: null });
            frontier.push({ id, conf: 1 });
        }
        // overrides / implementations of a changed method must keep matching its signature
        for (const id of startIds) {
            const sym = this.sym(id);
            if (!sym || sym.is_static || sym.kind !== 'method') continue;
            for (const m of this.#subtypeMembers(sym)) {
                if (seen.has(m.id)) continue;
                seen.set(m.id, { depth: 1, conf: 0.9, via: id, kind: 'override', sites: [] });
                frontier.push({ id: m.id, conf: 0.9 });
            }
        }
        for (let d = 1; d <= depth && frontier.length; d++) {
            const next = [];
            for (const { id, conf } of frontier) {
                const sym = this.sym(id);
                const targets = [id];
                if (sym && !sym.is_static && (sym.kind === 'method' || sym.kind === 'property')) for (const s of this.#supertypeMembers(sym)) targets.push(s.id);
                // a constructor is invoked through its class: `new Foo()` / `Foo()` (Python)
                if (isConstructor(sym) && sym.parent_id != null) targets.push(sym.parent_id);
                const rows = this.store.all(`SELECT r.src_id, r.conf, r.kind, r.line, r.dst_id, r.recv, f.path, f.is_test FROM refs r JOIN files f ON f.id = r.file_id
                    WHERE r.dst_id IN (${targets.map(() => '?').join(',')}) AND r.kind IN (${kinds.map(() => '?').join(',')})`, ...targets, ...kinds);
                const rank = (r) => (EXAMPLE_PATH.test(r.path) ? 2 : r.is_test ? 1 : 0);
                rows.sort((a, b) => rank(a) - rank(b));
                for (const r of rows) {
                    // through the class only its instantiations reach the constructor
                    if (r.dst_id !== id && isConstructor(sym) && r.dst_id === sym.parent_id && r.kind !== 'call' && r.kind !== 'new') continue;
                    // `super().m()` runs exactly the parent's m, never this override (it is static dispatch)
                    if (r.dst_id !== id && r.recv === 'super') continue;
                    const c = conf * r.conf;
                    if (c < minConf) continue;
                    if (r.src_id == null) {
                        const prev = fileLevel.get(r.path);
                        if (!prev) fileLevel.set(r.path, { depth: d, conf: c, via: id, sites: [r.line] });
                        else { if (prev.conf < c) Object.assign(prev, { depth: d, conf: c, via: id }); if (prev.sites.length < 20) prev.sites.push(r.line); }
                        continue;
                    }
                    const prev = seen.get(r.src_id);
                    if (prev) {
                        if (prev.via === id && prev.sites && prev.sites.length < 20) prev.sites.push({ path: r.path, line: r.line });
                        if (prev.conf >= c) continue;
                    }
                    if (!prev && seen.size >= maxNodes + startIds.length) { overflow.add(r.src_id); continue; } // count, don't expand
                    seen.set(r.src_id, { depth: prev ? Math.min(prev.depth, d) : d, conf: c, via: id, kind: r.kind, sites: prev?.via === id ? prev.sites : [{ path: r.path, line: r.line }] });
                    if (!prev) next.push({ id: r.src_id, conf: c });
                }
            }
            frontier = next;
        }
        for (const s of startIds) seen.delete(s);
        return { nodes: seen, fileLevel, truncated: overflow.size > 0, overflow: overflow.size };
    }

    /** Members this method overrides/implements (up) and members overriding it (down). */
    methodFamily(sym) {
        // one of each: a type can reach the same interface twice (embedded by name, and satisfied by its methods)
        const load = (list) => [...new Set(list.map(x => x.id))].map(id => this.sym(id)).filter(Boolean);
        return { up: load(this.#supertypeMembers(sym)), down: load(this.#subtypeMembers(sym)) };
    }

    /** Unbound same-name call sites that may be uses of a symbol (see #unboundSameName). */
    unboundFor(id, opts = {}) {
        const sym = this.sym(id);
        if (!sym) return { total: 0, plausible: [], typeNames: [] };
        return this.#unboundSameName(sym, [id, ...this.overloads(sym)], opts);
    }

    // ── impact ───────────────────────────────────────────────────────────────────
    /** Symbols overlapping the working-tree diff (git), as impact seeds. */
    diffSeeds(base = 'HEAD') {
        if (!isRevision(base)) return { error: `Not a git revision: ${base}`, seeds: [], files: [] };
        const r = gitSync(this.root, ['diff', '--relative', '-U0', '--no-color', base, '--'], { maxBuffer: 1 << 28 });
        if (r.status !== 0) return { error: (r.stderr || 'git diff failed').trim(), seeds: [], files: [] };
        const changes = new Map();
        let file = null;
        for (const line of r.stdout.split('\n')) {
            if (line.startsWith('+++ ')) { file = diffHeaderPath(line); continue; }
            const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
            if (h && file) {
                const start = Number(h[1]), len = h[2] === undefined ? 1 : Number(h[2]);
                (changes.get(file) ?? changes.set(file, []).get(file)).push([start, Math.max(start, start + len - 1)]);
            }
        }
        const untracked = gitSync(this.root, ['ls-files', '-z', '--others', '--exclude-standard']);
        for (const f of (untracked.stdout || '').split('\0').filter(Boolean)) if (!changes.has(f)) changes.set(f, [[1, 1e9]]);
        const seeds = new Set();
        for (const [f, ranges] of changes) {
            for (const [a, b] of ranges) {
                const rows = this.store.all(`SELECT s.id, s.start_line, s.end_line, s.kind FROM symbols s JOIN files fl ON fl.id = s.file_id WHERE fl.path = ? AND s.start_line <= ? AND s.end_line >= ?`, f, b, a);
                // innermost symbols only
                const inner = rows.filter(x => !rows.some(y => y.id !== x.id && y.start_line >= x.start_line && y.end_line <= x.end_line && (y.end_line - y.start_line) < (x.end_line - x.start_line)));
                for (const x of inner) seeds.add(x.id);
            }
        }
        return { seeds: [...seeds], files: [...changes.keys()] };
    }

    /** Files that historically change together with the given files (git log, bounded). */
    coChange(files, { commits = 400, limit = 8 } = {}) {
        if (!this._cochange || this._cochangeAt < Date.now() - 600_000) {
            const r = gitSync(this.root, ['log', `-n${commits}`, '--name-only', '--relative', '--pretty=format:%x00'], { maxBuffer: 1 << 28 });
            const counts = new Map(); const pair = new Map();
            if (r.status === 0) {
                for (const block of r.stdout.split('\0')) {
                    const fs_ = [...new Set(block.split('\n').map(s => s.trim()).filter(Boolean))];
                    if (fs_.length < 2 || fs_.length > 40) { for (const f of fs_) counts.set(f, (counts.get(f) ?? 0) + 1); continue; }
                    for (const f of fs_) counts.set(f, (counts.get(f) ?? 0) + 1);
                    for (const a of fs_) for (const b of fs_) if (a !== b) { const k = a + '\0' + b; pair.set(k, (pair.get(k) ?? 0) + 1); }
                }
            }
            this._cochange = { counts, pair };
            this._cochangeAt = Date.now();
        }
        const { counts, pair } = this._cochange;
        const agg = new Map();
        for (const f of files) {
            const n = counts.get(f) ?? 0;
            if (!n) continue;
            for (const [k, v] of pair) {
                if (!k.startsWith(f + '\0')) continue;
                const other = k.slice(f.length + 1);
                if (files.includes(other) || v < 2) continue;
                const score = v / n;
                const prev = agg.get(other);
                if (!prev || prev.score < score) agg.set(other, { file: other, together: v, of: n, score });
            }
        }
        return [...agg.values()].sort((a, b) => b.score - a.score || b.together - a.together).slice(0, limit);
    }

    /**
     * Callables that past commits changed together with the given ones (the history walk, src/index/history.mjs), the
     * likeliest first: each commit they share counts, and counts less the more callables it changed. A ranking of
     * where to look, not a rule: most of what it names was not part of any given change (asking for two shared
     * commits halves what the first five find and makes them no likelier to be right).
     */
    coChangedSymbols(ids, { limit = 5 } = {}) {
        const seeds = new Set(), asked = [];
        for (const id of ids) {
            const d = this.store.get(`SELECT d.id, d.path, d.qname FROM symbols s JOIN files f ON f.id = s.file_id JOIN hist_docs d ON d.path = f.path AND d.qname = s.qname WHERE s.id = ?`, id);
            if (d) { seeds.add(d.id); asked.push(d); }
        }
        // a commit inside a function is also a commit of the function around it (the walk counts it for both): one that
        // holds, or is held by, the one asked about did not change "with" it
        const nested = (s) => asked.some(a => a.path === s.path && (s.qname.startsWith(`${a.qname}.`) || a.qname.startsWith(`${s.qname}.`)));
        if (!seeds.size) return [];
        const score = new Map();
        const mine = new Set();
        for (const doc of seeds) for (const r of this.store.all('SELECT c FROM hist_touch WHERE doc = ?', doc)) mine.add(r.c);
        for (const c of mine) {
            const docs = this.store.all('SELECT doc FROM hist_touch WHERE c = ?', c);
            const w = 1 / Math.log2(1 + docs.length);
            for (const { doc } of docs) {
                if (seeds.has(doc)) continue;
                const e = score.get(doc) ?? { doc, score: 0, together: 0 };
                e.score += w; e.together++;
                score.set(doc, e);
            }
        }
        const out = [];
        for (const e of [...score.values()].sort((a, b) => b.score - a.score || a.doc - b.doc)) {
            const s = this.store.get(`SELECT s.id, s.qname, s.start_line, f.path, d.commits FROM hist_docs d JOIN files f ON f.path = d.path JOIN symbols s ON s.file_id = f.id AND s.qname = d.qname
                WHERE d.id = ? ORDER BY s.start_line LIMIT 1`, e.doc);
            if (!s || ids.includes(s.id) || nested(s)) continue;
            out.push({ ...s, together: e.together });
            if (out.length >= limit) break;
        }
        return out;
    }

    /** Tests related to files by naming convention (foo.ts ↔ foo.test.ts / test_foo.py / foo_test.go), in a language that can test them. */
    conventionTests(files) {
        const out = new Set();
        for (const f of files) {
            const base = path.posix.basename(f).replace(/\.[^.]+$/, '');
            const stem = base.replace(/\.(test|spec)$/, '');
            const lang = this.store.get('SELECT lang FROM files WHERE path = ?', f)?.lang;
            const rows = this.store.all(`SELECT path, lang FROM files WHERE is_test = 1 AND (path LIKE ? OR path LIKE ? OR path LIKE ? OR path LIKE ? OR path LIKE ?)`,
                `%/${stem}.test.%`, `%/${stem}.spec.%`, `%test_${stem}.%`, `%/${stem}_test.%`, `%/${stem}Test.%`);
            // the same component ported to another language has a test of the same name
            for (const r of rows) if (!lang || r.lang === lang || (familyOf(lang) && familyOf(r.lang) === familyOf(lang))) out.add(r.path);
        }
        return [...out];
    }

    // ── maps ─────────────────────────────────────────────────────────────────────
    /** Symbols ranked by (personalized) centrality, grouped by file. */
    rankedSymbols({ focusIds = null, pathPrefix = null, limit = 400 } = {}) {
        let scores;
        if (focusIds?.length) {
            const pers = new Map(focusIds.map(id => [id, 1]));
            scores = computeCentrality(this.store, { personalization: pers, graph: loadGraph(this.store) });
        } else scores = this.centrality();
        const rows = this.store.all(`SELECT s.id, s.name, s.qname, s.kind, s.parent_id, s.start_line, s.end_line, s.sig, s.exported, f.path, f.is_test
            FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind NOT IN ('variable','field','property','constant','selector','keyframes')`);
        const filtered = rows.filter(r => !r.is_test && (!pathPrefix || r.path.startsWith(pathPrefix)));
        filtered.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || a.id - b.id);
        return filtered.slice(0, limit).map(r => ({ ...r, score: scores.get(r.id) ?? 0 }));
    }

    stats() {
        const c = (sql) => this.store.get(sql)?.n ?? 0;
        const langs = this.store.all('SELECT lang, COUNT(*) AS n FROM files GROUP BY lang ORDER BY n DESC');
        return {
            root: this.root,
            files: c('SELECT COUNT(*) n FROM files'),
            symbols: c('SELECT COUNT(*) n FROM symbols'),
            refs: c('SELECT COUNT(*) n FROM refs'),
            resolved: c('SELECT COUNT(*) n FROM refs WHERE dst_id IS NOT NULL'),
            exact: c('SELECT COUNT(*) n FROM refs WHERE conf >= 0.9'),
            langs,
            lastSync: this.lastSyncStats,
            watcher: this.watcherHealthy,
        };
    }
}

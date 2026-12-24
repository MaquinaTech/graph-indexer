/**
 * Persistent index store (node:sqlite, WAL). Every fact is owned by exactly one file, so
 * re-indexing a file is "delete its rows, insert the new ones" — the Glean model, which keeps
 * incremental updates simple and correct.
 */
import fs from 'node:fs';
import path from 'node:path';

// node:sqlite prints an ExperimentalWarning on Node 22; it is noise on an MCP server's stderr.
const origEmit = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (msg && msg.includes('SQLite is an experimental feature')) return;
    return origEmit.call(this, warning, ...rest);
};
const { DatabaseSync } = await import('node:sqlite');

export const SCHEMA_VERSION = 15;

/**
 * A read-only connection for a lookup that must not hold its caller up: it never waits on another
 * process's lock (it fails instead), and the file is read as an untrusted one (see Store#harden).
 */
export function openReadOnly(dbPath) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.enableDefensive?.(true); } catch { /* older Node */ }
    db.exec('PRAGMA trusted_schema = OFF;');
    return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  lang TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  hash TEXT NOT NULL,
  lines INTEGER NOT NULL,
  package TEXT,
  is_test INTEGER NOT NULL DEFAULT 0,
  build_off INTEGER NOT NULL DEFAULT 0,    -- left out of a build that sets no tag of its own (Go: //go:build go_json)
  parse_errors INTEGER NOT NULL DEFAULT 0, -- regions the parser could not read (ERROR nodes)
  parse_error_lines TEXT,                   -- their [start, end] lines as JSON, the first 100
  indexed_at INTEGER NOT NULL,
  deps BLOB                                 -- what resolving this file's references read (sorted 32-bit key hashes): which changes elsewhere reach it
);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- ids are never reused: stable ids of re-indexed symbols are re-inserted explicitly
  file_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL,
  qname TEXT NOT NULL,
  kind TEXT NOT NULL,
  parent_id INTEGER,
  owner TEXT,
  start_line INTEGER NOT NULL, start_col INTEGER NOT NULL,
  end_line INTEGER NOT NULL, end_col INTEGER NOT NULL,
  name_line INTEGER NOT NULL, name_col INTEGER NOT NULL,
  sig TEXT, doc TEXT, type TEXT,
  exported INTEGER NOT NULL DEFAULT 0,  -- 1 by its declaration; 2 by a list or as the default (JS/TS: under which name is in the imports table)
  visibility TEXT,
  decorators TEXT,
  bases TEXT,
  ordinal INTEGER NOT NULL DEFAULT 0,
  is_static INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0 -- position in the file's extraction: with the path, the canonical order of definitions
);
CREATE INDEX IF NOT EXISTS symbols_file ON symbols(file_id);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(name_lc);
CREATE INDEX IF NOT EXISTS symbols_qname ON symbols(qname);
CREATE INDEX IF NOT EXISTS symbols_parent ON symbols(parent_id);
CREATE TABLE IF NOT EXISTS refs (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  src_id INTEGER,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  col INTEGER NOT NULL,
  recv TEXT,
  recv_type TEXT,
  dst_id INTEGER,
  conf REAL NOT NULL DEFAULT 0,
  ncand INTEGER NOT NULL DEFAULT 0,
  argc INTEGER, -- arguments of a call or construction (-1: a spread makes it a lower bound), else NULL
  arg_types TEXT -- their static types where the language overloads by type (JSON: "int", "String", "?" unknown), else NULL
);
CREATE INDEX IF NOT EXISTS refs_file ON refs(file_id);
CREATE INDEX IF NOT EXISTS refs_dst ON refs(dst_id);
CREATE INDEX IF NOT EXISTS refs_src ON refs(src_id);
CREATE INDEX IF NOT EXISTS refs_name ON refs(name);
-- references that bind to nothing in the repository (a library's member, an untyped read): no answer
-- shows them, but a later change elsewhere can give them a target, so they are kept to be resolved again
CREATE TABLE IF NOT EXISTS refs_unbound (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  src_id INTEGER,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  col INTEGER NOT NULL,
  recv TEXT,
  recv_type TEXT,
  argc INTEGER,
  arg_types TEXT,
  -- Go: the interface from outside the repository the call goes through (net/http.Flusher), or '#id' of the type here that embeds
  -- one; on an 'inherit' row, one that the type src_id satisfies
  via TEXT
);
CREATE INDEX IF NOT EXISTS refs_unbound_file ON refs_unbound(file_id);
CREATE INDEX IF NOT EXISTS refs_unbound_via ON refs_unbound(name) WHERE via IS NOT NULL;
CREATE TABLE IF NOT EXISTS imports (
  file_id INTEGER NOT NULL,
  source TEXT,
  imported TEXT,
  local TEXT,
  reexport TEXT, -- the name it is handed on under; with no source, a definition of this file handed out so (export { impl as api })
  wildcard INTEGER NOT NULL DEFAULT 0,
  line INTEGER,
  target_file_id INTEGER,
  target_dir TEXT,
  target_path TEXT
);
CREATE INDEX IF NOT EXISTS imports_file ON imports(file_id);
CREATE INDEX IF NOT EXISTS imports_target ON imports(target_file_id);
CREATE TABLE IF NOT EXISTS fields (
  file_id INTEGER NOT NULL,
  owner_qname TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fields_file ON fields(file_id);
CREATE INDEX IF NOT EXISTS fields_owner ON fields(owner_qname);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
  name, qname, sig, doc, path, body,
  tokenize = 'porter unicode61 remove_diacritics 2',
  content = '', contentless_delete = 1
);
-- semantic channel (optional, src/search/vectors.mjs): one int8 vector per definition, filled lazily
CREATE TABLE IF NOT EXISTS vectors (
  symbol_id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  scale REAL NOT NULL,
  v BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS vectors_file ON vectors(file_id);
CREATE TABLE IF NOT EXISTS vec_files (file_id INTEGER PRIMARY KEY, hash TEXT NOT NULL);
-- documentation sections (Markdown headings), apart from code so prose never shifts code's BM25 statistics
CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
  name, body,
  tokenize = 'porter unicode61 remove_diacritics 2',
  content = '', contentless_delete = 1
);
-- what the history says about a callable (src/index/history.mjs): the words of the commits that wrote or rewrote
-- its lines. A callable is named by path and qualified name, so its history outlives a re-index of its file.
CREATE TABLE IF NOT EXISTS hist_docs (id INTEGER PRIMARY KEY, path TEXT NOT NULL, qname TEXT NOT NULL, commits INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS hist_docs_name ON hist_docs(path, qname);
-- which focused commits (numbered as the walk met them) changed which callable: what else a commit changed with it
CREATE TABLE IF NOT EXISTS hist_touch (doc INTEGER NOT NULL, c INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS hist_touch_doc ON hist_touch(doc);
CREATE INDEX IF NOT EXISTS hist_touch_c ON hist_touch(c);
-- rowid = hist_docs.id * 4 + how focused the commits are (0: one or two files, 1: a few, 2: many)
CREATE VIRTUAL TABLE IF NOT EXISTS hist_fts USING fts5(
  body,
  tokenize = 'porter unicode61 remove_diacritics 2',
  content = '', contentless_delete = 1
);
-- one document per file (rowid = files.id): file-level relevance for hierarchical ranking
CREATE VIRTUAL TABLE IF NOT EXISTS file_fts USING fts5(
  path, body,
  tokenize = 'porter unicode61 remove_diacritics 2',
  content = '', contentless_delete = 1
);
`;

// What a cold build leaves out while it writes: indexes that only queries and later edits read
// (the build looks rows up by file, which stays indexed). Each is created once, over the finished rows.
const LATE_INDEXES = ['symbols_file', 'symbols_name', 'symbols_qname', 'symbols_parent', 'refs_dst', 'refs_src', 'refs_name', 'imports_target', 'fields_owner', 'fields_file'];
const INDEX_SQL = new Map([...SCHEMA.matchAll(/CREATE INDEX IF NOT EXISTS (\w+) ON [^;]+;/g)].map(m => [m[1], m[0]]));
// pages the write-ahead log may hold before it is copied into the database: a cold build rewrites the
// same btree pages many times, and a long log copies each of them once
const BULK_CHECKPOINT_PAGES = 32768;
const CHECKPOINT_PAGES = 1000;

/** Is this the error of a file that is no database, or a damaged one? */
export const damaged = (e) => /not a database|malformed|vtable constructor failed/i.test(e?.message ?? '');

export class Store {
    /**
     * An index.db the repository shipped is not trusted: defensive mode refuses the statements that
     * can corrupt the file (writable_schema, …) and an untrusted schema may not call functions.
     */
    #harden() {
        try { this.db.enableDefensive?.(true); } catch { /* older Node */ }
        this.db.exec('PRAGMA trusted_schema = OFF;');
    }

    constructor(dbPath) {
        this.path = dbPath;
        this.stmts = new Map();
        this.writes = new Map(); // write statements (see run)
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        let bad = this.#openable();
        if (bad || this.#outdated()) {
            // schema changed: rebuild from scratch (the index is a cache of the source tree). One process replaces the file,
            // and another that came for the same looks again once it is its turn: the file there by then is the new one
            try { this.db?.close(); } catch { /* closed */ }
            const free = this.#lock(5000);
            try {
                bad = this.#openable(true);
                if (bad || this.#outdated()) {
                    try { this.db?.close(); } catch { /* closed */ }
                    for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbPath + suffix); } catch { /* none */ } }
                    this.#open();
                }
                this.#create();
            } finally { free(); }
        } else {
            try { this.#create(); } catch (e) { if (!damaged(e)) throw e; this.replace(); }
        }
    }

    /**
     * Open the file; true when it is no database, or a damaged one: a cache, so it is written again. One that another process
     * is replacing gives an I/O error (its log goes from under it): it is opened again under the lock, a few times.
     */
    #openable(held = false) {
        for (let tries = 40; ; tries--) {
            try { this.#open(); this.db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get(); return false; }
            catch (e) {
                if (damaged(e)) return true;
                if (!/disk I\/O error/i.test(e.message) || !tries) throw e;
                try { this.db?.close(); } catch { /* closed */ }
                if (!held) return true;
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
            }
        }
    }

    #open() {
        this.db = new DatabaseSync(this.path);
        // (the time to wait for another process comes first: the change of journal mode takes a lock too)
        this.db.exec('PRAGMA busy_timeout = 5000;');
        this.#harden();
        // (of several processes that open a new file, SQLite refuses the change to all but one at once, without waiting)
        for (const until = Date.now() + 5000; ;) {
            try { this.db.exec('PRAGMA journal_mode = WAL;'); break; }
            catch (e) { if (!/locked|busy/i.test(e.message) || Date.now() > until) throw e; }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        this.db.exec('PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -65536;');
    }

    #create() {
        this.db.exec(SCHEMA);
        this.setMeta('schema_version', String(SCHEMA_VERSION));
    }

    /** Replace a database found damaged once open with an empty one. */
    replace() {
        const free = this.#lock(5000);
        try {
            this.db.close();
            this.stmts.clear(); this.writes.clear();
            for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(this.path + suffix); } catch { /* none */ } }
            this.#open();
            this.#create();
        } finally { free(); }
    }

    #outdated() { const v = this.#schemaVersion(); return v !== null && v !== SCHEMA_VERSION; }

    /**
     * The lock that lets one process at a time replace or update the index: a transaction on a database of its own beside it,
     * which the system lets go of however the process that holds it ends. Returns what frees it, or null when it is taken; where
     * there can be none (a folder that takes no locks) nothing is held, and an update still notices another (see Indexer).
     */
    #tryLock() {
        if (this.path === ':memory:') return () => {};
        try {
            this.lockDb ??= new DatabaseSync(this.path + '-lock');
            this.lockDb.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
            return () => { try { this.lockDb.exec('ROLLBACK'); } catch { /* closed */ } };
        } catch (e) { return /locked|busy/i.test(e.message) ? null : () => {}; }
    }
    #lock(maxMs) {
        const until = Date.now() + maxMs, wait = new Int32Array(new SharedArrayBuffer(4));
        for (;;) {
            const free = this.#tryLock();
            if (free) return free;
            if (Date.now() > until) return () => {};
            Atomics.wait(wait, 0, 0, 25);
        }
    }
    /** The lock of an update, waited for without holding the process: once whoever holds it has written nothing for `maxMs`, the update goes on without it. */
    async lockUpdate(maxMs = 60_000) {
        const written = () => { try { return this.db.prepare('PRAGMA data_version').get()?.data_version; } catch { return null; } };
        let until = Date.now() + maxMs, seen = written();
        for (;;) {
            const free = this.#tryLock();
            if (free) return free;
            if (Date.now() > until) {
                const now = written();
                if (now === seen) return () => {};
                seen = now; until = Date.now() + maxMs;
            }
            await new Promise(r => setTimeout(r, 25));
        }
    }

    #schemaVersion() {
        try {
            const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
            return row ? Number(row.value) : null;
        } catch { return null; }
    }

    /** Cached prepared statement. */
    q(sql) {
        let s = this.stmts.get(sql);
        if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
        return s;
    }

    all(sql, ...params) { return this.q(sql).all(...params); }
    get(sql, ...params) { return this.q(sql).get(...params); }
    /**
     * A write. Its statement reads integers as BigInt: what SQLite reports as the last inserted rowid after a write to an FTS5
     * table can be one of FTS5's own (its segment rowids pass 2^53), and Node 26 throws for an integer a number cannot hold.
     * The ids this code inserts are small: `lastInsertRowid` is turned back into a number by whoever reads it.
     */
    run(sql, ...params) {
        let s = this.writes.get(sql);
        if (!s) { s = this.db.prepare(sql); s.setReadBigInts(true); this.writes.set(sql, s); }
        return s.run(...params);
    }

    tx(fn) {
        this.db.exec('BEGIN IMMEDIATE'); // (one that began as a read could not wait for another writer)
        try { const r = fn(); this.db.exec('COMMIT'); return r; }
        catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
    }

    /** Several reads of one state: what another process commits meanwhile is not seen by half of them. */
    snapshot(fn) {
        this.db.exec('BEGIN');
        try { return fn(); } finally { this.db.exec('COMMIT'); }
    }

    /**
     * A cold build: rows are inserted into tables with fewer indexes and a longer log, which is
     * cheaper than keeping every index up to date row by row. `bulk(false)` puts them back; an
     * index left out by a build that stopped is created when the store is next opened (SCHEMA).
     */
    bulk(on) {
        for (const name of LATE_INDEXES) this.db.exec(on ? `DROP INDEX IF EXISTS ${name}` : INDEX_SQL.get(name));
        this.db.exec(`PRAGMA wal_autocheckpoint = ${on ? BULK_CHECKPOINT_PAGES : CHECKPOINT_PAGES}`);
    }

    /** Drop every indexed fact but keep the database (the index is a cache of the source tree). */
    reset() {
        this.tx(() => {
            for (const t of ['files', 'symbols', 'refs', 'refs_unbound', 'imports', 'fields', 'vectors', 'vec_files', 'hist_docs', 'hist_touch']) this.db.exec(`DELETE FROM ${t}`);
            this.db.exec("DELETE FROM meta WHERE key LIKE 'hist_%'");
            this.db.exec("INSERT INTO fts(fts) VALUES ('delete-all')");
            this.db.exec("INSERT INTO file_fts(file_fts) VALUES ('delete-all')");
            this.db.exec("INSERT INTO doc_fts(doc_fts) VALUES ('delete-all')");
            this.db.exec("INSERT INTO hist_fts(hist_fts) VALUES ('delete-all')");
        });
    }

    getMeta(key) { return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null; }
    setMeta(key, value) { this.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value); }

    close() { for (const db of [this.db, this.lockDb]) { try { db?.close(); } catch { /* closed */ } } }
}

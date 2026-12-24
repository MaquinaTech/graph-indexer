/**
 * Minimal, dependency-free MCP server over stdio (newline-delimited JSON-RPC 2.0).
 *
 * Supports both protocol generations:
 *   - handshake-based (2024-11-05 … 2025-11-25): initialize → notifications/initialized → requests
 *   - stateless 2026-07-28: every request carries `_meta["io.modelcontextprotocol/protocolVersion"]`
 *     and `server/discover` advertises versions, capabilities and instructions.
 * Only tools are exposed: read-only ones and `rename_symbol`, which writes when asked to apply
 * (not at all when the server is started read-only). stdout carries protocol messages exclusively;
 * logs go to stderr.
 */
import { safeText } from '../util/safe-text.mjs';
import readline from 'node:readline';
import { TOOLS, LEGACY_TOOLS, SERVER_INSTRUCTIONS, READ_ONLY_INSTRUCTIONS, callTool, normalizeArgs, readOnlyTool } from './tools.mjs';
import { NO_ROOT_MESSAGE } from './roots.mjs';

const ROOTS_WAIT_MS = 3_000;    // how long a call waits for the client to say which folder is open; the answer is followed whenever it comes

const MAX_ITEMS = 100;          // an array argument with no maxItems of its own
const MAX_STRING = 200_000;     // a string argument (an issue pasted as a query is long, not this long)

/**
 * The arguments as the tool's schema bounds them: numbers clamped to minimum/maximum, arrays cut
 * to maxItems (else MAX_ITEMS), strings to MAX_STRING. A client is not trusted to respect the schema,
 * and `depth: 1e9` or ten thousand queries would otherwise hold the server.
 */
export function boundArgs(schema, raw, cut = null) {
    const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
    const props = schema?.properties ?? {};
    const str = (v) => (typeof v === 'string' && v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v);
    for (const [k, v] of Object.entries(args)) {
        const p = props[k];
        // a number sent as text ("100000") is clamped like a number, not passed through unbounded
        if (p && (p.type === 'integer' || p.type === 'number') && v != null) {
            const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
            let n = Number.isFinite(x) ? x : (p.default ?? p.minimum ?? 0);
            if (p.type === 'integer') n = Math.trunc(n);
            if (p.minimum != null) n = Math.max(p.minimum, n);
            if (p.maximum != null) n = Math.min(p.maximum, n);
            args[k] = n;
        } else if (Array.isArray(v)) {
            const max = p?.maxItems ?? MAX_ITEMS;
            if (v.length > max) cut?.push(`note: only the first ${max} of the ${v.length} ${k} were looked at; ask about the rest in another call.`);
            args[k] = v.slice(0, max).map(str);
        }
        else args[k] = str(v);
    }
    return args;
}

/** SQLite's busy or locked: another process is writing the index. */
export const isBusy = (e) => e?.errcode === 5 || e?.errcode === 6 || /database is (locked|busy)|SQLITE_BUSY/i.test(String(e?.message ?? ''));

export const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_HANDSHAKE = '2025-11-25';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';

// MCP Apps (SEP-1865, spec 2026-01-26): a client that lists this extension and the HTML profile renders
// `ui://` resources next to a tool's result. Nothing below happens for a client that does not.
const UI_EXTENSION = 'io.modelcontextprotocol/ui';
const UI_MIME = 'text/html;profile=mcp-app';
const UI_URI = 'ui://graph-indexer/view';
const UI_TOOLS = new Set(['find_references', 'call_graph', 'change_impact', 'check_changes']);
const UI_MODEL_KEY = 'graph-indexer/view'; // in the result's `_meta`: for the view only, never added to the model's context

export class McpServer {
    /**
     * `intel` is the open index; or pass `openRoot(roots)` instead, and the server opens the index
     * once it knows which folder the client has open (MCP roots, asked for after the handshake),
     * falling back to the working directory. `openRoot` resolves to `{ intel, ready, close }`, or null
     * when there is no folder it may index; it is called again when the client's roots change. The
     * server calls `close()` for an index it has moved away from, once its last call has finished.
     *
     * `followRoots: false` serves one folder whatever the client has open (--repo): `openRoot()` is
     * called without asking for roots, once the client goes quiet for `openAfterMs` or at the first
     * tool call, so the handshake is answered first. Opening holds the event loop (0.5–3 s on a large
     * index, up to SQLite's busy timeout while another process writes it), and a client that hears
     * nothing for a few seconds restarts the server and then gives up on it.
     *
     * `repos` ([{ name, root }]) serves a folder of projects instead (a workspace, a task's clones):
     * every tool takes `repo`, the checkout's name under the folder, and `openRepo(root)` (resolving
     * like `openRoot`) opens that checkout's own index the first time it is asked about. `moreRepos`:
     * the folder holds more checkouts than `repos`, which are not served. `findRepos()` looks for them
     * again (`{ checkouts, more }`) when a call names none of them: one cloned since the start.
     */
    constructor({ intel = null, openRoot = null, followRoots = true, openAfterMs = 300, repos = null, moreRepos = false, findRepos = null, openRepo = null, name = 'graph-indexer', version = '0.0.0', log = () => {}, ready = Promise.resolve(), readOnly = false, noRoot = NO_ROOT_MESSAGE }) {
        // the open index and what is running on it: a call keeps the slot it started on until it ends
        this.slot = intel ? { intel, ready, inflight: 0, retired: false, close: null } : null;
        this.retiredSlots = new Map();        // intel -> slot, moved away from and not closed yet
        this.switching = Promise.resolve();   // folder switches run one after another
        this.openRoot = intel ? null : openRoot;
        this.followRoots = !!followRoots;
        this.openAfterMs = openAfterMs;
        this.openTimer = null;
        this.repos = repos?.length ? repos : null;
        this.moreRepos = !!moreRepos;
        this.findRepos = findRepos;
        this.openRepo = openRepo;
        this.repoSlots = new Map();    // root -> the slot of a checkout of `repos`, while it opens a promise of it
        this.clientCaps = {};
        this.pending = new Map();      // our requests to the client (roots/list) by id
        this.nextId = 0;
        this.choosing = null;          // the first choice of folder, once started
        this.changing = null;          // the last change of folder the client announced, while it is not followed yet
        this.asked = 0;                // roots/list requests made; an answer older than the one followed is dropped
        this.followed = 0;
        this.openError = null;         // why the folder could not be opened, until a call has been told
        this.readOnly = !!readOnly;    // no tool writes: `rename_symbol` lists its edits
        this.info = { name, version };
        this.log = log;
        this.noRoot = noRoot;          // what a call is told when there is no folder to index
        this.negotiated = null;
        this.cancelled = new Set();
        this.out = process.stdout;
        this.ui = false;               // the client negotiated MCP Apps
        this.uiPage = null;
    }

    listen(input = process.stdin, output = process.stdout) {
        this.out = output;
        const rl = readline.createInterface({ input, crlfDelay: Infinity });
        this.#openWhenQuiet();
        rl.on('line', (line) => {
            this.#openWhenQuiet();
            const text = line.trim();
            if (!text) return;
            let msg;
            try { msg = JSON.parse(text); } catch { this.#send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
            for (const m of Array.isArray(msg) ? msg : [msg]) {
                this.handling = (this.handling ?? 0) + 1;
                this.#handle(m).finally(() => { this.handling--; this.#maybeEnd(); });
            }
        });
        // a call in flight when the client closes its side still gets its answer
        rl.on('close', () => { this.closing = true; this.#maybeEnd(); });
        return this;
    }

    #maybeEnd() { if (this.closing && !this.handling) this.onClose?.(); }

    /** Without roots to follow, the folder is opened once the client has said nothing for a moment (or at the first call). */
    #openWhenQuiet() {
        if (!this.openRoot || this.followRoots || this.choosing) return;
        clearTimeout(this.openTimer);
        this.openTimer = setTimeout(() => this.#chooseRoot(), this.openAfterMs);
    }

    #instructions() {
        let text = this.readOnly ? READ_ONLY_INSTRUCTIONS(SERVER_INSTRUCTIONS) : SERVER_INSTRUCTIONS;
        if (!this.repos) return text;
        text = text.replace(/^An exact, live index of this repository's structure/, 'An exact, live index of the structure of each checkout in this folder of projects');
        // the one place the checkouts are listed up front: the tools' schemas stay the same size however many there are
        const n = this.repos.length;
        const head = `Every tool takes \`repo\`: the checkout to ask, by its folder here (${this.moreRepos ? `the first ${n} in name order; the folder holds more, which are not served` : n}): `;
        const more = `, … (a call without \`repo\` lists all ${n})`;
        let names = this.repos.map(r => r.name).join(', ');
        const room = 2048 - text.length - head.length - 2;
        if (names.length > room) names = names.slice(0, Math.max(0, names.lastIndexOf(', ', room - more.length))) + more;
        return `${head}${names}.\n${text}`.slice(0, 2048);
    }

    /** The checkouts served, as a call that names none of them is told. */
    #reposText() {
        const names = this.repos.map(r => r.name).join(', ');
        return this.moreRepos
            ? `The first ${this.repos.length} checkouts in this folder, in name order: ${names}. It holds more, which are not served.`
            : `The checkouts in this folder: ${names}.`;
    }

    /** The tool as listed in a folder of projects: `repo` names the checkout it asks (the instructions list them, not each tool). */
    #withRepo(t) {
        if (!this.repos) return t;
        const repo = { type: 'string', description: 'The checkout to ask: its folder here, as the server instructions list them.' };
        return { ...t, inputSchema: { ...t.inputSchema, properties: { repo, ...t.inputSchema.properties }, required: ['repo', ...(t.inputSchema.required ?? [])] } };
    }

    #send(obj) { this.out.write(JSON.stringify(obj) + '\n'); }
    #result(id, result) { if (id !== undefined && id !== null && !this.cancelled.has(id)) this.#send({ jsonrpc: '2.0', id, result }); this.cancelled.delete(id); }
    #error(id, code, message, data) { if (id !== undefined) this.#send({ jsonrpc: '2.0', id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } }); }

    #requestVersion(params) {
        return params?._meta?.[META_VERSION] ?? this.negotiated ?? null;
    }

    async #handle(msg) {
        if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
            if (msg && msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) { // a response to our request
                const p = this.pending.get(msg.id);
                if (p) { this.pending.delete(msg.id); p(msg); }
                return;
            }
            this.#error(msg?.id ?? null, -32600, 'Invalid Request');
            return;
        }
        const { id, method, params } = msg;
        const isNotification = id === undefined;
        if (method === 'notifications/cancelled') { if (params?.requestId !== undefined) this.cancelled.add(params.requestId); return; }
        if (method === 'notifications/initialized') { if (this.openRoot && this.followRoots && !this.choosing) this.#chooseRoot(); return; }
        if (method === 'notifications/roots/list_changed') { if (this.openRoot && this.followRoots) { if (this.choosing) this.#rootsChanged(); else this.#chooseRoot(); } return; }
        if (isNotification) return; // progress, …

        const reqVersion = params?._meta?.[META_VERSION];
        if (reqVersion && !SUPPORTED_VERSIONS.includes(reqVersion) && method !== 'initialize') {
            this.#error(id, -32022, `Unsupported protocol version: ${reqVersion}`, { supported: SUPPORTED_VERSIONS, requested: reqVersion });
            return;
        }
        // 2026-07-28 results say whether they are complete (or need more input from the client);
        // a client of that version ignores a result without it
        const stateless = this.#requestVersion(params) === '2026-07-28' || method === 'server/discover';
        const done = (res) => this.#result(id, stateless ? { resultType: 'complete', ...res } : res);
        try {
            switch (method) {
                case 'initialize': {
                    const requested = params?.protocolVersion;
                    const version = SUPPORTED_VERSIONS.includes(requested) && requested !== '2026-07-28' ? requested : LATEST_HANDSHAKE;
                    this.negotiated = version;
                    this.clientCaps = params?.capabilities && typeof params.capabilities === 'object' ? params.capabilities : {};
                    this.ui = Array.isArray(this.clientCaps.extensions?.[UI_EXTENSION]?.mimeTypes) && this.clientCaps.extensions[UI_EXTENSION].mimeTypes.includes(UI_MIME);
                    done({
                        protocolVersion: version,
                        capabilities: { tools: { listChanged: false }, ...(this.ui ? { resources: {}, extensions: { [UI_EXTENSION]: {} } } : {}) },
                        serverInfo: { ...this.info, title: 'graph-indexer — code graph & search' },
                        instructions: this.#instructions(),
                    });
                    return;
                }
                case 'server/discover':
                    done({
                        supportedVersions: SUPPORTED_VERSIONS,
                        capabilities: { tools: { listChanged: false } },
                        instructions: this.#instructions(),
                        ttlMs: 3_600_000,
                        cacheScope: 'private',
                        _meta: { 'io.modelcontextprotocol/serverInfo': this.info },
                    });
                    return;
                case 'ping':
                    done({});
                    return;
                case 'tools/list': {
                    const res = { tools: TOOLS.map(t => this.#withRepo(this.readOnly ? readOnlyTool(t) : t)).map(({ name, title, description, inputSchema, annotations, _meta }) => {
                        // both spellings: `_meta.ui.resourceUri` and the older flat key some hosts still read
                        const meta = this.ui && UI_TOOLS.has(name) ? { ..._meta, ui: { resourceUri: UI_URI, visibility: ['model', 'app'] }, 'ui/resourceUri': UI_URI } : _meta;
                        return { name, title, description, inputSchema, annotations, ...(meta ? { _meta: meta } : {}) };
                    }) };
                    if (this.#requestVersion(params) === '2026-07-28') Object.assign(res, { ttlMs: 3_600_000, cacheScope: 'private' });
                    done(res);
                    return;
                }
                case 'tools/call': {
                    const name = params?.name;
                    const tool = TOOLS.find(t => t.name === name) ?? LEGACY_TOOLS.find(t => t.name === name);
                    if (!tool) { this.#error(id, -32602, `Unknown tool: ${name}`); return; }
                    let given = params?.arguments, repo = null;
                    if (this.repos) {
                        // in a folder of projects `repo` names the checkout; the tool itself never sees it
                        const { repo: repoName, ...rest } = given && typeof given === 'object' && !Array.isArray(given) ? given : {};
                        given = rest;
                        repo = this.repos.find(r => r.name === repoName);
                        if (!repo && this.findRepos) {
                            // a checkout cloned since the start, or one gone: looked for again before failing
                            ({ checkouts: this.repos, more: this.moreRepos } = this.findRepos());
                            repo = this.repos.find(r => r.name === repoName);
                        }
                        if (!repo) {
                            const unknown = !repoName ? 'Missing required argument(s): repo.'
                                : this.moreRepos ? `No checkout named "${repoName}" among the first ${this.repos.length} in this folder; it holds more, which are not served, and "${repoName}" may be one of them.`
                                : `No checkout named "${repoName}" here.`;
                            done({ content: [{ type: 'text', text: safeText(`${unknown} ${this.#reposText()}`) }], isError: true });
                            return;
                        }
                    }
                    // other names for an argument are read as it before anything is found missing
                    const named = normalizeArgs(name, given);
                    const cut = []; // (what an over-long list leaves out is said with the answer)
                    const args = boundArgs(tool.inputSchema, named.args, cut);
                    const missing = (tool.inputSchema.required ?? []).filter(k => args[k] === undefined || args[k] === null || args[k] === '' || (Array.isArray(args[k]) && !args[k].length));
                    if (missing.length) {
                        const props = Object.keys(tool.inputSchema.properties ?? {});
                        const takes = props.map(k => (tool.inputSchema.required?.includes(k) ? `${k} (required)` : k)).join(', ');
                        done({ content: [{ type: 'text', text: [...named.notes, `Missing required argument(s): ${missing.join(', ')}. ${name} takes: ${takes}.`].join('\n') }], isError: true });
                        return;
                    }
                    let slot = null;
                    try {
                        if (this.openRoot) {
                            const waiting = await this.#folderSettled();
                            if (waiting) { done({ content: [{ type: 'text', text: waiting }], isError: true }); return; }
                        }
                        // the index this call runs on is fixed here: a later switch of folders retires it, but only closes it after this call
                        slot = repo ? await this.#repoSlot(repo) : this.slot;
                        if (!slot) {
                            const why = this.openError;
                            // the next call tries again (with one folder, #folderSettled sees to it, and calls made together are all told why)
                            if (this.followRoots) { this.openError = null; if (why) this.choosing = null; }
                            done({ content: [{ type: 'text', text: why ? safeText(`graph-indexer: the index of the project folder could not be opened: ${why}`) : this.noRoot }], isError: true });
                            return;
                        }
                        slot.inflight++;
                        const intel = slot.intel;
                        const note = await this.#awaitReady(slot);
                        try { await intel.ensureFresh(); } catch (e) {
                            // the last edits are not in the index yet: an answer from it could say "Complete" without them
                            if (!isBusy(e)) throw e;
                            throw new Error(`another process is writing the index, and it does not have the last edits yet (${e.message}); try again in a moment`);
                        }
                        const text = await callTool(intel, name, args, { readOnly: this.readOnly });
                        // (said again with the folder known: an argument that only names it is not worth a note)
                        const lead = [note, ...cut, ...normalizeArgs(name, given, { root: intel.root }).notes].filter(Boolean).join('\n');
                        const result = { content: [{ type: 'text', text: safeText(lead ? `${lead}\n${text}` : text) }] };
                        if (this.ui && UI_TOOLS.has(name)) {
                            // the view's data rides in `_meta` (not `content`, not `structuredContent`): hosts pass it to the view only
                            try { const { modelForTool } = await import('../viz/model.mjs'); const model = await modelForTool(intel, name, args, { compact: true }); if (model) result._meta = { [UI_MODEL_KEY]: model }; } catch (err) { this.log(`view model for ${name} failed: ${err.message}`); }
                        }
                        done(result);
                    } catch (err) {
                        this.log(`tool ${name} failed: ${err.stack || err.message}`);
                        done({ content: [{ type: 'text', text: safeText(`graph-indexer error in ${name}: ${err.message}`) }], isError: true });
                    } finally { if (slot?.inflight > 0) { slot.inflight--; this.#maybeClose(slot); } }
                    return;
                }
                case 'resources/list':
                    done({ resources: this.ui ? [{ uri: UI_URI, name: 'graph_indexer_view', title: 'graph-indexer view', description: 'Interactive view of references, call graph, change impact and check results.', mimeType: UI_MIME }] : [] });
                    return;
                case 'resources/read': {
                    if (!this.ui || params?.uri !== UI_URI) { this.#error(id, -32002, `Resource not found: ${params?.uri}`, { uri: params?.uri }); return; }
                    if (!this.uiPage) { const { renderPage } = await import('../viz/page.mjs'); this.uiPage = renderPage([], { mode: 'app', version: this.info.version }); }
                    done({ contents: [{ uri: UI_URI, mimeType: UI_MIME, text: this.uiPage, _meta: { ui: { prefersBorder: true } } }] });
                    return;
                }
                case 'resources/templates/list': done({ resourceTemplates: [] }); return;
                case 'prompts/list': done({ prompts: [] }); return;
                case 'logging/setLevel': done({}); return;
                case 'completion/complete': done({ completion: { values: [], hasMore: false } }); return;
                default:
                    this.#error(id, -32601, `Method not found: ${method}`);
            }
        } catch (err) {
            this.log(`request ${method} failed: ${err.stack || err.message}`);
            this.#error(id, -32603, `Internal error: ${err.message}`);
        }
    }

    /** A request to the client; resolves to its response, whenever it comes. */
    #request(method, params) {
        const id = `gi-${++this.nextId}`;
        return new Promise((resolve) => {
            this.pending.set(id, resolve);
            this.#send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
        });
    }

    /** The slot of a checkout of `repos`, opened the first time it is asked about. A failed opening is tried again by the next call. */
    async #repoSlot({ name, root }) {
        let slot = this.repoSlots.get(root);
        if (!slot) {
            slot = Promise.resolve().then(() => this.openRepo(root)).then((o) => ({ intel: o.intel, ready: o.ready ?? Promise.resolve(), inflight: 0, retired: false, close: o.close ?? null }));
            this.repoSlots.set(root, slot);
            slot.catch((err) => { this.repoSlots.delete(root); this.log(`opening the index of ${root} failed: ${err.stack || err.message}`); });
        }
        try { return await slot; } catch (err) { throw new Error(`the index of ${name} could not be opened (${err.message}); the next call tries again`); }
    }

    /** The client's roots, or null when it has none to give (no capability, an error). Waits for as long as the client takes. */
    async #listRoots() {
        if (!this.followRoots || !this.clientCaps?.roots) return null;
        const res = await this.#request('roots/list');
        return Array.isArray(res?.result?.roots) ? res.result.roots : null;
    }

    /**
     * Opens the index for `roots`, one switch at a time: a second notification waits for the first. `seq` is the number
     * of the request the roots answered: one that was already followed by a later answer is dropped. null from `openRoot`
     * (no folder it may index) retires the open index, so that no call is answered from the folder the client has left.
     */
    #open(roots, seq = 0) {
        const run = this.switching.then(async () => {
            if (seq && seq < this.followed) return null;
            if (!seq && this.followed) return null; // the client's own answer came first
            if (seq) this.followed = seq;
            const opened = await this.openRoot(roots);
            this.openError = null;
            const old = this.slot;
            if (!opened?.intel) {
                if (old) { this.slot = null; old.retired = true; this.retiredSlots.set(old.intel, old); this.#maybeClose(old); }
                return opened;
            }
            if (opened.intel === old?.intel) return opened;
            // back to an index that was retired but not closed yet: take it again, its pending close is called off
            const back = this.retiredSlots.get(opened.intel);
            if (back) { this.retiredSlots.delete(opened.intel); back.retired = false; this.slot = back; }
            else this.slot = { intel: opened.intel, ready: opened.ready ?? Promise.resolve(), inflight: 0, retired: false, close: opened.close ?? null };
            if (old) { old.retired = true; this.retiredSlots.set(old.intel, old); this.#maybeClose(old); }
            return opened;
        });
        this.switching = run.catch(() => {});
        return run;
    }

    /** Closes an index nothing uses any more: moved away from, no call running on it, its first index settled. */
    #maybeClose(slot) {
        if (!slot.retired || slot.inflight > 0 || slot.closing) return;
        slot.closing = true;
        // closing the database under a first index that is still running would fail it
        Promise.resolve(slot.ready).catch(() => {}).then(() => {
            slot.closing = false;
            if (slot.retired && slot.inflight === 0) { this.retiredSlots.delete(slot.intel); slot.close?.(); }
        });
    }

    /** Asks for the roots and follows the answer, whenever it comes: the folder the client names is the one served. */
    #follow({ change = false } = {}) {
        const seq = ++this.asked;
        return (async () => {
            try {
                const roots = await this.#listRoots();
                if (!roots && change) return;   // an answer that says nothing leaves the folder as it is
                await this.#open(roots, seq);
            } catch (err) {
                this.log(`opening the index failed: ${err.stack || err.message}`);
                if (seq >= this.followed) {
                    this.openError = err.message;
                    const old = this.slot;
                    if (old) { this.slot = null; old.retired = true; this.retiredSlots.set(old.intel, old); this.#maybeClose(old); }
                }
            }
        })();
    }

    /** Picks the folder once: after the handshake, or at the first tool call of a client without one. */
    #chooseRoot() {
        clearTimeout(this.openTimer);
        this.choosing ??= this.#follow();
        return this.choosing;
    }

    /** The client opened other folders: follow it when that moves the index to another repository. */
    #rootsChanged() {
        const mine = this.changing = this.#follow({ change: true }).finally(() => { if (this.changing === mine) this.changing = null; });
        return mine;
    }

    /**
     * Before a call: waits, for a while, for the client to say which folder is open (or has changed to). null when it is
     * known; otherwise what the call is waiting for. The first answer of a client that never gives one is made up for by the
     * working directory's repository, and followed if it comes later.
     */
    async #folderSettled() {
        const within = async (p) => { let t; const ok = await Promise.race([p.then(() => true), new Promise(r => { t = setTimeout(() => r(false), ROOTS_WAIT_MS); })]); clearTimeout(t); return ok; };
        const waiting = (what) => `graph-indexer: ${what}; the answer comes from the folder the client names, so try again in a moment.`;
        // one folder, whatever the client has open: its opening is waited for, however long the index takes to open
        if (!this.followRoots) {
            // an opening that failed before this call is tried again: what stopped it may be gone
            if (!this.slot && this.openError) { this.openError = null; this.choosing = null; }
            if (!this.slot) await this.#chooseRoot();
            return null;
        }
        if (this.changing && !await within(this.changing)) return waiting('the client said that its open folders changed and has not yet answered which they are now');
        if (!this.slot && !this.openError) {
            if (!await within(this.#chooseRoot()) && !this.followed) {
                // no answer yet: the working directory's repository, until the client's answer replaces it
                this.log('the client has not answered roots/list; using the working directory until it does');
                await this.#open(null).catch((err) => { this.log(`opening the index failed: ${err.stack || err.message}`); this.openError = err.message; });
                if (!this.slot && !this.openError) return waiting('the client has not said which folder is open');
            }
        }
        return null;
    }

    /** Wait for the initial index; on very large repos answer from the partial index after a while. */
    async #awaitReady(slot) {
        let done = false;
        const t = new Promise(r => setTimeout(() => r('timeout'), 45_000));
        const res = await Promise.race([slot.ready.then(() => { done = true; return 'ready'; }), t]);
        if (res === 'timeout' && !done) {
            const p = slot.intel.progress;
            return `note: the initial index is still being built${p ? ` (${p.done}/${p.total} files)` : ''}; results may be incomplete.`;
        }
        return null;
    }
}

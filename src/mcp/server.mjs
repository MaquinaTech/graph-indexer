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
import { TOOLS, LEGACY_TOOLS, SERVER_INSTRUCTIONS, READ_ONLY_INSTRUCTIONS, callTool, readOnlyTool } from './tools.mjs';
import { NO_ROOT_MESSAGE } from './roots.mjs';

const ROOTS_WAIT_MS = 3_000;    // a client that announced roots but does not answer roots/list

const MAX_ITEMS = 100;          // an array argument with no maxItems of its own
const MAX_STRING = 200_000;     // a string argument (an issue pasted as a query is long, not this long)

/**
 * The arguments as the tool's schema bounds them: numbers clamped to minimum/maximum, arrays cut
 * to maxItems (else MAX_ITEMS), strings to MAX_STRING. A client is not trusted to respect the schema,
 * and `depth: 1e9` or ten thousand queries would otherwise hold the server.
 */
export function boundArgs(schema, raw) {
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
        } else if (Array.isArray(v)) args[k] = v.slice(0, p?.maxItems ?? MAX_ITEMS).map(str);
        else args[k] = str(v);
    }
    return args;
}

export const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_HANDSHAKE = '2025-11-25';
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';

export class McpServer {
    /**
     * `intel` is the open index; or pass `openRoot(roots)` instead, and the server opens the index
     * once it knows which folder the client has open (MCP roots, asked for after the handshake),
     * falling back to the working directory. `openRoot` resolves to `{ intel, ready }`, or null
     * when there is no folder it may index; it is called again when the client's roots change.
     */
    constructor({ intel = null, openRoot = null, name = 'graph-indexer', version = '0.0.0', log = () => {}, ready = Promise.resolve(), readOnly = false }) {
        this.intel = intel;
        this.openRoot = intel ? null : openRoot;
        this.clientCaps = {};
        this.pending = new Map();      // our requests to the client (roots/list) by id
        this.nextId = 0;
        this.choosing = null;          // the first choice of folder, once started
        this.readOnly = !!readOnly;    // no tool writes: `rename_symbol` lists its edits
        this.info = { name, version };
        this.log = log;
        this.ready = ready;            // resolves when the initial index is usable
        this.negotiated = null;
        this.cancelled = new Set();
        this.inflight = 0;
        this.out = process.stdout;
    }

    listen(input = process.stdin, output = process.stdout) {
        this.out = output;
        const rl = readline.createInterface({ input, crlfDelay: Infinity });
        rl.on('line', (line) => {
            const text = line.trim();
            if (!text) return;
            let msg;
            try { msg = JSON.parse(text); } catch { this.#send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
            if (Array.isArray(msg)) { for (const m of msg) this.#handle(m); } else this.#handle(msg);
        });
        rl.on('close', () => this.onClose?.());
        return this;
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
        if (method === 'notifications/initialized') { if (this.openRoot && !this.choosing) this.#chooseRoot(); return; }
        if (method === 'notifications/roots/list_changed') { if (this.openRoot && this.choosing) this.#rootsChanged(); return; }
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
                    done({
                        protocolVersion: version,
                        capabilities: { tools: { listChanged: false } },
                        serverInfo: { ...this.info, title: 'graph-indexer — code graph & search' },
                        instructions: this.readOnly ? READ_ONLY_INSTRUCTIONS(SERVER_INSTRUCTIONS) : SERVER_INSTRUCTIONS,
                    });
                    return;
                }
                case 'server/discover':
                    done({
                        supportedVersions: SUPPORTED_VERSIONS,
                        capabilities: { tools: { listChanged: false } },
                        instructions: this.readOnly ? READ_ONLY_INSTRUCTIONS(SERVER_INSTRUCTIONS) : SERVER_INSTRUCTIONS,
                        ttlMs: 3_600_000,
                        cacheScope: 'private',
                        _meta: { 'io.modelcontextprotocol/serverInfo': this.info },
                    });
                    return;
                case 'ping':
                    done({});
                    return;
                case 'tools/list': {
                    const res = { tools: TOOLS.map(t => (this.readOnly ? readOnlyTool(t) : t)).map(({ name, title, description, inputSchema, annotations, _meta }) => ({ name, title, description, inputSchema, annotations, ...(_meta ? { _meta } : {}) })) };
                    if (this.#requestVersion(params) === '2026-07-28') Object.assign(res, { ttlMs: 3_600_000, cacheScope: 'private' });
                    done(res);
                    return;
                }
                case 'tools/call': {
                    const name = params?.name;
                    const tool = TOOLS.find(t => t.name === name) ?? LEGACY_TOOLS.find(t => t.name === name);
                    if (!tool) { this.#error(id, -32602, `Unknown tool: ${name}`); return; }
                    const args = boundArgs(tool.inputSchema, params?.arguments);
                    const missing = (tool.inputSchema.required ?? []).filter(k => args[k] === undefined || args[k] === null || args[k] === '');
                    if (missing.length) {
                        done({ content: [{ type: 'text', text: `Missing required argument(s): ${missing.join(', ')}.` }], isError: true });
                        return;
                    }
                    this.inflight++;
                    try {
                        if (!this.intel && this.openRoot) await (this.choosing ?? this.#chooseRoot());
                        if (!this.intel) { done({ content: [{ type: 'text', text: NO_ROOT_MESSAGE }], isError: true }); return; }
                        const intel = this.intel;
                        const note = await this.#awaitReady();
                        await intel.ensureFresh();
                        const text = await callTool(intel, name, args, { readOnly: this.readOnly });
                        done({ content: [{ type: 'text', text: safeText(note ? `${note}\n${text}` : text) }] });
                    } catch (err) {
                        this.log(`tool ${name} failed: ${err.stack || err.message}`);
                        done({ content: [{ type: 'text', text: safeText(`graph-indexer error in ${name}: ${err.message}`) }], isError: true });
                    } finally { this.inflight--; }
                    return;
                }
                case 'resources/list': done({ resources: [] }); return;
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

    /** A request to the client; resolves to its response, or null after `ms` without one. */
    #request(method, params, ms) {
        const id = `gi-${++this.nextId}`;
        return new Promise((resolve) => {
            const t = setTimeout(() => { this.pending.delete(id); resolve(null); }, ms);
            this.pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
            this.#send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
        });
    }

    /** The client's roots, or null when it has none to give (no capability, an error, no answer). */
    async #listRoots() {
        if (!this.clientCaps?.roots) return null;
        const res = await this.#request('roots/list', undefined, ROOTS_WAIT_MS);
        return Array.isArray(res?.result?.roots) ? res.result.roots : null;
    }

    async #open(roots) {
        const opened = await this.openRoot(roots);
        if (opened?.intel) { this.intel = opened.intel; this.ready = opened.ready ?? Promise.resolve(); }
        return opened;
    }

    /** Picks the folder once: after the handshake, or at the first tool call of a client without one. */
    #chooseRoot() {
        this.choosing ??= (async () => {
            try { await this.#open(await this.#listRoots()); } catch (err) { this.log(`opening the index failed: ${err.stack || err.message}`); }
        })();
        return this.choosing;
    }

    /** The client opened other folders: follow it when that moves the index to another repository. */
    async #rootsChanged() {
        await this.choosing;
        const roots = await this.#listRoots();
        if (!roots) return;
        try { await this.#open(roots); } catch (err) { this.log(`switching folders failed: ${err.stack || err.message}`); }
    }

    /** Wait for the initial index; on very large repos answer from the partial index after a while. */
    async #awaitReady() {
        let done = false;
        const t = new Promise(r => setTimeout(() => r('timeout'), 45_000));
        const res = await Promise.race([this.ready.then(() => { done = true; return 'ready'; }), t]);
        if (res === 'timeout' && !done) {
            const p = this.intel.progress;
            return `note: the initial index is still being built${p ? ` (${p.done}/${p.total} files)` : ''}; results may be incomplete.`;
        }
        return null;
    }
}

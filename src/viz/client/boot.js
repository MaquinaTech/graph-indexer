// ── boot: choose the first view, and in an MCP Apps host receive the model from the host ──────────
function firstView() {
    const want = HASH.get('view') || Q.get('view');
    const av = available();
    if (want && av.includes(want)) return want;
    return av.includes('reveal') ? 'reveal' : av[0];
}
function start() {
    buildTabs();
    const v = firstView();
    if (!v) { showEmpty(APP ? 'Waiting for the result of the tool call…' : 'Nothing to show.'); return; }
    setView(v, Number(HASH.get('i') || Q.get('i') || 0) || 0);
}
$('#export').title = 'Save the current view as a PNG';

if (APP) {
    // MCP Apps (SEP-1865): JSON-RPC over postMessage with the host that embeds this page
    const host = window.parent;
    let id = 0;
    const pendingReq = new Map();
    const send = (msg) => host.postMessage({ jsonrpc: '2.0', ...msg }, '*');
    const request = (method, params) => new Promise((res, rej) => { const i = ++id; pendingReq.set(i, { res, rej }); send({ id: i, method, params }); });
    const MODEL_KEY = 'graph-indexer/view';
    function adopt(result) {
        const model = result && (result._meta?.[MODEL_KEY] || result.structuredContent);
        if (!model || typeof model !== 'object' || !model.type) { showEmpty('Nothing to draw for this result: the text answer says why.'); return false; }
        for (const k of ['reveal', 'ripple']) M[k] = [];
        M.check = null; M.atlas = M.atlas || null;
        if (model.type === 'reveal' || model.type === 'ripple') M[model.type] = [model];
        else if (model.type === 'check') M.check = model;
        else return false;
        buildTabs();
        setView(model.type);
        return true;
    }
    window.addEventListener('message', (e) => {
        if (e.source !== host) return;
        const msg = e.data;
        if (!msg || msg.jsonrpc !== '2.0') return;
        if (msg.id != null && !msg.method) { const p = pendingReq.get(msg.id); if (p) { pendingReq.delete(msg.id); msg.error ? p.rej(msg.error) : p.res(msg.result); } return; }
        if (msg.method === 'ui/notifications/tool-result') adopt(msg.params);
        else if (msg.method === 'ui/notifications/tool-cancelled') { if (!available().length) showEmpty('The tool call was cancelled: there is no result to draw.'); }
        else if (msg.method === 'ui/notifications/host-context-changed') { /* the view keeps its own dark theme */ }
        else if (msg.method === 'ui/resource-teardown' && msg.id != null) send({ id: msg.id, result: {} });
        else if (msg.method === 'ping' && msg.id != null) send({ id: msg.id, result: {} });
    });
    document.body.classList.add('app');
    showEmpty('Waiting for the result of the tool call…');
    request('ui/initialize', {
        protocolVersion: '2026-01-26',
        appCapabilities: {},
        clientInfo: { name: 'graph-indexer-view', version: BOOT.version || '0' },
        appInfo: { name: 'graph-indexer-view', version: BOOT.version || '0' },
    }).then((init) => {
        // a host that fixes the height gets it; one that only caps it gets at most that
        const dim = init?.hostContext?.containerDimensions || {};
        const h = dim.height || (dim.maxHeight ? Math.min(560, dim.maxHeight) : 0);
        if (h) document.documentElement.style.setProperty('--app-h', `${Math.max(300, h)}px`);
        send({ method: 'ui/notifications/initialized' });
    }).catch(() => {});
    let lastH = 0;
    new ResizeObserver(() => { const h = Math.ceil(document.documentElement.scrollHeight); if (h !== lastH) { lastH = h; send({ method: 'ui/notifications/size-changed', params: { width: Math.ceil(document.documentElement.clientWidth), height: h } }); } }).observe(document.documentElement);
} else start();

/**
 * Serves one visualization page to the local browser: read-only, GET only, on 127.0.0.1 and a random
 * port, behind an unguessable token in the URL path. Nothing else is served (no other path, no
 * directory listing), nothing is cached, and the server closes itself after a while without requests.
 * The Host header is checked too, so a web page cannot reach it through a rebound DNS name.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { CSP } from './page.mjs';

export const IDLE_MS = 30 * 60_000;

const sameToken = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/**
 * @param {string} html  the page
 * @returns {Promise<{ url: string, port: number, token: string, close: () => Promise<void>, closed: Promise<void> }>}
 */
export async function serveViz(html, { idleMs = IDLE_MS, host = '127.0.0.1' } = {}) {
    const token = crypto.randomBytes(24).toString('base64url');
    const body = Buffer.from(html, 'utf8');
    let timer = null, port = 0, done;
    const closed = new Promise(r => { done = r; });
    const server = http.createServer((req, res) => {
        arm();
        const fail = (code, text, extra = {}) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra }); res.end(text + '\n'); };
        // only this machine, and only under the name we listen on (a rebound DNS name would carry another Host)
        const addr = req.socket.remoteAddress ?? '';
        if (!(addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1')) return fail(403, 'forbidden');
        if (!['127.0.0.1:' + port, 'localhost:' + port].includes(String(req.headers.host ?? '').toLowerCase())) return fail(403, 'forbidden');
        if (req.method !== 'GET') return fail(405, 'method not allowed', { Allow: 'GET' });
        let seg;
        try { seg = new URL(req.url ?? '/', 'http://x').pathname.split('/').filter(Boolean); } catch { return fail(400, 'bad request'); }
        if (seg.length !== 1 || !sameToken(seg[0] ?? '', token)) return fail(404, 'not found');
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store',
            'Content-Security-Policy': `${CSP}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
            'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
        });
        res.end(body);
    });
    server.keepAliveTimeout = 5_000;
    function arm() { clearTimeout(timer); timer = setTimeout(() => { close(); }, idleMs); timer.unref?.(); }
    function close() {
        clearTimeout(timer);
        return new Promise((resolve) => { server.close(() => { done(); resolve(); }); server.closeAllConnections?.(); });
    }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
    port = server.address().port;
    arm();
    return { url: `http://127.0.0.1:${port}/${token}/`, port, token, close, closed };
}

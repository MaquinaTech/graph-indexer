/**
 * The visualization as one self-contained HTML page: inline CSS and JavaScript, no network, no
 * external fonts or scripts. The data is embedded as JSON in a non-executing <script> with `<`
 * (and U+2028/U+2029) escaped, so no repository text can end the element or open a tag; the page's
 * script builds the DOM from it with textContent only; and a strict CSP meta forbids everything else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'client');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const SCRIPTS = ['core.js', 'gfx.js', 'reveal.js', 'ripple.js', 'check.js', 'atlas.js', 'boot.js'];

export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:";

/** JSON safe inside a <script> element: nothing in it can close the element, start a comment or break a JS line. */
export function jsonForScript(value) {
    return JSON.stringify(value).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
}

/** Groups loose models by type: { atlas, reveal: [], ripple: [], check }. */
export function groupModels(models) {
    const out = { atlas: null, reveal: [], ripple: [], check: null };
    for (const m of [models].flat()) {
        if (!m || typeof m !== 'object') continue;
        if (m.type === 'atlas') out.atlas = m;
        else if (m.type === 'check') out.check = m;
        else if (m.type === 'reveal' || m.type === 'ripple') out[m.type].push(m);
    }
    return out;
}

/**
 * @param models  one model or an array of them (atlas, reveal, ripple, check)
 * @param opts    mode: 'standalone' (default) or 'app' (an MCP Apps view: the host sends the model)
 * @returns {string} the page
 */
export function renderPage(models = [], { mode = 'standalone', title = 'graph-indexer', version = '' } = {}) {
    const data = { mode, version, models: groupModels(models) };
    const js = SCRIPTS.map(f => { try { return read(f); } catch { return ''; } }).join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${title.replace(/[<>&"]/g, c => `&#${c.charCodeAt(0)};`)}</title>
<style>${read('style.css')}</style>
</head>
<body${mode === 'app' ? ' class="app"' : ''}>
<div id="app">
<header>
  <div class="brand"><span class="orb" aria-hidden="true"></span><span class="bn">graph-indexer</span></div>
  <nav role="tablist" aria-label="Views"></nav>
  <span class="sp"></span>
  <input id="q" type="search" placeholder="Search files…" aria-label="Search files" style="display:none">
  <select id="pick" aria-label="Symbol" style="display:none"></select>
  <button class="btn" id="links" type="button" aria-pressed="true" style="display:none" title="Show or hide the filaments">Links</button>
  <button class="btn" id="replay" type="button" title="Replay the animation (R)">Replay</button>
  <button class="btn" id="export" type="button">PNG</button>
</header>
<main>
  <canvas id="gl" aria-hidden="true"></canvas>
  <canvas id="stage" tabindex="0" role="img" aria-label="graph-indexer visualization: arrow keys step through the items, R replays, 1 to 4 switch views"></canvas>
  <div id="list"></div>
  <div id="empty"></div>
  <div id="hud" aria-live="polite"></div>
  <div id="legend"></div>
  <aside id="panel" class="hidden" aria-label="Details"></aside>
  <div id="tip"></div>
  <div id="toast" role="status"></div>
</main>
</div>
<script type="application/json" id="gi-data">${jsonForScript(data)}</script>
<script>${js.replace(/<\/script/gi, '<\\/script')}</script>
</body>
</html>
`;
}

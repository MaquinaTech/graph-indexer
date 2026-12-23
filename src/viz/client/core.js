'use strict';
// graph-indexer viz: one page, four views (reveal, ripple, check, atlas). Everything shown is
// repository data, so the DOM is only ever built with textContent / createTextNode (never innerHTML).
const BOOT = JSON.parse(document.getElementById('gi-data').textContent);
const Q = new URLSearchParams(location.search);
const HASH = new URLSearchParams(location.hash.slice(1));
const REDUCED = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
const STATIC = Q.has('static') || HASH.has('static') || REDUCED;
const FIXED_T = HASH.has('t') ? parseFloat(HASH.get('t')) : (Q.has('t') ? parseFloat(Q.get('t')) : null);
const APP = BOOT.mode === 'app';
const COL = { bg: '#08090c', text: '#e9ebef', mut: '#98a0ac', dim: '#5d6470', accent: '#7ba5ff', accent2: '#a9c4ff', amber: '#f2b84b', teal: '#4fd1c5', violet: '#b69cf5', red: '#ff6b6b', green: '#6ee7a8' };

const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const easeOut = (t) => 1 - Math.pow(1 - clamp(t), 3);
const easeIO = (t) => { t = clamp(t); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
const basename = (p) => p.slice(p.lastIndexOf('/') + 1);
const plural = (n, w, p = w + 's') => `${n} ${n === 1 ? w : p}`;
const fmt = (n) => Math.round(n).toLocaleString('en-US');
const hash32 = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const rnd = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'style') e.style.cssText = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return e;
}
const $ = (s) => document.querySelector(s);
/** Text with every occurrence of `word` as a <mark>: built from text nodes, never parsed. */
function highlight(text, word) {
    const out = document.createDocumentFragment();
    if (!word) { out.append(text); return out; }
    let i = 0, j;
    while ((j = text.indexOf(word, i)) >= 0) {
        if (j > i) out.append(text.slice(i, j));
        out.append(el('mark', null, word));
        i = j + word.length;
    }
    if (i < text.length) out.append(text.slice(i));
    return out;
}
const loc = (p, l) => (l ? `${p}:${l}` : p);

// ── shell ───────────────────────────────────────────────────────────────────────
const M = BOOT.models || {};
const stage = $('#stage'), glc = $('#gl'), hud = $('#hud'), legend = $('#legend'), panel = $('#panel'), tip = $('#tip'), listEl = $('#list'), emptyEl = $('#empty');
let ctx = stage.getContext('2d');
const S = { w: 0, h: 0, dpr: 1, view: null, t0: performance.now(), sel: null, panelW: 0 };

function now() { if (FIXED_T != null && !isNaN(FIXED_T)) return FIXED_T; if (STATIC) return 1e3; return (performance.now() - S.t0) / 1000; }
let raf = 0;
function invalidate() { if (!raf) raf = requestAnimationFrame(tick); }
function tick() {
    raf = 0;
    const v = S.view;
    if (!v) return;
    let more = false;
    try { more = v.frame(now()); } catch (e) { console.error(e); }
    if (more && FIXED_T == null) invalidate();
}

function resize() {
    const r = stage.getBoundingClientRect();
    S.w = Math.max(1, Math.round(r.width)); S.h = Math.max(1, Math.round(r.height));
    S.dpr = Math.min(window.devicePixelRatio || 1, 3);
    for (const c of [stage, glc]) { c.width = Math.round(S.w * S.dpr); c.height = Math.round(S.h * S.dpr); }
    S.panelW = !panel.classList.contains('hidden') && S.w > 760 ? (APP ? 306 : 356) : 0;
    S.view?.resize?.();
    invalidate();
}
new ResizeObserver(resize).observe(stage);

function begin2d() { ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0); ctx.clearRect(0, 0, S.w, S.h); }
function showPanel(nodes) {
    panel.replaceChildren(...nodes.flat().filter(Boolean));
    panel.scrollTop = 0;
    if (S.w <= 760 && !showPanel.touched) { panel.classList.add('collapsed'); }
    const was = S.panelW;
    panel.classList.remove('hidden');
    S.panelW = S.w > 760 ? (APP ? 306 : 356) : 0;
    if (was !== S.panelW) { S.view?.resize?.(); invalidate(); }
    panelMore();
}
// a panel taller than the window says so: a fade at its foot, until the end is reached
function panelMore() { panel.dataset.more = panel.scrollHeight - panel.scrollTop - panel.clientHeight > 6 ? '1' : ''; }
panel.addEventListener('scroll', panelMore, { passive: true });
// on a narrow screen the panel is a sheet: tap it to open, tap its top edge to fold it again
panel.addEventListener('click', (e) => {
    if (S.w > 760) return;
    if (panel.classList.contains('collapsed')) { panel.classList.remove('collapsed', 'peek'); showPanel.touched = true; }
    else if (e.target === panel && e.offsetY < 30) { panel.classList.remove('peek'); panel.classList.add('collapsed'); showPanel.touched = true; }
    panelMore();
});
// a tap on a node opens the narrow-screen sheet to a peek, on that item
function openSheet() { if (S.w <= 760) { panel.classList.remove('collapsed'); panel.classList.add('peek'); showPanel.touched = true; panelMore(); } }
function hidePanel() { const was = S.panelW; panel.classList.add('hidden'); S.panelW = 0; if (was) { S.view?.resize?.(); invalidate(); } }
function setHud(...nodes) { hud.replaceChildren(...nodes.flat().filter(Boolean)); }
function setLegend(items) {
    // [colour, text, dashed?, 'line'?]: a dot for a point, a short stroke for a filament
    legend.replaceChildren(...items.map(([c, t, dashed, kind]) => el('span', null, el('i', { class: kind === 'line' ? 'ln' : null, style: kind === 'line' ? `background:${c}` : dashed ? `border:1.5px dashed ${c}` : `background:${c}` }), t)));
}
// the room a view leaves at the foot for the legend (it wraps to more lines in a narrow window)
const legendH = () => (legend.children.length && getComputedStyle(legend).display !== 'none' ? legend.offsetHeight + 26 : 30);
function showTip(x, y, title, text) {
    tip.replaceChildren(el('b', null, title), text ? el('span', null, text) : null);
    tip.style.display = 'block';
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(S.w - w - 8, x + 14)) + 'px';
    tip.style.top = Math.max(8, Math.min(S.h - h - 8, y + 16)) + 'px';
}
function hideTip() { tip.style.display = 'none'; }
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => { t.style.display = 'none'; }, 2200); }
function kv(rows) { return el('div', { class: 'kv' }, rows.flatMap(([k, v]) => [el('span', null, k), el('span', null, v)])); }
function row(color, text, n, onclick, dashed) {
    return el('div', { class: 'row', tabindex: 0, role: 'button', onclick, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onclick?.(e); } } },
        el('span', { class: 'd', style: dashed ? `border:1.5px dashed ${color}` : `background:${color}` }), el('span', { class: 't' }, text), n != null ? el('span', { class: 'n' }, String(n)) : null);
}
const pill = (cls, text) => el('span', { class: `pill ${cls}` }, text);

function roundRect(c, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}
function rgba(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }
function mix(a, b, t) { const x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16); const m = (s) => Math.round(lerp((x >> s) & 255, (y >> s) & 255, t)); return `rgb(${m(16)},${m(8)},${m(0)})`; }

// ── view registry, tabs ─────────────────────────────────────────────────────────
const VIEWS = {};
const available = () => ['atlas', 'reveal', 'ripple', 'check'].filter(k => k === 'atlas' ? !!M.atlas : (M[k] || []).length > 0 || (k === 'check' && M.check));
let cur = { name: null, idx: 0 };

function setView(name, idx = 0, { keepTime = false } = {}) {
    if (!VIEWS[name]) return;
    S.view?.leave?.();
    hideTip(); S.sel = null;
    cur = { name, idx };
    document.body.dataset.view = name;
    $('#export').style.display = name === 'check' ? 'none' : '';
    S.view = VIEWS[name];
    glc.style.display = name === 'atlas' ? 'block' : 'none';
    listEl.style.display = 'none'; emptyEl.style.display = 'none'; stage.style.display = 'block';
    if (!keepTime) S.t0 = performance.now();
    for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-selected', String(b.dataset.v === name));
    buildPicker();
    const model = name === 'atlas' ? M.atlas : name === 'check' ? M.check : M[name][idx];
    $('#replay').style.display = name === 'atlas' || name === 'check' ? 'none' : '';
    $('#q').style.display = name === 'atlas' ? '' : 'none';
    $('#links').style.display = name === 'atlas' ? '' : 'none';
    if (S.panelW === 0 && panel.classList.contains('hidden')) { /* views decide */ }
    S.view.enter(model);
    resize();
    focusShown();
    invalidate();
    if (!APP) { try { history.replaceState(null, '', `#view=${name}${idx ? `&i=${idx}` : ''}${HASH.has('static') ? '&static' : ''}${FIXED_T != null ? `&t=${FIXED_T}` : ''}`); } catch { /* sandboxed */ } }
}
function buildPicker() {
    const sel = $('#pick');
    sel.replaceChildren();
    const list = cur.name === 'atlas' || cur.name === 'check' ? [] : M[cur.name] || [];
    sel.style.display = list.length > 1 ? '' : 'none';
    list.forEach((m, i) => sel.append(el('option', { value: i, ...(i === cur.idx ? { selected: true } : {}) }, m.symbol ? m.symbol.qname : (m.label || `model ${i + 1}`))));
}
function buildTabs() {
    const nav = $('nav');
    nav.replaceChildren();
    const labels = { atlas: 'Atlas', reveal: 'Reveal', ripple: 'Ripple', check: 'Check' };
    const av = available();
    if (av.length < 2) return;
    for (const k of av) nav.append(el('button', { 'data-v': k, role: 'tab', 'aria-selected': 'false', onclick: () => setView(k) }, labels[k]));
}

// ── pointer plumbing ────────────────────────────────────────────────────────────
function pt(e) { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
stage.addEventListener('pointermove', (e) => { const p = pt(e); S.view?.move?.(p.x, p.y, e); });
stage.addEventListener('pointerdown', (e) => { const p = pt(e); stage.setPointerCapture?.(e.pointerId); S.view?.down?.(p.x, p.y, e); });
stage.addEventListener('pointerup', (e) => { const p = pt(e); S.view?.up?.(p.x, p.y, e); });
stage.addEventListener('pointercancel', (e) => { S.view?.cancel?.(e); });
stage.addEventListener('pointerleave', () => { hideTip(); S.view?.leaveStage?.(); });
stage.addEventListener('wheel', (e) => { if (S.view?.wheel) { e.preventDefault(); const p = pt(e); S.view.wheel(p.x, p.y, e); } }, { passive: false });
stage.addEventListener('contextmenu', (e) => { if (cur.name === 'atlas') e.preventDefault(); });
// the keys work wherever the focus is: on the canvas, or on the list or the message that replace it
function onKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') { replay(); return; }
    const av = available();
    if (e.key >= '1' && e.key <= String(av.length)) { setView(av[Number(e.key) - 1]); return; }
    S.view?.key?.(e);
}
for (const e of [stage, listEl, emptyEl]) e.addEventListener('keydown', onKey);
listEl.tabIndex = -1; emptyEl.tabIndex = -1;
/** Keeps the keyboard on whatever is showing: hiding the canvas must not leave the focus on nothing. */
function focusShown() { (stage.style.display !== 'none' ? stage : listEl.style.display !== 'none' ? listEl : emptyEl).focus({ preventScroll: true }); }

function replay() { S.t0 = performance.now(); S.view?.replay?.(); invalidate(); }
$('#replay').addEventListener('click', replay);
$('#pick').addEventListener('change', (e) => setView(cur.name, Number(e.target.value)));

// ── PNG export ──────────────────────────────────────────────────────────────────
// the headline and the legend are page elements: the exported image carries them too, as text
function paintHud(c) {
    const mono = 'ui-monospace,Menlo,monospace', sans = 'system-ui,-apple-system,sans-serif';
    c.textAlign = 'left'; c.textBaseline = 'alphabetic';
    let y = 36;
    for (const e of hud.children) {
        if (e.classList.contains('big')) {
            let x = 20; y += 30;
            for (const sp of e.querySelectorAll('span')) {
                const isNum = sp.classList.contains('num'), isArrow = sp.classList.contains('arrow');
                c.font = isNum ? `600 30px ${sans}` : isArrow ? `22px ${sans}` : `13px ${sans}`;
                c.fillStyle = isNum ? getComputedStyle(sp).color : isArrow ? COL.dim : COL.mut;
                c.fillText(sp.textContent, x, y); x += c.measureText(sp.textContent).width + (isNum ? 6 : 14);
            }
            y += 10;
        } else if (e.classList.contains('sym')) { c.font = `600 15px ${mono}`; c.fillStyle = COL.text; c.fillText(e.textContent, 20, y); y += 18; }
        else if (e.classList.contains('cap')) { c.font = `11px ${sans}`; c.fillStyle = COL.mut; c.fillText(e.textContent.toUpperCase(), 20, y); y += 8; }
        else { c.font = `12px ${sans}`; c.fillStyle = COL.mut; y += 8; let x = 20; for (const n of e.childNodes) { const t = n.textContent; c.fillStyle = n.nodeType === 1 && n.classList.contains('miss') ? COL.amber : COL.mut; c.fillText(t, x, y); x += c.measureText(t).width; } y += 6; }
    }
    let x = 20; const ly = S.h - 16; c.font = `11.5px ${sans}`;
    for (const sp of legend.children) {
        const i = sp.firstElementChild, cs = getComputedStyle(i), col = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : cs.borderTopColor;
        c.fillStyle = col;
        const ring = cs.backgroundColor === 'rgba(0, 0, 0, 0)' && !i.classList.contains('ln');
        if (i.classList.contains('ln')) c.fillRect(x, ly - 4, 16, 2);
        else if (ring) { c.strokeStyle = col; c.lineWidth = 1.4; c.setLineDash([2, 2]); c.beginPath(); c.arc(x + 4.5, ly - 3.5, 3.8, 0, Math.PI * 2); c.stroke(); c.setLineDash([]); }
        else { c.beginPath(); c.arc(x + 4.5, ly - 3.5, 4.5, 0, Math.PI * 2); c.fill(); }
        x += i.classList.contains('ln') ? 22 : 15;
        c.fillStyle = COL.mut; c.fillText(sp.textContent, x, ly); x += c.measureText(sp.textContent).width + 16;
    }
}
function exportPng() {
    try {
        S.view?.render?.(now());
        const w = stage.width, h = stage.height, dpr = S.dpr;
        const out = document.createElement('canvas'); out.width = w; out.height = h;
        const c = out.getContext('2d');
        c.fillStyle = COL.bg; c.fillRect(0, 0, w, h);
        if (cur.name === 'atlas') c.drawImage(glc, 0, 0, w, h);
        c.drawImage(stage, 0, 0);
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        paintHud(c);
        c.font = '600 12px system-ui,sans-serif'; c.textAlign = 'right'; c.fillStyle = 'rgba(233,235,239,.8)';
        c.fillText('graph-indexer', S.w - 18, S.h - 16);
        c.font = '11px system-ui,sans-serif'; c.fillStyle = 'rgba(152,160,172,.8)';
        c.fillText('exact · high · possibly missed: drawn as the index knows them', S.w - 18, S.h - 32);
        out.toBlob((b) => {
            if (!b) { toast('Could not export the image'); return; }
            const a = document.createElement('a');
            a.href = URL.createObjectURL(b);
            a.download = `graph-indexer-${cur.name}.png`;
            document.body.append(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 4000);
            toast('PNG saved');
        }, 'image/png');
    } catch (e) { toast('Export is not available here'); }
}
$('#export').addEventListener('click', exportPng);

function showEmpty(msg) { stage.style.display = 'none'; glc.style.display = 'none'; emptyEl.style.display = 'flex'; emptyEl.replaceChildren(el('div', null, msg)); hidePanel(); setHud(); setLegend([]); focusShown(); }

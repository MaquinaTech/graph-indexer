// ── Ripple: what changing a symbol reaches, in rings by distance ────────────────────────────────
VIEWS.ripple = (() => {
    let m, nodes, byId, center, rings, dup = new Set(), hover = null, hudEls, lastHud = '';
    const T = { start: 0.25, travel: 2.3 };

    function prep(model) {
        m = model;
        nodes = []; byId = new Map();
        const add = (o) => { o.i = nodes.length; o.kids = []; nodes.push(o); if (o.id != null) byId.set(o.id, o); return o; };
        let maxD = Math.max(1, ...m.levels.map(l => l.depth));
        for (const lv of m.levels) for (const n of lv.nodes) add({ k: 'caller', id: n.id, via: n.via, depth: n.depth, conf: n.conf, confidence: n.confidence, label: n.qname, path: n.path, line: n.line, kind: n.kind, sites: n.sites });
        for (const x of m.moduleUses) add({ k: 'module', via: null, depth: Math.min(maxD, x.depth || 1), conf: x.conf, label: `${basename(x.path)} (module level)`, path: x.path, line: x.line });
        for (const n of m.overrides) add({ k: 'override', id: n.id, via: null, depth: 1, conf: n.conf, label: n.qname, path: n.path, line: n.line });
        for (const x of m.inheritors) add({ k: 'inherit', via: null, depth: 1, conf: 1, label: x.qname, path: x.path, line: x.line });
        const outer = maxD + 1;
        const callersIn = new Map();
        for (const n of m.testCallers) (callersIn.get(n.path) ?? callersIn.set(n.path, []).get(n.path)).push(n.qname);
        for (const t of m.tests) add({ k: 'testfile', via: null, depth: outer, label: basename(t.path), path: t.path, names: t.names, calls: callersIn.get(t.path) || [] });
        for (const b of m.blind) for (const s of b.sites) add({ k: 'blind', via: null, depth: outer, label: `${basename(s.path)}:${s.line}`, path: s.path, line: s.line, recv: s.recv, why: b.kind, of: b.qname });
        maxD = outer;
        // tree
        // the same name in two places is shown with its file
        const seen = new Map();
        for (const n of nodes) if (n.k !== 'testfile' && n.k !== 'blind') seen.set(n.label, (seen.get(n.label) || 0) + 1);
        for (const n of nodes) n.name = n.path && seen.get(n.label) > 1 && n.k !== 'testfile' && n.k !== 'blind' ? `${n.label} · ${basename(n.path)}` : n.label;
        dup = new Set([...seen].filter(([, c]) => c > 1).map(([k]) => k));
        center = { kids: [], k: 'root' };
        for (const n of nodes) { const p = n.via != null ? byId.get(n.via) : null; n.parent = p && p !== n ? p : center; n.parent.kids.push(n); }
        const weight = (n) => (n.w = Math.max(1, n.kids.reduce((s, c) => s + weight(c), 0)));
        weight(center);
        const sectors = [['caller', 'module'], ['override', 'inherit'], ['testfile'], ['blind']].map(ks => center.kids.filter(n => ks.includes(n.k))).filter(a => a.length);
        // sectors share the circle by the square root of their size, and the callers (what the change is about) get at least half of it
        for (const s of sectors) s.w = Math.sqrt(Math.max(2, s.reduce((a, n) => a + n.w, 0)));
        const mainW = sectors[0] && ['caller', 'module'].includes(sectors[0][0].k) ? sectors[0].w : 0;
        const restW = sectors.reduce((a, s) => a + s.w, 0) - mainW;
        if (mainW && restW && mainW < restW) sectors[0].w = restW;
        const totalW = sectors.reduce((a, s) => a + s.w, 0);
        // a gap at the top keeps the ring labels clear of the nodes
        const GAP = 0.5;
        let a0 = -Math.PI / 2 + GAP / 2;
        const place = (list, from, to) => { // radial tree: each child gets a wedge in proportion to its subtree
            const sum = list.reduce((a, n) => a + n.w, 0);
            let a = from;
            for (const n of list) { const span = (to - from) * n.w / sum; n.a = a + span / 2; place(n.kids, a, a + span); a += span; }
        };
        for (const s of sectors) {
            const span = (Math.PI * 2 - GAP) * s.w / totalW;
            s.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : (x.line || 0) - (y.line || 0)));
            place(s, a0, a0 + span);
            a0 += span;
        }
        center.a = 0;
        const counts = {};
        for (const n of nodes) counts[n.depth] = (counts[n.depth] || 0) + 1;
        rings = { max: maxD, counts };
    }

    function layout() {
        const w = S.w - S.panelW, h = S.h;
        const narrow = S.w <= 760, top = narrow ? 184 : 186, bottom = h - Math.max(46, legendH()) - (narrow ? 34 : 0);   // the headline above, the legend below
        center.x = w / 2; center.y = (top + bottom) / 2;
        const maxR = Math.max(60, Math.min(w / 2 - (narrow ? 30 : 76), (bottom - top) / 2));
        const R0 = Math.min(86, maxR * 0.4);
        const step = rings.max > 1 ? (maxR - R0) / (rings.max - 1) : 0;
        rings.r = (d) => R0 + (d - 1) * step; rings.step = step || 99;
        rings.outerR = rings.r(rings.max);
        for (const n of nodes) {
            let r = rings.r(n.depth);
            // a crowded ring staggers its nodes in two radii
            const circ = Math.PI * 2 * r, per = circ / (rings.counts[n.depth] || 1);
            if (per < 15) r += (n.i % 2 ? 1 : -1) * Math.min(12, step * 0.28);
            n.r = r; n.x = center.x + Math.cos(n.a) * r; n.y = center.y + Math.sin(n.a) * r;
        }
        // where each label goes: outside its node, and moved up or down where another already is
        const taken = [];
        for (const n of nodes) {
            const ca = Math.cos(n.a), sa = Math.sin(n.a);
            n.align = ca > 0.25 ? 'left' : ca < -0.25 ? 'right' : 'center';
            n.lx = center.x + ca * (n.r + 12); n.ly = center.y + sa * (n.r + 12) + 4;
            // no longer than the room up to the edge; the member alone where its whole name does not fit
            const room = Math.min(34, Math.floor((n.align === 'left' ? w - n.lx : n.align === 'right' ? n.lx : 2 * Math.min(n.lx, w - n.lx)) / 6.7) - 1);
            const short = n.name.length > room ? n.name.split(' · ')[0].split('.').pop() : n.name;
            n.text = short.length > room ? short.slice(0, Math.max(3, room - 1)) + '…' : short;
            if (n.depth > 1 || n.k === 'testfile') continue;
            const wide = n.text.length * 6.7, from = n.align === 'left' ? n.lx : n.align === 'right' ? n.lx - wide : n.lx - wide / 2;
            const hits = () => taken.some(b => Math.abs(b.y - n.ly) < 13 && from < b.to + 6 && b.from < from + wide + 6);
            for (let i = 0; i < 12 && hits(); i++) n.ly += sa < 0 ? -13 : 13;
            taken.push({ from, to: from + wide, y: n.ly });
        }
    }

    function enter(model) {
        if (model.error) { m = null; nodes = []; rings = null; showEmpty(`Could not compute the impact: ${model.error}`); return; }
        prep(model);
        hover = null; lastHud = '';
        const t = m.totals;
        hudEls = { num: el('span', { class: 'num' }, '0'), unit: el('span', { class: 'unit' }, ''), sub: el('div', { class: 'sub' }, '') };
        setHud(el('div', { class: 'sym' }, m.symbol ? m.symbol.qname : m.label), el('div', { class: 'cap' }, 'what a change here reaches'),
            el('div', { class: 'big' }, el('div', { class: 'gi' }, hudEls.num, hudEls.unit)), hudEls.sub);
        void t;
        setLegend([[COL.accent, 'caller, exact'], [COL.accent, 'high', true], [COL.amber, 'uncertain, or possibly missed', true], [COL.violet, 'override or subclass'], [COL.teal, 'test file']]);
        showPanel(panelOverview());
        layout();
    }
    function leave() { hover = null; }

    const wave = (t) => (t - T.start) / T.travel * (rings.outerR + 60);
    const edgeColor = (n) => (n.k === 'test' || n.k === 'testfile' ? COL.teal : n.k === 'override' || n.k === 'inherit' ? COL.violet : (n.k === 'blind' || (n.conf != null && n.conf < 0.7)) ? COL.amber : COL.accent);

    function updateHud(t) {
        const tot = m.totals, rw = wave(t);
        const drawn = nodes.filter(n => n.k !== 'testfile' && n.k !== 'blind');
        const reached = drawn.filter(n => rw >= n.r).length;
        const key = `${reached}`;
        if (key === lastHud) return; lastHud = key;
        // the number is the tool's own count of affected symbols (the drawing holds only some of them): the wave counts up to it,
        // and a count the analysis stopped short of ends in "+"
        const all = m.affected ?? (tot.callers + tot.overrides + tot.inheritors + tot.modules);
        hudEls.num.textContent = reached >= drawn.length ? fmt(all) + (m.truncated ? '+' : '') : fmt(reached);
        hudEls.unit.textContent = `affected symbols`;
        const parts = [`callers up to ${m.depth} level${m.depth === 1 ? '' : 's'} away`];
        if (tot.overrides) parts.push(plural(tot.overrides, 'override'));
        if (tot.inheritors) parts.push(plural(tot.inheritors, 'subclass', 'subclasses'));
        parts.push(plural(tot.tests, 'test file'));
        const notDrawn = all - drawn.length;
        if (notDrawn > 0) parts.push(`${fmt(notDrawn)} not drawn`);
        hudEls.sub.replaceChildren(parts.join(' · '), '   ', pill(m.risk === 'high' ? 'high-risk' : m.risk, `${m.risk} risk`), blindParts());
    }

    function blindParts() {
        const pm = m.blind.filter(b => b.kind === 'possibly-missed').reduce((a, b) => a + b.n, 0), st = m.blind.filter(b => b.kind === 'string').reduce((a, b) => a + b.n, 0);
        const out = [];
        if (pm) out.push(`+${pm} possibly missed`);
        if (st) out.push(`${st} named in strings`);
        return out.length ? el('span', { class: 'miss' }, '  ' + out.join(' · ')) : '';
    }
    function chain(n) { const out = []; while (n && n !== center) { out.push(n); n = n.parent; } return out; }

    function render(t) {
        if (!m || !rings) return;
        begin2d();
        const c = ctx, rw = wave(t);
        const hl = hover ? new Set([hover, ...chain(hover)]) : null;
        const sel = S.sel; const hs = sel ? new Set([sel, ...chain(sel)]) : null;
        const lit = hs || hl;
        // rings
        c.lineWidth = 1;
        for (let d = 1; d <= rings.max; d++) {
            const r = rings.r(d), k = easeOut((rw - r + 30) / 60);
            c.strokeStyle = `rgba(255,255,255,${0.035 + 0.05 * k})`;
            c.beginPath(); c.arc(center.x, center.y, r, 0, Math.PI * 2); c.stroke();
        }
        // the wave front
        if (rw > 0) {
            const life = clamp(1 - Math.max(0, rw - rings.outerR) / 80);
            if (life > 0) {
                const g = c.createRadialGradient(center.x, center.y, Math.max(0, rw - 40), center.x, center.y, rw + 2);
                g.addColorStop(0, rgba(COL.accent, 0)); g.addColorStop(1, rgba(COL.accent, 0.13 * life));
                c.fillStyle = g; c.beginPath(); c.arc(center.x, center.y, rw + 2, 0, Math.PI * 2); c.fill();
                c.strokeStyle = rgba(COL.accent2, 0.5 * life); c.lineWidth = 1.2; c.beginPath(); c.arc(center.x, center.y, rw, 0, Math.PI * 2); c.stroke();
            }
        }
        if (!STATIC && t > T.start + T.travel + 0.5) { // a faint pulse every few seconds
            const ph = ((t - T.start - T.travel) % 4.2) / 4.2, r = ph * (rings.outerR + 30);
            c.strokeStyle = rgba(COL.accent, 0.18 * (1 - ph)); c.lineWidth = 1; c.beginPath(); c.arc(center.x, center.y, r, 0, Math.PI * 2); c.stroke();
        }
        // edges
        for (const n of nodes) {
            const p = n.parent, pr = p === center ? 0 : p.r;
            const prog = easeOut(clamp((rw - pr) / Math.max(20, n.r - pr)));
            n.p = easeOut(clamp((rw - n.r + 6) / 34));
            if (prog <= 0) continue;
            const px = p.x ?? center.x, py = p.y ?? center.y;
            const ex = lerp(px, n.x, prog), ey = lerp(py, n.y, prog);
            const on = lit ? lit.has(n) : true;
            const col = edgeColor(n), dashed = n.k === 'blind' || (n.conf != null && n.conf < 0.7);
            c.setLineDash(dashed ? [3, 4] : []);
            const faint = n.k === 'testfile' || n.k === 'blind';
            c.strokeStyle = rgba(col, (lit ? (on ? 0.9 : 0.05) : faint ? 0.06 : 0.28) * (dashed ? 0.8 : 1)); c.lineWidth = lit && on ? 1.6 : 1;
            c.beginPath(); c.moveTo(px, py);
            const mx = (px + ex) / 2, my = (py + ey) / 2, bend = 0.06 * Math.hypot(ex - px, ey - py), ang = Math.atan2(ey - py, ex - px) + Math.PI / 2;
            c.quadraticCurveTo(mx + Math.cos(ang) * bend, my + Math.sin(ang) * bend, ex, ey); c.stroke();
        }
        c.setLineDash([]);
        // nodes
        const labelAll = nodes.length <= 56;
        for (const n of nodes) {
            const k = n.p ?? 0;
            if (k <= 0.02) continue;
            const on = lit ? lit.has(n) : true;
            const col = edgeColor(n), a = clamp(k * 1.3) * (on ? 1 : 0.22);
            const s = (n.k === 'caller' ? 5 : 4.2) * (0.5 + 0.5 * easeOut(k)) * (hover === n || sel === n ? 1.45 : 1);
            n.sz = s;
            c.globalAlpha = a;
            const uncertain = n.k === 'blind' || (n.conf != null && n.conf < 0.7);
            if (n.k === 'override' || n.k === 'inherit') { c.beginPath(); c.moveTo(n.x, n.y - s * 1.5); c.lineTo(n.x + s * 1.5, n.y); c.lineTo(n.x, n.y + s * 1.5); c.lineTo(n.x - s * 1.5, n.y); c.closePath(); if (n.k === 'override') { c.fillStyle = col; c.fill(); } else { c.strokeStyle = col; c.lineWidth = 1.5; c.stroke(); } }
            else if (n.k === 'test' || n.k === 'testfile') { roundRect(c, n.x - s, n.y - s, s * 2, s * 2, 2); if (n.k === 'test') { c.fillStyle = col; c.fill(); } else { c.fillStyle = rgba(col, 0.15); c.fill(); c.strokeStyle = col; c.lineWidth = 1.3; c.stroke(); } }
            else if (n.k === 'module') { roundRect(c, n.x - s, n.y - s, s * 2, s * 2, 2); c.strokeStyle = col; c.lineWidth = 1.5; c.stroke(); }
            else {
                c.beginPath(); c.arc(n.x, n.y, s, 0, Math.PI * 2);
                if (uncertain) { c.fillStyle = rgba(col, 0.15); c.fill(); c.setLineDash([2.5, 2.2]); c.strokeStyle = col; c.lineWidth = 1.5; c.stroke(); c.setLineDash([]); }
                else if (n.conf < 0.9 && n.k === 'caller') { c.fillStyle = rgba(col, 0.3); c.fill(); c.strokeStyle = col; c.lineWidth = 1.5; c.stroke(); }
                else { c.fillStyle = col; c.fill(); }
            }
            if (n === hover || n === sel) { c.beginPath(); c.arc(n.x, n.y, s + 5, 0, Math.PI * 2); c.strokeStyle = '#fff'; c.lineWidth = 1.3; c.stroke(); }
            c.globalAlpha = 1;
            // labels: the first ring when it is readable, and whatever is under the pointer
            if ((labelAll && n.depth <= 1 && n.k !== 'testfile') || n === hover || n === sel || (lit && lit.has(n) && n.depth <= 2 && lit.size < 8)) {
                c.globalAlpha = clamp(k * 1.5) * (on ? 0.95 : 0.25);
                c.font = '11px ui-monospace,Menlo,monospace'; c.fillStyle = on ? COL.text : COL.mut;
                c.textAlign = n.align;
                c.fillText(n.text, n.lx, n.ly);
                c.globalAlpha = 1;
            }
        }
        // ring labels last, in the gap at the top, on a backing so no node or edge runs through them
        for (let d = 1; d <= rings.max; d++) {
            const r = rings.r(d), k = easeOut((rw - r + 30) / 60);
            if (k <= 0.05) continue;
            if (rings.step < 24 && d !== rings.max) continue;   // rings too close for their labels: only the outer one is named
            c.font = '10px ui-monospace,Menlo,monospace'; c.textAlign = 'center';
            const outer = d === rings.max && (m.tests.length || m.blind.length);
            const txt = outer ? (m.tests.length && m.blind.length ? 'tests · unseen' : m.tests.length ? 'tests' : 'unseen') : d === 1 ? 'direct' : `${d} calls away`, tw = c.measureText(txt).width + 12;
            c.fillStyle = `rgba(8,9,12,${0.96 * k})`; c.fillRect(center.x - tw / 2, center.y - r - 16, tw, 14);
            c.fillStyle = `rgba(130,137,150,${k})`;
            c.fillText(txt, center.x, center.y - r - 5);
        }
        // the symbol at the centre
        const k0 = easeOut((t - 0.05) / 0.5);
        const pulse = STATIC ? 0 : Math.sin(t * 2) * 0.5;
        c.globalCompositeOperation = 'lighter';
        const gr = c.createRadialGradient(center.x, center.y, 0, center.x, center.y, 60 * k0);
        gr.addColorStop(0, 'rgba(255,255,255,0.55)'); gr.addColorStop(0.25, rgba(COL.accent, 0.28)); gr.addColorStop(1, rgba(COL.accent, 0));
        c.fillStyle = gr; c.fillRect(center.x - 70, center.y - 70, 140, 140);
        c.globalCompositeOperation = 'source-over';
        c.beginPath(); c.arc(center.x, center.y, (9 + pulse) * k0, 0, Math.PI * 2); c.fillStyle = '#fff'; c.fill();
        c.globalAlpha = k0; c.textAlign = 'center'; c.font = '600 12px ui-monospace,Menlo,monospace'; c.fillStyle = COL.text;
        const name = m.symbol ? m.symbol.name : m.label.slice(0, 28);
        c.fillText(name, center.x, center.y + 28);
        if (m.symbol) { c.font = '10.5px ui-monospace,Menlo,monospace'; c.fillStyle = COL.mut; c.fillText(`${basename(m.symbol.path)}:${m.symbol.line}`, center.x, center.y + 42); }
        c.globalAlpha = 1;
        updateHud(t);
    }
    function frame(t) { render(t); return !STATIC || t < T.start + T.travel + 0.6; }

    function pick(x, y) {
        let best = null, bd = 1e9;
        for (const n of nodes) {
            if ((n.p ?? 0) < 0.6) continue;
            const d = (n.x - x) ** 2 + (n.y - y) ** 2, r = (n.sz || 5) + 6;
            if (d < r * r && d < bd) { bd = d; best = n; }
        }
        return best;
    }
    function move(x, y) {
        const n = pick(x, y);
        if (n !== hover) { hover = n; stage.style.cursor = n ? 'pointer' : 'default'; invalidate(); }
        if (n) showTip(x, y, n.name, `${n.path ? loc(n.path, n.line) : ''}${n.conf != null && n.k === 'caller' ? `\n${n.confidence || ''}` : ''}`); else hideTip();
    }
    function select(n) { S.sel = n; showPanel(n ? panelFor(n) : panelOverview()); if (n) openSheet(); invalidate(); }
    function down(x, y) { select(pick(x, y)); }
    function key(e) {
        const list = nodes.filter(n => n.k !== 'testfile' && n.k !== 'blind' || true).slice().sort((a, b) => a.depth - b.depth || a.a - b.a);
        if (!list.length) return;
        const i = S.sel ? list.indexOf(S.sel) : -1;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { select(list[(i + 1) % list.length]); e.preventDefault(); }
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { select(list[(i - 1 + list.length) % list.length]); e.preventDefault(); }
        else if (e.key === 'Escape') select(null);
    }

    const KIND = { caller: 'caller', test: 'test that calls it', module: 'module-level code', override: 'override or implementation', inherit: 'subclass that inherits it', testfile: 'test file', blind: 'possibly missed' };
    function panelFor(n) {
        const out = [el('h4', null, KIND[n.k]), el('h3', null, n.name)];
        if (n.path) out.push(el('div', { class: 'loc' }, loc(n.path, n.line)));
        const rows = [];
        if (n.kind) rows.push(['kind', n.kind]);
        if (n.k !== 'testfile' && n.k !== 'blind') rows.push(['distance', `${n.depth} call${n.depth === 1 ? '' : 's'} from the change`]);
        if (n.recv) rows.push(['receiver', n.recv]);
        if (n.of) rows.push(['same name as', n.of]);
        if (rows.length) out.push(kv(rows));
        if (n.conf != null && n.k === 'caller') out.push(el('p', null, pill(n.confidence || 'exact', n.confidence || 'exact'), ' ', n.conf >= 0.9 ? 'every link on the path is bound by scope, import or receiver type' : 'a link on the path is less sure than exact'));
        if (n.k === 'blind') out.push(el('div', { class: 'note warn' }, n.why === 'string' ? 'Named as a string (a stub, spy or getattr): the index cannot bind it, a change must update it by hand.' : 'A call of the same name on a receiver of unknown type, in a file that mentions the definition. The index cannot say whether it reaches it.'));
        if (n.names?.length) out.push(el('p', null, n.names.join(', ')));
        if (n.calls?.length) { out.push(el('h4', null, 'Tests that call it')); out.push(el('p', null, n.calls.slice(0, 12).join(', ') + (n.calls.length > 12 ? ` … ${n.calls.length - 12} more` : ''))); }
        if (n.sites?.length) { out.push(el('h4', null, 'Call sites')); for (const s of n.sites) out.push(el('div', { class: 'loc' }, loc(s.path ?? n.path, s.line ?? s))); }
        const ch = chain(n);
        if (ch.length > 1) { out.push(el('h4', null, 'Path to the change')); for (const x of ch.slice(1)) out.push(row(edgeColor(x), x.name, null, () => select(x))); }
        out.push(el('p', null, el('a', { class: 'btn', href: '#', onclick: (e) => { e.preventDefault(); select(null); } }, 'Back to overview')));
        return out;
    }
    const nm = (n) => (dup.has(n.qname) ? `${n.qname} · ${basename(n.path)}` : n.qname);
    function panelOverview() {
        const out = [el('h3', null, m.label)];
        if (m.symbol) out.push(el('div', { class: 'loc' }, loc(m.symbol.path, m.symbol.line)));
        const tot = m.totals;
        out.push(kv([['callers', `${tot.callers}${m.truncated ? '+' : ''} within ${m.depth} levels`], ['overrides', String(tot.overrides)], ['subclasses', String(tot.inheritors)], ['module-level', String(tot.modules)], ['tests', plural(tot.tests, 'file')], ['risk', m.riskText ?? m.risk]]));
        if (m.truncated) out.push(el('div', { class: 'note warn' }, `${fmt(m.overflow)} more dependents lie beyond the analysis limit and are not counted: narrow the change to see them all.`));
        const left = (m.omitted?.nodes ?? 0) + (m.omitted?.inheritors ?? 0) + (m.omitted?.modules ?? 0);
        if (left) out.push(el('div', { class: 'note' }, `${fmt(left)} of the counted symbols are not drawn.`));
        if (m.notFound?.length) out.push(el('div', { class: 'note warn' }, `No symbol found for: ${m.notFound.join(', ')}`));
        for (const lv of m.levels) {
            if (!lv.nodes.length) continue;
            out.push(el('h4', null, lv.depth === 1 ? 'Direct callers' : `${lv.depth} calls away`));
            for (const n of lv.nodes.slice(0, 8)) out.push(row(n.conf >= 0.9 ? COL.accent : n.conf >= 0.7 ? COL.accent2 : COL.amber, nm(n), null, () => select(byId.get(n.id)), n.conf < 0.7));
            if (lv.nodes.length > 8) out.push(el('p', null, `… ${lv.nodes.length - 8} more`));
        }
        if (m.overrides.length) { out.push(el('h4', null, 'Overrides')); for (const n of m.overrides.slice(0, 6)) out.push(row(COL.violet, nm(n), null, () => select(byId.get(n.id)))); }
        if (m.tests.length) { out.push(el('h4', null, 'Tests that cover it')); for (const t of m.tests.slice(0, 8)) out.push(row(COL.teal, t.path, null, () => select(nodes.find(n => n.k === 'testfile' && n.path === t.path)))); if (m.testsTotal > 8) out.push(el('p', null, `… ${m.testsTotal - 8} more`)); }
        else out.push(el('div', { class: 'note warn' }, 'No test found that references this code.'));
        if (m.blind.length) {
            out.push(el('h4', null, 'Not visible to the index'));
            for (const b of m.blind) out.push(el('div', { class: 'note warn' }, b.kind === 'unlooked' ? `Uses the index misses were ${b.qname}` : b.kind === 'string' ? `${b.n} place${b.n === 1 ? '' : 's'} name${b.n === 1 ? 's' : ''} ${b.qname} in a string (stub, spy, getattr)` : `${b.n} same-name call${b.n === 1 ? '' : 's'} on a receiver of unknown type may reach ${b.qname}`));
        }
        out.push(el('h4', null, 'Use'), el('p', null, 'Hover a node to light its path to the change. Click to pin, arrow keys to step, R to replay.'));
        out.push(el('ul', { class: 'sr' }, nodes.slice(0, 200).map(n => el('li', null, `${KIND[n.k]} ${n.name} ${n.path ? loc(n.path, n.line) : ''}`))));
        return out;
    }

    return { enter, leave, frame, render, resize() { if (m && nodes && rings) layout(); }, move, down, key, leaveStage() { if (hover) { hover = null; invalidate(); } }, replay() { lastHud = ''; } };
})();

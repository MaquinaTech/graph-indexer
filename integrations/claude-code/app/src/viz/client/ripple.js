// ── Ripple: what changing a symbol reaches, in rings by distance ────────────────────────────────
VIEWS.ripple = (() => {
    let m, nodes, byId, center, rings, dup = new Set(), hover = null, hudEls, lastHud = '', cam = null, base = null;
    let dots = null, wires = null;   // the two lists the GPU holds
    const TILT = 0.62;               // the rings lie on a table seen from in front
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
        const narrow = S.w <= 760, top = narrow ? 210 : APP ? 130 : 184, bottom = h - Math.max(46, legendH()) - (narrow ? 34 : 0);   // the headline above, the legend below
        const tilt = rings.tilt = w <= 760 ? 0.3 : TILT;
        // the largest disc whose drawing, in perspective, fits the room
        const ends = (R) => { const c = GFX.flat(w / 2, h / 2, tilt, 0, 0), a = GFX.project(c, 0, R, 0), b = GFX.project(c, 0, -R, 0), e = GFX.project(c, R, 0, 0); return a && b ? [h / 2 - a[1], b[1] - h / 2, e[0] - w / 2] : [1e9, 1e9, 1e9]; };
        let maxR = Math.max(60, w / 2 - (narrow ? 30 : 96));
        for (let i = 0; i < 40; i++) { const [a, b, e] = ends(maxR); if (a + b <= bottom - top - 24 && e <= w / 2 - (narrow ? 26 : 84)) break; maxR *= 0.95; }
        const [up, dn] = ends(maxR);
        center.x = w / 2; center.y = top + 14 + up + Math.max(0, (bottom - top - 24 - up - dn) / 2);
        const R0 = Math.max(Math.min(118, maxR * 0.42), Math.min((rings.counts[1] || 0) * 1.7, maxR * (rings.max > 1 ? 0.7 : 1)));   // many direct callers take a wider ring
        const step = rings.max > 1 ? (maxR - R0) / (rings.max - 1) : 0;
        rings.r = (d) => R0 + (d - 1) * step; rings.step = step || 99;
        rings.outerR = rings.r(rings.max);
        const lift = (r) => 34 * (1 - (r / rings.outerR) ** 2);   // a slight dome: the change at the top
        rings.z = lift; center.r = 0; center.wx = center.wy = 0; center.z = lift(0);
        for (const n of nodes) {
            let r = rings.r(n.depth);
            // a crowded ring staggers its nodes in several radii
            const per = Math.PI * 2 * r / (rings.counts[n.depth] || 1);
            if (per < 17) { const rows = per < 6 ? 5 : 3; r += (n.i % rows - (rows - 1) / 2) * Math.min(17, (step || 90) * 0.54 / (rows - 1)); }
            n.r = r; n.wx = Math.cos(n.a) * r; n.wy = -Math.sin(n.a) * r; n.z = lift(r);
            n.size = (n.k === 'caller' ? 5.4 : 4.8) * (nodes.length > 140 ? 0.8 : 1) + Math.min(3.4, Math.sqrt(n.kids.length) * 1.1);
        }
        base = GFX.flat(center.x, center.y, tilt, 0, 0);
        // where each label goes: outside its node, moved up or down where another already is; farther rings only where there is room
        const taken = taken2d().map(b => ({ from: b[0], to: b[0] + b[2], y: b[1] + b[3] / 2, h: b[3] / 2 })).concat({ from: center.x - 50, to: center.x + 50, y: center.y + 34, h: 26 }), all = nodes.length <= 64, blocks = (from, to, y) => taken.some(b => Math.abs(b.y - y + 4) < (b.h ?? 5) + 8 && from < b.to + 6 && b.from < to + 6);
        for (const n of nodes) { [n.x, n.y] = GFX.project(base, n.wx, n.wy, n.z); if (all) taken.push({ from: n.x - 5, to: n.x + 5, y: n.y, h: 3 }); }
        for (const n of [...nodes].sort((a, b) => a.depth - b.depth)) {
            const ca = Math.cos(n.a), sa = Math.sin(n.a);
            n.align = ca > 0.25 ? 'left' : ca < -0.25 ? 'right' : 'center';
            const lx = n.x + ca * 13; let ly = n.y + sa * 14 + 4;
            // no longer than the room up to the edge; the member alone where its whole name does not fit
            const room = Math.min(34, Math.floor((n.align === 'left' ? w - lx : n.align === 'right' ? lx : 2 * Math.min(lx, w - lx)) / 6.7) - 1);
            const short = n.name.length > room && n.k !== 'testfile' && n.k !== 'blind' && n.k !== 'module' ? n.name.split(' · ')[0].split('.').pop() : n.name;
            n.text = short.length > room ? short.slice(0, Math.max(3, room - 1)) + '…' : short;
            const wide = n.text.length * 6.7, from = n.align === 'left' ? lx : n.align === 'right' ? lx - wide : lx - wide / 2, to = from + wide;
            n.dx = lx - n.x; n.shown = false;
            if (all && (n.text === short || n.text.length > 13)) {   // a name cut to a few letters says nothing; one far from its node, the wrong thing
                for (let i = 0; i < 3 && blocks(from, to, ly); i++) ly += sa < 0 ? -13 : 13;
                n.shown = !blocks(from, to, ly);
                if (n.shown) taken.push({ from, to, y: ly - 4 });
            }
            n.dy = ly - n.y;
        }
        build();
    }

    const when = (r) => T.start + T.travel * r / (rings.outerR + 60);   // when the wave passes a radius
    const unsure = (n) => n.k === 'blind' || (n.conf != null && n.conf < 0.7);
    function build() {
        const N = nodes.length, d = new Float32Array(N * NODE), l = new Float32Array(N * LINK), many = N > 120;
        for (const n of nodes) {
            const p = n.parent, col = rgb(edgeColor(n)), doubt = unsure(n), born = when(n.r), pt3 = [n.wx, n.wy, n.z], from = [p.wx, p.wy, p.z], len = Math.hypot(n.wx - p.wx, n.wy - p.wy) || 1;
            const shape = n.k === 'override' ? SHAPE.diamond : n.k === 'inherit' ? SHAPE.hollowDiamond : n.k === 'test' ? SHAPE.square : n.k === 'testfile' || n.k === 'module' ? SHAPE.hollowSquare : doubt || n.conf < 0.9 ? SHAPE.ring : SHAPE.disc;
            putNode(d, n.i, { p0: pt3, s0: n.size, c0: [1, 1, 1], c1: col, born, tint: born + 0.12, shape0: shape, glow: shape === SHAPE.disc ? 0.4 : 0.25 });
            const faint = n.k === 'testfile' || n.k === 'blind', nx = -(n.wy - p.wy) / len, ny = (n.wx - p.wx) / len;
            putLink(l, n.i, { a: from, b: pt3, c: [(n.wx + p.wx) / 2 + nx * len * 0.09, (n.wy + p.wy) / 2 + ny * len * 0.09, (n.z + p.z) / 2 + len * 0.2], ca: p === center ? [0.8, 0.88, 1] : rgb(edgeColor(p)), cb: col, width: 1.25, alpha: (faint ? 0.1 : many ? 0.24 * Math.pow(120 / N, 0.7) : 0.36) * (doubt ? 0.9 : 1), born: when(p.r), grow: Math.max(0.12, when(n.r) - when(p.r)), dash: doubt ? len / 11 : 0, flow: doubt ? 0 : faint ? 0.16 : many ? 0.6 : 0.9, speed: 0.2 + (n.i % 7) * 0.012, tail: 8 });
        }
        GFX.upload(dots, d, N); GFX.upload(wires, l, N);
        light(true);
    }
    /** The path from the pointed-at or pinned node to the change is lit; the rest steps back. */
    function light(now_ = false) {
        const on = hover || S.sel, path = on ? new Set(chain(on)) : null, lv = (i) => (!path ? 1 : path.has(nodes[i]) ? 2 : S.sel ? 0.16 : 0.42), t = now_ ? -9 : now();
        GFX.emphasize(dots, lv, t); GFX.emphasize(wires, lv, t);
    }

    function enter(model) {
        if (model.error) { m = null; nodes = []; rings = null; showEmpty(`Could not compute the impact: ${model.error}`); return; }
        prep(model);
        GFX.init(); dots = GFX.mesh(); wires = GFX.mesh();
        hover = null; lastHud = '';
        hudEls = { num: el('span', { class: 'num' }, '0'), unit: el('span', { class: 'unit' }, ''), sub: el('div', { class: 'sub' }, '') };
        setHud(el('div', { class: 'sym' }, m.symbol ? m.symbol.qname : m.label), el('div', { class: 'cap' }, 'what a change here reaches'),
            el('div', { class: 'big' }, el('div', { class: 'gi' }, hudEls.num, hudEls.unit)), hudEls.sub);
        setLegend([[COL.accent, 'caller, exact'], [COL.accent, 'high', true], [COL.amber, 'uncertain, or possibly missed', true], [COL.violet, 'override or subclass'], [COL.teal, 'test file']]);
        showPanel(panelOverview());
        layout();
    }
    function leave() { hover = null; GFX.free(dots, wires); }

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
        if (!GFX.ok) t = 1e3;
        const rw = wave(t), k0 = easeOut((t - 0.05) / 0.5);
        cam = GFX.flat(center.x, center.y, rings.tilt, S.px * 0.1, S.py * 0.07);
        if (GFX.ok) {
            GFX.begin(cam, t);
            GFX.nodes(dots, { max: 40 });
            GFX.links(wires, { seg: 18 });
            for (let d = 1; d <= rings.max; d++) {
                const r = rings.r(d), k = easeOut((rw - r + 30) / 60);
                GFX.ring(0, 0, rings.z(r), r, { width: 3, col: d === rings.max && m.tests.length ? COL.teal : COL.accent, alpha: 0.1 + 0.2 * k, spin: k * (d % 2 ? 0.32 : -0.24) });
            }
            const life = clamp(1 - Math.max(0, rw - rings.outerR) / 80);
            if (rw > 4 && life > 0) GFX.ring(0, 0, rings.z(rw), rw, { width: 70, alpha: 0.6 * life, wave: true });
            // afterwards, a faint one now and then
            const ph = S.amb % 6 / 6;
            if (!STATIC && t > T.start + T.travel + 1) GFX.ring(0, 0, rings.z(ph * rings.outerR), 12 + ph * rings.outerR, { width: 46, alpha: 0.13 * Math.sin(ph * Math.PI), wave: true });
            GFX.core(0, 0, center.z, 14, k0);
            GFX.end({ bloom: 1, h2: m.blind.length ? COL.amber : COL.violet });
        }
        words(rw, k0);
        updateHud(t);
    }

    // the text, over the light: drawn again only when it changes
    function words(rw, k0) {
        if (!ink(`${Math.min(rw, rings.outerR + 90) | 0}|${(k0 * 30) | 0}|${(S.px * 300) | 0}|${(S.py * 300) | 0}|${hover?.i}|${S.sel?.i}|${GFX.ok}`)) return;
        const c = ctx, mono = 'ui-monospace,Menlo,monospace', on = hover || S.sel, lit = on ? new Set(chain(on)) : null;
        c.lineJoin = 'round'; c.textBaseline = 'alphabetic';
        if (!GFX.ok) {
            c.lineWidth = 1; c.strokeStyle = 'rgba(123,165,255,.16)';
            for (let d = 1; d <= rings.max; d++) { const r = rings.r(d); c.beginPath(); for (let a = 0; a <= 64; a++) { const p = GFX.project(cam, Math.cos(a / 32 * Math.PI) * r, Math.sin(a / 32 * Math.PI) * r, rings.z(r)); a ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]); } c.stroke(); }
            GFX.paint(cam, dots, wires);
            const o = GFX.project(cam, 0, 0, center.z); c.fillStyle = '#fff'; c.beginPath(); c.arc(o[0], o[1], 10, 0, Math.PI * 2); c.fill();
        }
        const halo = (text, x, y, color, w = 4) => { c.lineWidth = w; c.strokeStyle = 'rgba(7,8,12,.86)'; c.strokeText(text, x, y); c.fillStyle = color; c.fillText(text, x, y); };
        c.font = `11px ${mono}`;
        for (const n of nodes) {
            const k = clamp((rw - n.r + 6) / 34), mine = lit?.has(n);
            if (k <= 0.02 || !(n.shown || n === on || (mine && lit.size < 8))) continue;
            const p = GFX.project(cam, n.wx, n.wy, n.z);
            c.globalAlpha = k * (lit && !mine ? 0.22 : 1); c.textAlign = n.align;
            halo(n.text, p[0] + n.dx, p[1] + n.dy, mine ? '#fff' : n.depth <= 1 ? '#d3d8e0' : '#969eab');
        }
        // the names of the rings, in the gap at the top
        c.font = `10px ${mono}`; c.textAlign = 'center';
        for (let d = 1; d <= rings.max; d++) {
            const r = rings.r(d), k = easeOut((rw - r + 30) / 60);
            if (k <= 0.05 || (rings.step < 30 && d !== rings.max)) continue;   // rings too close for their labels: only the outer one is named
            const outer = d === rings.max && (m.tests.length || m.blind.length);
            const txt = outer ? (m.tests.length && m.blind.length ? 'tests · unseen' : m.tests.length ? 'tests' : 'unseen') : d === 1 ? 'direct' : `${d} calls away`, p = GFX.project(cam, 0, r, rings.z(r));
            c.globalAlpha = k; halo(txt, p[0], p[1] - 6, outer && m.tests.length ? '#6fb8b0' : '#848da0', 6);
        }
        const o = GFX.project(cam, 0, 0, center.z);
        c.globalAlpha = k0; c.font = `600 13px ${mono}`;
        halo(m.symbol ? m.symbol.name : m.label.slice(0, 28), o[0], o[1] + 46, '#fff', 5);
        if (m.symbol) { c.font = `10.5px ${mono}`; halo(`${basename(m.symbol.path)}:${m.symbol.line}`, o[0], o[1] + 60, COL.mut); }
        c.globalAlpha = 1;
    }
    function frame(t) { render(t); return true; }

    function pick(x, y) {
        if (!cam) return null;
        const rw = GFX.ok ? wave(now()) : 1e9; let best = null, bd = 1e9;
        for (const n of nodes) {
            if (rw < n.r) continue;
            const p = GFX.project(cam, n.wx, n.wy, n.z), d = (p[0] - x) ** 2 + (p[1] - y) ** 2, r = n.size + 7;
            if (d < r * r && d < bd) { bd = d; best = n; }
        }
        return best;
    }
    function move(x, y) {
        const n = pick(x, y);
        if (n !== hover) { hover = n; stage.style.cursor = n ? 'pointer' : 'default'; light(); invalidate(); }
        if (n) showTip(x, y, n.name, `${n.path ? loc(n.path, n.line) : ''}${n.conf != null && n.k === 'caller' ? `\n${n.confidence || ''}` : ''}`); else hideTip();
    }
    function select(n) { S.sel = n; light(); showPanel(n ? panelFor(n) : panelOverview()); if (n) openSheet(); invalidate(); }
    function down(x, y) { select(pick(x, y)); }
    function key(e) {
        const list = [...nodes].sort((a, b) => a.depth - b.depth || a.a - b.a);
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

    return { enter, leave, frame, render, busy: (t) => t < T.start + T.travel + 1.2, resize() { if (m && nodes && rings) layout(); }, move, down, key, leaveStage() { if (hover) { hover = null; light(); invalidate(); } }, replay() { lastHud = ''; } };
})();

// ── Reveal: every text match of a name, then what the index binds to the one definition ──────────
VIEWS.reveal = (() => {
    let m, items, groups, byCat, def, rect, hover = null, field = null, fileGroups = [], hudEls = null, lastHud = '', cam = null, few = false, column = false;
    let dots = null, wires = null, haze = null;   // the three lists the GPU holds
    const C = { x: 0, y: 0 };                     // where the definition sits: the origin of the drawing
    const T = { appear: 0.7, sweep0: 1.8, sweepD: 1.1, fly0: 3.1, flyD: 1.2, edge0: 3.9, edgeD: 1.1, end: 6.4 };
    const CAT = {
        def: { name: 'the definition', color: '#ffffff' },
        ref: { name: 'bound to this definition', color: COL.accent },
        missed: { name: 'possibly missed: same name, receiver type unknown', color: COL.amber },
        def2: { name: 'another definition with this name', color: COL.violet },
        other: { name: 'bound to another definition', color: COL.dim },
        unbound: { name: 'call the index could not bind, not plausible', color: COL.dim },
        external: { name: 'call into a library or builtin', color: COL.dim },
        text: { name: 'comment, string or documentation', color: COL.dim },
    };

    // a use is as sure as the word the text answer gives it (a call through a parent type is "high", not exact)
    const weak = (x) => x.confidence === 'likely' || x.confidence === 'possible';

    function prep(model) {
        m = model;
        items = m.matches.map((x, i) => ({ i, x, cat: x.cat, lit: x.cat === 'def' || x.cat === 'ref' || x.cat === 'missed', g: -1 }));
        byCat = {};
        for (const it of items) byCat[it.cat] = (byCat[it.cat] || 0) + 1;
        def = items.find(it => it.cat === 'def') || null;
    }

    // phase 1: file blocks of cells, packed in rows like grep's output
    function layoutField() {
        const byFile = new Map();
        for (const it of items) (byFile.get(it.x.path) ?? byFile.set(it.x.path, []).get(it.x.path)).push(it);
        groups = [...byFile].map(([path, list]) => ({ path, list: list.sort((a, b) => a.x.line - b.x.line) })).sort((a, b) => b.list.length - a.list.length || (a.path < b.path ? -1 : 1));
        const R = rect;
        let pitch = Math.min(30, Math.max(14, Math.sqrt(R.w * R.h / Math.max(1, items.length)) * 0.9)), lay = null;
        for (let k = 0; k < 40; k++) {
            lay = shelf(pitch);
            if ((lay.h <= R.h && lay.w <= R.w) || pitch < 3.4) break;
            pitch *= 0.93;
        }
        const ox = R.x + Math.max(0, (R.w - lay.w) / 2), oy = R.y + Math.max(0, (R.h - lay.h) / 2);
        for (const b of lay.blocks) {
            b.g.bx = ox + b.x; b.g.by = oy + b.y; b.g.bw = b.w; b.g.cols = b.cols;
            b.g.list.forEach((it, k) => { it.x0 = ox + b.x + (k % b.cols) * pitch + pitch / 2; it.y0 = oy + b.y + 12 + Math.floor(k / b.cols) * pitch + pitch / 2; });
        }
        field = { pitch, cell: Math.max(2.2, Math.min(14, pitch * 0.62)), minX: Infinity, maxX: -Infinity, bottom: R.y + R.h };
        for (const it of items) { field.minX = Math.min(field.minX, it.x0); field.maxX = Math.max(field.maxX, it.x0); }
        function shelf(p) {
            const blocks = []; let x = 0, y = 0, rowH = 0, maxW = 0;
            for (const g of groups) {
                const cols = Math.max(1, Math.min(Math.ceil(Math.sqrt(g.list.length * 2.2)), Math.floor(R.w / p)));
                const rows = Math.ceil(g.list.length / cols), w = cols * p, h = rows * p + 14;
                if (x > 0 && x + w > R.w) { x = 0; y += rowH + 12; rowH = 0; }
                blocks.push({ g, x, y, w, h, cols }); x += w + 14; rowH = Math.max(rowH, h); maxW = Math.max(maxW, x - 14);
            }
            return { blocks, w: maxW, h: y + rowH };
        }
    }

    // phase 3: the uses around the definition. A few are listed on its two sides with their code; many are grouped by file
    function layoutFinal() {
        const R = rect, cx = C.x = R.x + R.w / 2, cy = C.y = R.y + R.h / 2 + 4;
        const refs = items.filter(it => it.cat === 'ref'), missed = items.filter(it => it.cat === 'missed'), uses = refs.concat(missed);
        const byFile = new Map();
        for (const it of refs) (byFile.get(it.x.path) ?? byFile.set(it.x.path, []).get(it.x.path)).push(it);
        fileGroups = [...byFile].map(([path, list]) => ({ path, list })).sort((a, b) => (a.path < b.path ? -1 : 1));
        if (missed.length) fileGroups.push({ path: 'possibly missed', list: missed, missed: true });
        fileGroups.forEach((g, gi) => { for (const it of g.list) it.g = gi; });
        const n = fileGroups.length;
        const slim = R.w < 620;
        few = uses.length > 0 && uses.length <= (slim ? Math.min(8, Math.floor((R.h - 150) / 46)) : 14);
        column = few && slim;
        if (column) {   // a phone: the definition above, its uses in a column below
            const gap = Math.min(62, (R.h - 150) / uses.length); C.y = R.y + 44;
            fileGroups.flatMap(g => g.list).forEach((it, k) => { it.side = 1; it.size = 12; it.x1 = R.x + 4; it.y1 = C.y + 122 + k * gap; it.room = R.w - 14; });
        } else if (few) {
            const all = fileGroups.flatMap(g => g.list), half = Math.ceil(all.length / 2), X = clamp(R.w * 0.2, 120, 280);
            [all.slice(0, half), all.slice(half)].forEach((col, side) => {
                const gap = Math.min(78, (R.h - 30) / Math.max(1, col.length));
                col.forEach((it, k) => {
                    const y = (k - (col.length - 1) / 2) * gap, u = y / (R.h / 2);
                    it.side = side ? -1 : 1; it.size = 13;
                    it.x1 = cx + it.side * X * (1 - 0.34 * u * u); it.y1 = cy + y;
                    it.room = R.w / 2 - Math.abs(it.x1 - cx) - 18;
                });
            });
        } else if (n > 60) {   // hundreds of files: one disc, the files with most uses nearest the definition, each file a small cluster in it
            const hole = 74, X = R.w / 2 - 26, Y = R.h / 2 - 16, room = Math.PI * (X * Y - hole * hole), weight = (g) => g.list.length + 1.6, total = fileGroups.reduce((a, g) => a + weight(g), 0);
            const unit = Math.min(11, Math.sqrt(room / total) * 0.98); let sum = 0;
            [...fileGroups].sort((a, b) => (!!b.missed - !!a.missed) || b.list.length - a.list.length || (a.path < b.path ? -1 : 1)).forEach((g, k) => {
                const f = Math.sqrt((sum + weight(g) / 2) / total), a = k * 2.399963; sum += weight(g);
                g.r = Math.sqrt(g.list.length) * unit * 0.5; g.rank = k;
                g.cx = cx + Math.cos(a) * (hole + (X - hole) * f); g.cy = cy + Math.sin(a) * (hole + (Y - hole) * f);
                g.list.forEach((it, j) => { const b = j * 2.399963, r = unit * 0.5 * Math.sqrt(j + 0.3); it.x1 = g.cx + Math.cos(b) * r; it.y1 = g.cy + Math.sin(b) * r; it.size = Math.max(2.6, unit * 0.8); });
            });
        } else {
            const unit = Math.max(6.5, Math.min(12, Math.min(R.w, R.h) / 46));
            const gr = (k) => Math.sqrt(k) * unit * 0.66 + unit * 0.9;
            const base = Math.min(R.w * 0.5, R.h * 0.5) - 54, rings = n > 28 ? 3 : n > 10 ? 2 : 1;
            const ordered = fileGroups.filter(g => !g.missed), maxG = Math.max(0, ...fileGroups.map(g => gr(g.list.length)));
            const R0 = Math.min(base * 0.86, Math.max(84 + maxG, base * 0.66)), wideX = R.w > R.h ? 1.32 : 1, wideY = R.w > R.h ? 0.92 : 1;
            ordered.forEach((g, k) => {
                const ang = -Math.PI / 2 + (k / Math.max(1, ordered.length)) * Math.PI * 2, rad = R0 * (1 + (k % rings) * 0.34);
                g.cx = cx + Math.cos(ang) * rad * wideX; g.cy = cy + Math.sin(ang) * rad * wideY;
            });
            const mg = fileGroups.find(g => g.missed);
            if (mg) { mg.cx = cx + (R.w > 900 ? R.w * 0.2 : 0); mg.cy = Math.min(R.y + R.h - gr(mg.list.length) - 26, cy + base * 0.98); }
            for (const g of fileGroups) {
                g.r = gr(g.list.length);
                g.list.forEach((it, k) => { const a = k * 2.399963, r = unit * 0.66 * Math.sqrt(k + 0.5); it.x1 = g.cx + Math.cos(a) * r; it.y1 = g.cy + Math.sin(a) * r; it.size = unit * (it.cat === 'missed' ? 0.95 : 1.02); });
            }
        }
        if (def) { def.x1 = cx; def.y1 = C.y; def.size = 5; def.g = -1; def.x0 ??= cx; def.y0 ??= C.y; }
        for (const it of items) if (!it.lit) { const h = hash32(it.x.path + it.x.line); it.x1 = it.x0 + ((h % 100) - 50) * 0.7; it.y1 = it.y0 + Math.max(60, field.bottom + 80 - it.y0) * (0.8 + (h % 60) / 100); }
    }

    // everything the view tells, written once: the GPU plays it from the time
    const grey = rgb('#c3cad6').map(v => v * 0.62), A = rgb(COL.accent), Y = rgb(COL.amber), V = rgb(COL.violet), DIM = rgb('#4a505b'), HI = rgb(COL.accent2);
    const flyAt = (it) => T.fly0 + (it.g >= 0 ? Math.min(1, it.g * 0.045) : 0);
    const at = (x, y, z = 0) => [x - C.x, C.y - y, z];
    function build() {
        const N = items.length, d = new Float32Array(N * NODE), uses = items.filter(it => (it.cat === 'ref' || it.cat === 'missed') && (items.length < 3000 || fileGroups[it.g].list[0] === it));   // (thousands: one filament a file)
        for (const it of items) it.wire = null;
        for (const it of items) {
            const born = 0.05 + it.i / Math.max(1, N) * T.appear, tint = sweepAt(it), s0 = field.cell / 2;
            if (it.lit) {
                const amber = it.cat === 'missed' || weak(it.x), sure = it.cat === 'def' || (!amber && it.x.confidence !== 'high');
                putNode(d, it.i, { p0: at(it.x0, it.y0), p1: at(it.x1, it.y1), s0, s1: it.size / 2, c0: grey, c1: it.cat === 'def' ? [1, 1, 1] : amber ? Y : A, born, tint, shape0: SHAPE.square, shape: sure ? SHAPE.disc : SHAPE.ring, move: flyAt(it), dur: T.flyD, glow: it.cat === 'def' ? 1.2 : sure ? 0.45 : 0.25 });
            } else putNode(d, it.i, { p0: at(it.x0, it.y0), p1: at(it.x1, it.y1), s0, s1: s0 * 0.7, c0: grey, c1: it.cat === 'def2' ? V : DIM, born, tint, shape0: SHAPE.square, move: sweepAt(it) + 0.35, dur: 1.5, fade: 1, alpha: 0.75 });
        }
        GFX.upload(dots, d, N);
        const k = uses.length, l = new Float32Array(k * LINK), thin = k > 120 ? 0.13 * Math.pow(120 / k, 1.08) : k > 60 ? 0.19 : 0.32;
        if (def) uses.forEach((it, i) => {
            const amber = it.cat === 'missed' || weak(it.x), a = at(it.x1, it.y1), len = Math.hypot(a[0], a[1]) || 1, bend = (few ? 0.05 * it.side : (it.i % 2 ? 1 : -1) * 0.1);
            it.wire = i;
            putLink(l, i, { a, b: [0, 0, 0], c: column ? [a[0], a[1] * 0.3, 0] : few ? [a[0] * 0.42, a[1] * 0.96, 0] : [a[0] / 2 - a[1] * bend, a[1] / 2 + a[0] * bend, 24], ca: amber ? Y : A, cb: amber ? Y : HI, width: few ? 1.5 : 1.1, alpha: amber ? thin * 0.9 : thin, born: T.edge0 + Math.min(1, it.g * 0.04) + (it.i % 7) * 0.02, grow: T.edgeD, dash: amber ? len / 11 : 0, flow: amber ? 0 : k > 160 && i % 3 ? 0 : 1, speed: 0.16 + (hash32(it.x.path + it.x.line) % 100) / 900 });
        });
        GFX.upload(wires, l, def ? k : 0);
        const gs = few ? [] : fileGroups.length > 60 ? fileGroups.filter(g => g.rank < 24) : fileGroups, h = new Float32Array((gs.length + 1) * NODE);
        putNode(h, 0, { p0: [0, 0, -20], s0: 210, c0: A, born: T.fly0 + 0.3, shape0: SHAPE.haze, alpha: 0.13 });
        gs.forEach((g, i) => putNode(h, i + 1, { p0: at(g.cx, g.cy, -10), s0: g.r * 2.6, c0: g.missed ? Y : A, born: T.fly0 + 0.5 + Math.min(1, i * 0.045), shape0: SHAPE.haze, alpha: 0.13 }));
        GFX.upload(haze, h, gs.length + 1);
        light(true);
    }
    /** What the pointer or the selection singles out: it and its file lit, the rest dimmed behind a pinned one. */
    function light(now_ = false) {
        const on = S.sel && S.sel.cat !== 'def' ? S.sel : null, focus = hover || on, t = now_ ? -9 : now(), rest = on ? 0.3 : 1;
        const lv = (it) => (focus && (it === focus || it === on) ? 2 : focus && it.g >= 0 && it.g === focus.g && it.lit ? 1.25 : it.cat === 'def' ? 1 : rest);
        GFX.emphasize(dots, (i) => lv(items[i]), t);
        const uses = items.filter(it => it.wire != null);
        GFX.emphasize(wires, (i) => lv(uses[i]), t);
    }

    function setupHud() {
        hudEls = {
            cap: el('div', { class: 'cap' }, ''),
            gnum: el('span', { class: 'num' }, '0'), gunit: el('span', { class: 'unit' }, ''),
            inum: el('span', { class: 'num' }, '0'), iunit: el('span', { class: 'unit' }, ''),
            sub: el('div', { class: 'sub' }, ''),
        };
        setHud(el('div', { class: 'sym' }, m.symbol.qname),
            hudEls.cap,
            el('div', { class: 'big' },
                el('div', { class: 'grep' }, hudEls.gnum, hudEls.gunit),
                el('span', { class: 'arrow' }, '→'),
                el('div', { class: 'gi' }, hudEls.inum, hudEls.iunit)),
            hudEls.sub);
    }
    function updateHud(t) {
        const g = m.grep, gr = m.graph;
        const gN = g.lines, iN = Math.round(gr.refs * easeOut((t - T.sweep0) / 1.6));
        const gF = g.files, iF = Math.round(gr.files * easeOut((t - T.sweep0) / 1.6));
        const phase = t < T.sweep0 - 0.15 ? 0 : t < T.fly0 ? 1 : 2;
        const caps = [`grep -w ${m.symbol.name}: every whole-word match looks alike`, 'graph-indexer: binding each match to a definition', 'what the index binds to this one definition'];
        const key = `${gN}|${iN}|${gF}|${iF}|${phase}`;
        if (key === lastHud) return;
        lastHud = key;
        hudEls.cap.textContent = caps[phase];
        if (g.skipped) { hudEls.gnum.textContent = '—'; hudEls.gunit.textContent = 'grep not run on a repository this large'; } else { hudEls.gnum.textContent = fmt(gN); hudEls.gunit.textContent = `grep lines in ${plural(gF, 'file')}`; }
        hudEls.inum.textContent = t < T.sweep0 - 0.15 ? '·' : fmt(iN); hudEls.iunit.textContent = t < T.sweep0 - 0.15 ? '' : `uses in ${plural(iF, 'file')}`;
        const parts = [];
        if (t >= T.sweep0 + 0.8) {
            parts.push(`${gr.exact} exact`);
            if (gr.high) parts.push(`${gr.high} high`);
            if (gr.uncertain) parts.push(`${gr.uncertain} uncertain`);
            hudEls.sub.replaceChildren(parts.join(' · '), m.possiblyMissed.plausible ? el('span', { class: 'miss' }, `  +${m.possiblyMissed.plausible} possibly missed`) : '');
        } else hudEls.sub.textContent = '';
    }

    function enter(model) {
        prep(model);
        GFX.init(); dots = GFX.mesh(); wires = GFX.mesh(); haze = GFX.mesh();
        hover = null; lastHud = '';
        setupHud();
        setLegend([[COL.accent, 'exact: bound by scope, import or receiver type'], [COL.accent, 'high', true], [COL.amber, 'possibly missed: unknown receiver type', true], [COL.dim, 'not a use of this definition']]);
        showPanel(panelOverview());
        resize2();
    }
    function resize2() {
        if (!m) return;
        const top = APP ? 150 : 176; rect = { x: 28, y: top, w: Math.max(200, S.w - S.panelW - 56), h: Math.max(160, S.h - top - Math.max(46, legendH())) };
        layoutField(); layoutFinal(); build();
    }
    function leave() { hover = null; lastHud = ''; GFX.free(dots, wires, haze); }

    // ── drawing ──
    const sweepAt = (it) => T.sweep0 + T.sweepD * ((it.x0 - field.minX) / Math.max(1, field.maxX - field.minX));
    /** Where an item is on the screen at a time, and whether it can still be seen. */
    function screen(it, t) {
        const mv = clamp(it.lit ? (t - flyAt(it)) / T.flyD : (t - sweepAt(it) - 0.35) / 1.5), k = it.lit ? easeIO(mv) : mv * mv;
        if (!it.lit && mv > 0.7) return null;
        return GFX.project(cam, ...at(lerp(it.x0, it.x1, k), lerp(it.y0, it.y1, k), 0));
    }

    function render(t) {
        if (!GFX.ok) t = 1e3;
        cam = GFX.flat(C.x, C.y, 0, S.px * 0.07, S.py * 0.05);
        const lit = easeOut((t - T.fly0 - 0.5) / 0.9);
        if (GFX.ok) {
            GFX.begin(cam, t);
            GFX.nodes(dots, { lift: 110, max: 40 });
            GFX.nodes(haze, { light: true, max: 900 });
            GFX.links(wires, { seg: wires.n > 2000 ? 8 : wires.n > 500 ? 14 : 26 });
            if (t > T.sweep0 - 0.05 && t < T.sweep0 + T.sweepD + 0.5) {
                const x = lerp(field.minX - 10, field.maxX + 10, clamp((t - T.sweep0) / T.sweepD)) - C.x;
                GFX.beam(x - 150, C.y - rect.y - rect.h - 14, x, C.y - rect.y + 14, 1 - clamp((t - T.sweep0 - T.sweepD) / 0.5));
            }
            const boom = (t - T.fly0 - 0.75) / 1.5;   // the definition lights up
            if (boom > 0 && boom < 1 && def) GFX.ring(0, 0, 0, 20 + easeOut(boom) * Math.max(rect.w, rect.h) * 0.55, { width: 46, alpha: 0.5 * (1 - boom) ** 2, wave: true });
            if (def) GFX.core(0, 0, 0, 13.5, lit);
            GFX.end({ bloom: 1 });
        }
        words(t, lit);
        updateHud(t);
    }

    // the text, over the light: drawn again only when it changes
    function words(t, lit) {
        const la = t < T.fly0 + 0.4 ? clamp(t / 0.8) * (1 - clamp(t - T.sweep0)) : 0, k = easeOut((t - T.fly0 - 0.9) / 0.7), kt = few ? easeOut((t - T.edge0 - 0.2) / 0.8) : k;
        if (!ink(`${(la * 40) | 0}|${(k * 40) | 0}|${(kt * 40) | 0}|${(S.px * 300) | 0}|${(S.py * 300) | 0}|${hover?.i}|${S.sel?.i}|${GFX.ok}`)) return;
        const c = ctx, mono = 'ui-monospace,Menlo,monospace';
        if (!GFX.ok) { GFX.paint(cam, dots, wires); if (def) { c.fillStyle = '#fff'; c.beginPath(); c.arc(C.x, C.y, 11, 0, Math.PI * 2); c.fill(); } }
        c.textBaseline = 'alphabetic'; c.lineJoin = 'round';
        if (la > 0.01 && field.pitch >= 5) {
            c.font = `10px ${mono}`; c.textAlign = 'left'; c.fillStyle = `rgba(152,160,172,${0.75 * la})`;
            for (const g of groups) {
                if (g.bw < 44 || g.list.length < 2 && field.pitch < 9) continue;
                const p = GFX.project(cam, ...at(g.bx, g.by + 8)), b = basename(g.path), max = Math.max(4, Math.floor(g.bw / 6));
                c.fillText(b.length > max ? b.slice(0, max - 1) + '…' : b, p[0], p[1]);
            }
        }
        if (!def || k <= 0) return;
        const o = GFX.project(cam, 0, 0, 0), sub = `${basename(m.symbol.path)}:${m.symbol.line}`;
        const halo = (text, x, y, color, w = 4) => { c.lineWidth = w; c.strokeStyle = 'rgba(7,8,12,.88)'; c.strokeText(text, x, y); c.fillStyle = color; c.fillText(text, x, y); };
        c.globalAlpha = k; c.textAlign = 'center';
        c.font = `600 13px ${mono}`; halo(m.symbol.name, o[0], o[1] + 50, '#fff', 5);
        c.font = `10.5px ${mono}`; halo(sub, o[0], o[1] + 65, COL.mut);
        c.globalAlpha = kt;
        if (few) {
            const pin = hover || S.sel;
            for (const g of fileGroups) for (const it of g.list) {
                const p = GFX.project(cam, ...at(it.x1, it.y1)), x = p[0] + it.side * 17, max = Math.max(8, Math.floor(it.room / 6.4)), cut = (s) => (s.length > max ? s.slice(0, max - 1) + '…' : s);
                c.globalAlpha = kt * (pin && pin !== it ? 0.45 : 1);
                c.textAlign = it.side > 0 ? 'left' : 'right';
                c.font = `600 11px ${mono}`; halo(cut(`${basename(it.x.path)}:${it.x.line}`), x, p[1] - 2, it.cat === 'missed' || weak(it.x) ? COL.amber : COL.accent2);
                c.font = `10.5px ${mono}`; halo(cut(it.x.text), x, p[1] + 13, '#a4acb8');
            }
            c.globalAlpha = 1;
            return;
        }
        const many = fileGroups.length > 22, W = S.w - S.panelW - 6, crowd = fileGroups.length > 60, taken = crowd ? [...taken2d(), [o[0] - 80, o[1] + 34, 160, 38]] : null;
        c.font = `10.5px ${mono}`;
        const hotG = fileGroups[(hover || S.sel)?.g];
        (crowd ? [...new Set([hotG, ...fileGroups.filter(g => g.rank < 26).sort((a, b) => a.rank - b.rank)])].filter(Boolean) : fileGroups).forEach((g) => {
            const hot = g === hotG;
            if (many && g.list.length < 3 && !g.missed && !hot) return;
            const p = GFX.project(cam, ...at(g.cx, g.cy)), ang = Math.atan2(g.cy - C.y, g.cx - C.x), ca = Math.cos(ang), sa = Math.sin(ang);
            c.textAlign = ca > 0.35 ? 'left' : ca < -0.35 ? 'right' : 'center';
            const label = g.missed ? `possibly missed · ${g.list.length}` : `${basename(g.path)} · ${g.list.length}`, tw = c.measureText(label).width;
            let x = p[0] + ca * (g.r + 9); const y = p[1] + sa * (g.r + 9) + (sa > 0.5 ? 10 : sa < -0.5 ? -2 : 4);
            // a label never leaves the stage (a narrow screen puts the far groups at its edge)
            x = c.textAlign === 'right' ? Math.max(x, tw + 6) : c.textAlign === 'left' ? Math.min(x, W - tw) : clamp(x, tw / 2 + 6, W - tw / 2);
            if (crowd) {   // only where nothing else is written
                const l = c.textAlign === 'right' ? x - tw : c.textAlign === 'center' ? x - tw / 2 : x;
                if (taken.some(b => l < b[0] + b[2] + 4 && b[0] < l + tw + 4 && y - 11 < b[1] + b[3] + 3 && b[1] < y + 6)) return;
                taken.push([l, y - 11, tw, 15]);
            }
            halo(label, x, y, hot ? '#fff' : g.missed ? COL.amber : crowd ? '#dfe5f2' : '#a4acb8', crowd ? 5 : 4);
        });
        c.globalAlpha = 1;
    }

    function frame(t) { render(t); return true; }

    // ── interaction ──
    function pick(x, y) {
        if (!cam) return null;
        const t = GFX.ok ? now() : 1e3; let best = null, bd = 1e9;
        for (const it of items) {
            const p = screen(it, t); if (!p) continue;
            const d = (p[0] - x) ** 2 + (p[1] - y) ** 2, r = Math.max(9, (it.cat === 'def' ? 30 : it.size || field.cell) / 2 + 5);
            if (d < r * r && d < bd) { bd = d; best = it; }
        }
        return best;
    }
    function move(x, y) {
        const it = pick(x, y);
        if (it !== hover) { hover = it; stage.style.cursor = it ? 'pointer' : 'default'; light(); invalidate(); }
        if (it) showTip(x, y, loc(it.x.path, it.x.line), `${it.x.text}`); else hideTip();
    }
    function down(x, y) { select(pick(x, y)); }
    function select(it) {
        S.sel = it; light();
        showPanel(it ? panelFor(it) : panelOverview());
        if (it) openSheet();
        invalidate();
    }
    function key(e) {
        const lit = items.filter(it => it.lit && it.cat !== 'def');
        if (!lit.length) return;
        const i = S.sel ? lit.indexOf(S.sel) : -1;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { select(lit[(i + 1) % lit.length]); e.preventDefault(); }
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { select(lit[(i - 1 + lit.length) % lit.length]); e.preventDefault(); }
        else if (e.key === 'Escape') select(null);
    }

    function panelFor(it) {
        const x = it.x, c = CAT[it.cat];
        const out = [el('h4', null, c.name), el('div', { class: 'loc' }, loc(x.path, x.line)), el('pre', null, highlight(x.text, m.symbol.name))];
        const rows = [];
        if (x.encl) rows.push(['in', x.encl]);
        if (x.kind) rows.push(['kind', x.kind]);
        if (x.target) rows.push(['bound to', x.target]);
        if (x.test) rows.push(['file', 'test']);
        if (rows.length) out.push(kv(rows));
        if (x.confidence) out.push(el('p', null, pill(x.confidence, x.confidence), ' ', x.confidence === 'exact' ? 'bound by scope, import or receiver type' : x.confidence === 'high' ? 'bound with a small doubt (a call through a parent type, say)' : 'a guess the index marks as uncertain'));
        if (it.cat === 'missed') out.push(el('div', { class: 'note warn' }, `Same name, but the receiver's type is unknown to the index. It is in a file that mentions ${m.possiblyMissed.types.slice(0, 3).join(', ') || 'this definition'}, so it may be a call to this definition: check it by hand.`));
        if (it.cat === 'other' || it.cat === 'def2') out.push(el('div', { class: 'note' }, 'The index binds this to a different definition with the same name.'));
        if (it.cat === 'external') out.push(el('div', { class: 'note' }, 'A call the index proved is to a library or a builtin, not to code in this repository.'));
        if (x.n > 1) out.push(el('p', null, `${x.n} uses of this definition on this line.`));
        if (it.cat === 'text') out.push(el('div', { class: 'note' }, 'Not code the index binds: a comment, a string or documentation.'));
        out.push(el('p', null, el('a', { class: 'btn', href: '#', onclick: (e) => { e.preventDefault(); select(null); } }, 'Back to overview')));
        return out;
    }

    function panelOverview() {
        const gr = m.graph, g = m.grep, out = [el('h3', null, m.symbol.qname), el('div', { class: 'loc' }, loc(m.symbol.path, m.symbol.line)), el('p', null, `${m.symbol.kind}${m.symbol.sig ? ` · ${m.symbol.sig}` : ''}`)];
        out.push(el('h4', null, 'What grep returned'));
        const cats = ['ref', 'missed', 'def2', 'other', 'unbound', 'external', 'text'];
        const list = [];
        const total = (c) => byCat[c] || 0;
        for (const c of cats) { if (!total(c)) continue; const dashed = c === 'missed'; list.push(row(c === 'ref' ? COL.accent : c === 'missed' ? COL.amber : c === 'def2' ? COL.violet : COL.dim, CAT[c].name, total(c) + (m.omittedMatches && c !== 'ref' && c !== 'missed' && c !== 'def2' ? '+' : ''), () => { const first = items.find(it => it.cat === c); if (first) select(first); }, dashed)); }
        out.push(kv([['grep', g.skipped ? 'not run (large repository)' : `${fmt(g.lines)} lines in ${plural(g.files, 'file')}${g.truncated ? ' (first ' + fmt(items.length) + ' drawn)' : ''}`], ['index', `${plural(gr.refs, 'use')} in ${plural(gr.files, 'file')}: ${gr.exact} exact${gr.high ? `, ${gr.high} high` : ''}${gr.uncertain ? `, ${gr.uncertain} uncertain` : ''}`]]));
        out.push(...list);
        if (m.omittedMatches) out.push(el('p', { style: 'font-size:11.5px;color:var(--dim)' }, `${fmt(m.omittedMatches)} more matches are counted but not drawn.`));
        if (m.possiblyMissed.total) {
            out.push(el('h4', null, 'Possibly missed'));
            out.push(el('div', { class: 'note warn' }, m.possiblyMissed.plausible
                ? `${m.possiblyMissed.plausible} call${m.possiblyMissed.plausible === 1 ? '' : 's'} named ${m.symbol.name} on a receiver of unknown type, in files that mention ${m.possiblyMissed.types.slice(0, 3).join(', ') || 'it'}. The index cannot say whether they reach this definition.`
                : `${m.possiblyMissed.total} unbound ${m.symbol.name}(…) call${m.possiblyMissed.total === 1 ? '' : 's'}; none is in a file that mentions ${m.possiblyMissed.types.slice(0, 3).join(', ') || 'it'}, so none is likely to be a call to it.`));
            for (const s of m.possiblyMissed.sites.slice(0, 8)) out.push(row(COL.amber, `${basename(s.path)}:${s.line}${s.recv ? `  ${s.recv}.${m.symbol.name}` : ''}`, null, () => { const it = items.find(i => i.cat === 'missed' && i.x.path === s.path && i.x.line === s.line); if (it) select(it); }, true));
        } else if (gr.complete) out.push(el('div', { class: 'note ok' }, gr.complete));
        if (m.elsewhere.length) {
            out.push(el('h4', null, 'Same name, bound to other definitions'));
            for (const e of m.elsewhere) out.push(row(COL.violet, `${e.qname}  ${basename(e.path)}`, plural(e.n, 'use')));
        }
        if (m.otherDefinitions.total) {
            out.push(el('h4', null, `Other definitions named ${m.symbol.name}`));
            for (const d of m.otherDefinitions.items) out.push(row(COL.violet, `${d.qname}  ${basename(d.path)}:${d.line}`, plural(d.refs, 'use')));
            if (m.otherDefinitions.total > m.otherDefinitions.items.length) out.push(el('p', null, `… ${m.otherDefinitions.total - m.otherDefinitions.items.length} more`));
        }
        if (m.notFullyParsed.length) out.push(el('div', { class: 'note warn' }, `${m.notFullyParsed.length} file${m.notFullyParsed.length === 1 ? '' : 's'} naming this have code the parser could not read: ${m.notFullyParsed.slice(0, 3).map(x => loc(x.path, x.line)).join(', ')}`));
        out.push(el('h4', null, 'Use'), el('p', null, 'Hover a point for its line, click to pin it. Arrow keys step through the uses, R replays.'));
        const sr = el('ul', { class: 'sr' }, items.filter(it => it.cat === 'ref').slice(0, 200).map(it => el('li', null, `${loc(it.x.path, it.x.line)} ${it.x.confidence || ''} ${it.x.text}`)));
        out.push(sr);
        return out;
    }

    return { enter, leave, frame, render, busy: (t) => t < T.end, resize: resize2, move, down, key, leaveStage() { if (hover) { hover = null; light(); invalidate(); } }, replay() { lastHud = ''; } };
})();

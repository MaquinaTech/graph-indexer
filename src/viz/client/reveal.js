// ── Reveal: every text match of a name, then what the index binds to the one definition ──────────
VIEWS.reveal = (() => {
    let m, items, groups, byCat, def, rect, hover = null, field = null, fileGroups = [], hudEls = null, lastHud = '';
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
        items = m.matches.map((x, i) => ({ i, x, cat: x.cat, lit: x.cat === 'def' || x.cat === 'ref' || x.cat === 'missed', cx: 0, cy: 0, a: 0 }));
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

    // phase 3: lit items around the definition, grouped by file
    function layoutFinal() {
        const R = rect, cx = R.x + R.w / 2, cy = R.y + R.h / 2 + 6;
        const refs = items.filter(it => it.cat === 'ref'), missed = items.filter(it => it.cat === 'missed');
        const byFile = new Map();
        for (const it of refs) (byFile.get(it.x.path) ?? byFile.set(it.x.path, []).get(it.x.path)).push(it);
        fileGroups = [...byFile].map(([path, list]) => ({ path, list })).sort((a, b) => (a.path < b.path ? -1 : 1));
        if (missed.length) fileGroups.push({ path: 'possibly missed', list: missed, missed: true });
        const unit = Math.max(6.5, Math.min(12, Math.min(R.w, R.h) / 46));
        const gr = (n) => Math.sqrt(n) * unit * 0.62 + unit * 0.9;
        const base = Math.min(R.w * 0.5, R.h * 0.5) - 54;
        const n = fileGroups.length;
        const rings = n > 28 ? 3 : n > 10 ? 2 : 1;
        const ordered = fileGroups.filter(g => !g.missed);
        const maxG = Math.max(0, ...fileGroups.map(g => gr(g.list.length)));
        let R0 = Math.min(base * 0.86, Math.max(84 + maxG, base * 0.66));
        ordered.forEach((g, k) => {
            const ring = k % rings;
            const ang = -Math.PI / 2 + (k / Math.max(1, ordered.length)) * Math.PI * 2 + (missed.length ? -0.0 : 0);
            const rad = R0 * (1 + ring * 0.34);
            g.r = gr(g.list.length);
            g.cx = cx + Math.cos(ang) * rad * (R.w > R.h ? 1.32 : 1); g.cy = cy + Math.sin(ang) * rad * (R.w > R.h ? 0.92 : 1);
            g.ang = ang;
        });
        const mg = fileGroups.find(g => g.missed);
        if (mg) { mg.r = gr(mg.list.length); mg.ang = Math.PI / 2; mg.cx = cx + (R.w > 900 ? R.w * 0.2 : 0); mg.cy = Math.min(R.y + R.h - mg.r - 26, cy + base * 0.98); }
        fileGroups.forEach((g, gi) => {
            g.list.forEach((it, k) => {
                const a = k * 2.399963, r = unit * 0.62 * Math.sqrt(k + 0.5);
                it.x1 = g.cx + Math.cos(a) * r; it.y1 = g.cy + Math.sin(a) * r; it.g = gi; it.size = unit * (it.cat === 'missed' ? 0.95 : 1.05);
            });
        });
        if (def) { def.x1 = cx; def.y1 = cy; def.size = 22; def.g = -1; }
        def && (def.x0 ??= cx);
        for (const it of items) if (!it.lit) { it.fall = Math.max(60, (field.bottom + 80) - it.y0) * (0.8 + (hash32(it.x.path + it.x.line) % 60) / 100); it.dx = ((hash32(it.x.text) % 100) - 50) * 0.5; }
    }

    function setupHud() {
        const g = m.grep, gr = m.graph;
        hudEls = {
            cap: el('div', { class: 'cap' }, ''),
            gnum: el('span', { class: 'num' }, '0'), gunit: el('span', { class: 'unit' }, ''),
            inum: el('span', { class: 'num' }, '0'), iunit: el('span', { class: 'unit' }, ''),
            sub: el('div', { class: 'sub' }, ''),
        };
        const small = hud;
        setHud(el('div', { class: 'sym' }, m.symbol.qname),
            hudEls.cap,
            el('div', { class: 'big' },
                el('div', { class: 'grep' }, hudEls.gnum, hudEls.gunit),
                el('span', { class: 'arrow' }, '→'),
                el('div', { class: 'gi' }, hudEls.inum, hudEls.iunit)),
            hudEls.sub);
        void small; void g; void gr;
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
        hover = null; lastHud = '';
        setupHud();
        setLegend([[COL.accent, 'exact: bound by scope, import or receiver type'], [COL.accent, 'high', true], [COL.amber, 'possibly missed: unknown receiver type', true], [COL.dim, 'not a use of this definition']]);
        showPanel(panelOverview());
        resize2();
    }
    function resize2() {
        if (!m) return;
        rect = { x: 28, y: 126, w: Math.max(200, S.w - S.panelW - 56), h: Math.max(160, S.h - 126 - Math.max(46, legendH())) };
        layoutField(); layoutFinal();
    }
    function leave() { hover = null; lastHud = ''; }

    // ── drawing ──
    function pos(it, t) {
        const fly = it.lit ? easeIO((t - T.fly0 - (it.g >= 0 ? it.g * 0.045 : 0)) / T.flyD) : 0;
        if (it.lit) return { x: lerp(it.x0, it.x1, fly), y: lerp(it.y0 ?? it.y1, it.y1, fly), fly };
        const ft = clamp((t - (sweepAt(it) + 0.35)) / 1.5);
        return { x: it.x0 + (it.dx || 0) * ft, y: it.y0 + (it.fall || 0) * ft * ft, fly: 0, ft };
    }
    const sweepAt = (it) => T.sweep0 + T.sweepD * ((it.x0 - field.minX) / Math.max(1, field.maxX - field.minX));

    function render(t) {
        begin2d();
        const c = ctx, N = items.length;
        const sweep = clamp((t - T.sweep0) / T.sweepD);
        // field labels
        if (t < T.fly0 + 0.4) {
            const la = clamp(t / 0.8) * (1 - clamp((t - T.sweep0) / 1.0));
            if (la > 0.01 && field.pitch >= 5) {
                c.font = '10px ui-monospace,Menlo,monospace'; c.textBaseline = 'alphabetic'; c.textAlign = 'left';
                for (const g of groups) {
                    if (g.bw < 44 || g.list.length < 2 && field.pitch < 9) continue;
                    c.fillStyle = `rgba(152,160,172,${0.7 * la})`;
                    const maxc = Math.max(4, Math.floor(g.bw / 6));
                    const b = basename(g.path);
                    c.fillText(b.length > maxc ? b.slice(0, maxc - 1) + '…' : b, g.bx, g.by + 8);
                }
            }
        }
        // sweep line
        if (t > T.sweep0 - 0.05 && t < T.sweep0 + T.sweepD + 0.5) {
            const sx = lerp(field.minX - 10, field.maxX + 10, sweep), a = 1 - clamp((t - T.sweep0 - T.sweepD) / 0.5);
            const g = c.createLinearGradient(sx - 90, 0, sx, 0); g.addColorStop(0, rgba(COL.accent, 0)); g.addColorStop(1, rgba(COL.accent, 0.16 * a));
            c.fillStyle = g; c.fillRect(sx - 90, rect.y - 10, 90, rect.h + 20);
            c.fillStyle = rgba(COL.accent2, 0.6 * a); c.fillRect(sx - 0.5, rect.y - 10, 1, rect.h + 20);
        }
        for (const it of items) it.pos = pos(it, t);
        // edges first
        const edges = [];
        for (const it of items) {
            if (it.cat !== 'ref' && it.cat !== 'missed') continue;
            const p = it.pos;
            const ep = easeOut((t - T.edge0 - (it.g || 0) * 0.04 - (it.i % 7) * 0.02) / T.edgeD);
            if (ep <= 0 || !def) continue;
            edges.push([it, p, ep]);
        }
        const dx0 = def ? def.x1 : 0, dy0 = def ? def.y1 : 0;
        c.lineCap = 'round';
        for (const [it, p, ep] of edges) {
            const hv = hover && (hover === it || hover.g === it.g);
            const dxv = dx0 - p.x, dyv = dy0 - p.y, d = Math.hypot(dxv, dyv) || 1;
            const bend = ((it.i % 2) ? 1 : -1) * 0.1 * d, qx = (p.x + dx0) / 2 - dyv / d * bend, qy = (p.y + dy0) / 2 + dxv / d * bend;
            const miss = it.cat === 'missed' || weak(it.x);
            c.beginPath();
            const steps = 14;
            for (let s = 0; s <= steps * ep; s++) { const u = s / steps; const x = (1 - u) * (1 - u) * p.x + 2 * (1 - u) * u * qx + u * u * dx0, y = (1 - u) * (1 - u) * p.y + 2 * (1 - u) * u * qy + u * u * dy0; s ? c.lineTo(x, y) : c.moveTo(x, y); }
            c.setLineDash(miss ? [4, 5] : []);
            c.strokeStyle = miss ? rgba(COL.amber, hv ? 0.85 : edges.length > 60 ? 0.17 : 0.34) : rgba(COL.accent, hv ? 0.95 : edges.length > 120 ? 0.14 : 0.26);
            c.lineWidth = hv ? 1.6 : 1;
            c.stroke();
            it.q = [qx, qy];
        }
        c.setLineDash([]);
        // pulses travelling to the definition
        if (!STATIC && t > T.edge0 + 1.4 && def) {
            c.globalCompositeOperation = 'lighter';
            let k = 0;
            for (const [it, p, ep] of edges) {
                if (it.cat !== 'ref' || ep < 1 || weak(it.x)) continue;
                if (++k > 90) break;
                const u = ((t * 0.32 + (it.i * 0.6180339) % 1) % 1), q = it.q;
                const x = (1 - u) * (1 - u) * p.x + 2 * (1 - u) * u * q[0] + u * u * dx0, y = (1 - u) * (1 - u) * p.y + 2 * (1 - u) * u * q[1] + u * u * dy0;
                const gr = c.createRadialGradient(x, y, 0, x, y, 6); gr.addColorStop(0, rgba(COL.accent2, 0.8)); gr.addColorStop(1, rgba(COL.accent2, 0));
                c.fillStyle = gr; c.fillRect(x - 6, y - 6, 12, 12);
            }
            c.globalCompositeOperation = 'source-over';
        }
        // items: the ones that fall away first, lit ones on top
        const order = [...items].sort((a, b) => (a.lit - b.lit));
        for (const it of order) {
            const appear = easeOut((t - (it.i / Math.max(1, N)) * T.appear) / 0.45);
            if (appear <= 0) { it.a = 0; continue; }
            const p = it.pos;
            const cls = clamp((t - sweepAt(it)) / 0.35);
            let x = p.x, y = p.y, a = appear, size = field.cell, color, round = 2, fillA = 1, stroke = null, dash = null;
            if (it.lit) {
                const f = p.fly;
                size = lerp(field.cell, it.size || 9, f);
                round = lerp(2, size / 2, f);
                const target = it.cat === 'def' ? '#ffffff' : (it.cat === 'missed' || weak(it.x)) ? COL.amber : COL.accent;
                if (cls > 0.6) {
                    if (it.cat === 'ref' && it.x.confidence === 'high') { stroke = COL.accent; fillA = 0.3; }
                    if (it.cat === 'missed' || (it.cat === 'ref' && weak(it.x))) { stroke = COL.amber; fillA = it.cat === 'missed' ? 0.12 : 0.25; dash = [2.5, 2.2]; }
                }
                color = mix('#c3cad6', target, easeOut(cls));
                a *= lerp(0.55, 1, cls);
                if (it.cat === 'def') { const k = easeOut((t - T.fly0) / 0.9); size = lerp(field.cell, 22, k); round = size / 2; }
            } else {
                const fade = cls * (1 - clamp((p.ft || 0) * 1.05));
                color = it.cat === 'def2' ? mix('#c3cad6', COL.violet, cls) : mix('#c3cad6', '#4a505b', cls);
                a *= lerp(0.55, 0.3, cls) * (1 - (p.ft || 0)) * 1; void fade;
                size = field.cell * lerp(1, 0.8, cls);
            }
            it.cx = x; it.cy = y; it.a = a; it.sz = size;
            if (a < 0.01) continue;
            const hv = hover === it || S.sel === it;
            if (it.lit && cls > 0.5 && it.cat !== 'missed' && it.pos.fly > 0.5) {
                c.globalCompositeOperation = 'lighter';
                const rr = size * (it.cat === 'def' ? 2.6 : 1.9);
                const g = c.createRadialGradient(x, y, 0, x, y, rr); g.addColorStop(0, rgba(it.cat === 'def' ? '#ffffff' : COL.accent, (it.cat === 'def' ? 0.5 : 0.22) * a)); g.addColorStop(1, rgba(COL.accent, 0));
                c.fillStyle = g; c.fillRect(x - rr, y - rr, rr * 2, rr * 2);
                c.globalCompositeOperation = 'source-over';
            }
            c.globalAlpha = a;
            roundRect(c, x - size / 2, y - size / 2, size, size, round);
            if (stroke) { c.fillStyle = rgba(stroke, fillA); c.fill(); c.setLineDash(dash || []); c.strokeStyle = stroke; c.lineWidth = 1.4; c.stroke(); c.setLineDash([]); } else { c.fillStyle = color; c.fill(); }
            if (hv) { c.globalAlpha = 1; roundRect(c, x - size / 2 - 3, y - size / 2 - 3, size + 6, size + 6, (size + 6) / 2); c.strokeStyle = '#fff'; c.lineWidth = 1.4; c.stroke(); }
            c.globalAlpha = 1;
        }
        // definition label and group labels
        if (def && t > T.fly0 + 0.8) {
            const k = easeOut((t - T.fly0 - 0.8) / 0.6);
            c.globalAlpha = k; c.textAlign = 'center'; c.font = '600 12px ui-monospace,Menlo,monospace'; c.fillStyle = COL.text;
            const sub = `${basename(m.symbol.path)}:${m.symbol.line}`;
            const w1 = c.measureText(m.symbol.name).width; c.font = '10.5px ui-monospace,Menlo,monospace'; const bw = Math.max(w1, c.measureText(sub).width) + 20;
            c.fillStyle = 'rgba(8,9,12,0.92)'; roundRect(c, def.x1 - bw / 2, def.y1 + 20, bw, 34, 6); c.fill();   // edges run under the label, never through it
            c.font = '600 12px ui-monospace,Menlo,monospace'; c.fillStyle = COL.text; c.fillText(m.symbol.name, def.x1, def.y1 + 35);
            c.font = '10.5px ui-monospace,Menlo,monospace'; c.fillStyle = COL.mut; c.fillText(sub, def.x1, def.y1 + 49);
            const many = fileGroups.length > 22;
            c.font = '10.5px ui-monospace,Menlo,monospace';
            fileGroups.forEach((g, gi) => {
                if (many && g.list.length < 3 && !g.missed) return;
                const ang = Math.atan2(g.cy - def.y1, g.cx - def.x1), ly = g.cy + Math.sin(ang) * (g.r + 8); let lx = g.cx + Math.cos(ang) * (g.r + 8);
                c.textAlign = Math.cos(ang) > 0.35 ? 'left' : Math.cos(ang) < -0.35 ? 'right' : 'center';
                c.fillStyle = g.missed ? COL.amber : COL.mut;
                const label = g.missed ? `possibly missed · ${g.list.length}` : `${basename(g.path)} · ${g.list.length}`;
                const yy = ly + (Math.sin(ang) > 0.5 ? 10 : Math.sin(ang) < -0.5 ? -2 : 4);
                // a label never leaves the stage (a narrow screen puts the far groups at its edge)
                const tw = c.measureText(label).width, W = S.w - S.panelW - 6;
                if (c.textAlign === 'right') lx = Math.max(lx, tw + 6); else if (c.textAlign === 'left') lx = Math.min(lx, W - tw); else lx = Math.min(Math.max(lx, tw / 2 + 6), W - tw / 2);
                c.lineJoin = 'round'; c.lineWidth = 4; c.strokeStyle = 'rgba(8,9,12,0.9)'; c.strokeText(label, lx, yy);   // a halo, so edges do not cut the letters
                c.fillText(label, lx, yy);
            });
            c.globalAlpha = 1;
        }
        updateHud(t);
    }

    function frame(t) {
        render(t);
        // keep going while animating, and ambient pulses afterwards
        return !STATIC || t < T.end;
    }

    // ── interaction ──
    function pick(x, y) {
        let best = null, bd = 12 * 12;
        for (const it of items) {
            if (it.a < 0.28) continue;
            const d = (it.cx - x) ** 2 + (it.cy - y) ** 2, r = Math.max(5, (it.sz || 8) / 2 + 3);
            if (d < Math.max(bd, 0) && d < r * r + 30) { bd = d; best = it; }
        }
        return best;
    }
    function move(x, y) {
        const it = pick(x, y);
        if (it !== hover) { hover = it; stage.style.cursor = it ? 'pointer' : 'default'; invalidate(); }
        if (it) showTip(x, y, loc(it.x.path, it.x.line), `${it.x.text}`); else hideTip();
    }
    function down(x, y) { const it = pick(x, y); select(it); }
    function select(it) {
        S.sel = it;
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

    return { enter, leave, frame, render, resize: resize2, move, down, key, leaveStage() { if (hover) { hover = null; invalidate(); } }, replay() { lastHud = ''; } };
})();

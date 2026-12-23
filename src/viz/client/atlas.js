// ── Atlas: the repository as a 3D map. Directories are clusters, files are points sized by how many
// references cross them, aggregated references are filaments bundled through the directory they share. ──
VIEWS.atlas = (() => {
    const HUES = ['#7ba5ff', '#a58bff', '#52d0c4', '#68b0e8', '#d08cf0', '#4fc3e0', '#8f9dff', '#7fd9ac', '#e8a0c8', '#9cc4ff'];
    const hex = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
    const FOV = 42 * Math.PI / 180;

    let m, N = 0, D = 0, E = 0, hueDepth = 1, showEdges = true;
    let dirs, nodes, pos, sizeArr, colArr, deg, edgesA, edgesB, edgeW, adj, nodeDir, searchHits = null;
    let scene = { r: 100 }, tops = [];
    let dots = null, wires = null, haze = null, near = null;   // the lists the GPU holds: files, links, directories, and the links of the file in use
    let cam, goal, hover = -1, sel = -1, proj = null, projDirty = true, drag = null, touches = new Map(), interacted = false, fly = null, lastEdgeK = 0, avoid = null, view = null;
    const symbolsByPath = new Map();

    // ── matrices (column-major) ──
    const mul = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o; };
    function perspective(fovy, aspect, n, f) { const t = 1 / Math.tan(fovy / 2), o = new Float32Array(16); o[0] = t / aspect; o[5] = t; o[10] = (f + n) / (n - f); o[11] = -1; o[14] = 2 * f * n / (n - f); return o; }
    function lookAt(e, c, up) {
        let zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2], zl = Math.hypot(zx, zy, zz) || 1; zx /= zl; zy /= zl; zz /= zl;
        let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx; const xl = Math.hypot(xx, xy, xz) || 1; xx /= xl; xy /= xl; xz /= xl;
        const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
        const o = new Float32Array(16);
        o[0] = xx; o[1] = yx; o[2] = zx; o[4] = xy; o[5] = yy; o[6] = zy; o[8] = xz; o[9] = yz; o[10] = zz; o[15] = 1;
        o[12] = -(xx * e[0] + xy * e[1] + xz * e[2]); o[13] = -(yx * e[0] + yy * e[1] + yz * e[2]); o[14] = -(zx * e[0] + zy * e[1] + zz * e[2]);
        return o;
    }

    // ── layout: directories are spheres packed on spheres, files a ball inside their directory ──
    const tilt = (v, h) => { const a = (h % 628) / 100, b = ((h >>> 10) % 314) / 100 - 1.57, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b); const x = v[0] * ca - v[2] * sa, z = v[0] * sa + v[2] * ca; return [x * cb - v[1] * sb, x * sb + v[1] * cb, z]; };
    const fib = (k, n) => { const y = n === 1 ? 0 : 1 - 2 * (k + 0.5) / n, r = Math.sqrt(Math.max(0, 1 - y * y)), a = k * 2.399963229728653; return [Math.cos(a) * r, y, Math.sin(a) * r]; };
    function layout() {
        const sp = 1.7;
        const kids = dirs.map(() => []);
        dirs.forEach((d, i) => { if (d.parent >= 0) kids[d.parent].push(i); });
        const own = dirs.map(() => []);
        nodes.forEach((n, i) => { if (n.dir >= 0) own[n.dir].push(i); });
        for (const list of own) list.sort((a, b) => deg[b] - deg[a] || a - b);
        const ro = own.map(l => (l.length ? 0.62 * Math.cbrt(l.length) * sp + 0.9 : 0));
        // a directory packs its own files (a ball) and its subdirectories (spheres): the biggest sits in the
        // middle, the others around it, so a deep chain of directories grows linearly, not by doubling
        const R = new Float64Array(dirs.length), local = dirs.map(() => []), coreOff = dirs.map(() => [0, 0, 0]);
        for (let i = dirs.length - 1; i >= 0; i--) {
            const items = kids[i].map(c => ({ c, r: R[c] }));
            if (ro[i]) items.push({ c: -1, r: ro[i] });
            if (!items.length) { R[i] = 0; continue; }
            items.sort((a, b) => b.r - a.r || (a.c < 0 ? -1 : b.c < 0 ? 1 : dirs[a.c].path < dirs[b.c].path ? -1 : 1));
            const big = items[0], rest = items.slice(1);
            if (!rest.length) { R[i] = big.r; if (big.c >= 0) local[i].push([big.c, [0, 0, 0]]); continue; }
            const sum2 = rest.reduce((a, x) => a + x.r * x.r, 0), rmax = rest[0].r;
            const Rs = Math.max((big.r + rmax) * 1.02, Math.sqrt(sum2 * 0.62));
            const hh = hash32(dirs[i].path);
            rest.forEach((x, k) => {
                const f = tilt(fib(k, rest.length), hh), off = [f[0] * Rs, f[1] * Rs, f[2] * Rs];
                if (x.c < 0) coreOff[i] = off; else local[i].push([x.c, off]);
            });
            if (big.c >= 0) local[i].push([big.c, [0, 0, 0]]);
            R[i] = Math.max(big.r, Rs + rmax);
        }
        const ctr = dirs.map(() => [0, 0, 0]);
        for (let i = 0; i < dirs.length; i++) {
            for (const [c, off] of local[i]) ctr[c] = [ctr[i][0] + off[0], ctr[i][1] + off[1], ctr[i][2] + off[2]];
        }
        dirs.forEach((d, i) => { d.c = ctr[i]; d.R = R[i] || 1; });
        pos = new Float32Array(N * 3);
        own.forEach((list, di) => {
            const n = list.length, hh = hash32(dirs[di].path + '#'), o = coreOff[di], c0 = ctr[di];
            list.forEach((ni, k) => {
                const f = tilt(fib(k, n), hh), rad = ro[di] * Math.cbrt((k + 0.5) / n);
                pos[ni * 3] = c0[0] + o[0] + f[0] * rad; pos[ni * 3 + 1] = c0[1] + o[1] + f[1] * rad; pos[ni * 3 + 2] = c0[2] + o[2] + f[2] * rad;
            });
        });
        // where a directory's files really are (its labels and glow belong there, not at its packing sphere's centre)
        const sub = dirs.map(() => []);
        for (let i = 0; i < N; i++) { let d = nodeDir[i]; while (d >= 0) { sub[d].push(i); d = dirs[d].parent; } }
        dirs.forEach((d, di) => {
            const L = sub[di];
            if (!L.length) { d.lc = d.c; d.lr = d.le = d.R || 1; return; }
            // the medoid: the file closest to all the others, so the label sits where most of the files are
            const smp = L.length > 120 ? Array.from({ length: 120 }, (_, k) => L[Math.floor(k * L.length / 120)]) : L;
            let best = smp[0], bs = Infinity;
            for (const i of smp) { let t = 0; for (const j of smp) t += Math.hypot(pos[i * 3] - pos[j * 3], pos[i * 3 + 1] - pos[j * 3 + 1], pos[i * 3 + 2] - pos[j * 3 + 2]); if (t < bs) { bs = t; best = i; } }
            const x = pos[best * 3], y = pos[best * 3 + 1], z = pos[best * 3 + 2];
            const ds = L.map(i => Math.hypot(pos[i * 3] - x, pos[i * 3 + 1] - y, pos[i * 3 + 2] - z)).sort((a, b) => a - b);
            d.lc = [x, y, z]; d.lr = Math.max(1.5, ds[Math.min(ds.length - 1, Math.floor(ds.length * 0.7))] * 1.25);
            d.le = Math.max(1.5, ds[Math.min(ds.length - 1, Math.floor(ds.length * 0.92))] * 1.1);   // where its files end: labels sit beyond it
        });
        let rr = 1;
        for (let i = 0; i < N; i++) rr = Math.max(rr, Math.hypot(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]));
        scene.r = rr + 2;
        // what the camera frames: the middle of the files, and the distance that holds nearly all of them
        scene.c = [0, 1, 2].map(k => { let t = 0; for (let i = 0; i < N; i++) t += pos[i * 3 + k]; return t / Math.max(1, N); });
        const far = Array.from({ length: N }, (_, i) => Math.hypot(pos[i * 3] - scene.c[0], pos[i * 3 + 1] - scene.c[1], pos[i * 3 + 2] - scene.c[2])).sort((a, b) => a - b);
        scene.fit = (far[Math.floor((N - 1) * 0.94)] || 1) * 1.04 + 2;
    }

    function prep(model) {
        m = model;
        dirs = m.dirs.map(([path, parent, files, syms]) => ({ path, parent, files, syms }));
        D = dirs.length;
        const depth = (i) => { let d = 0; while (dirs[i].parent >= 0) { i = dirs[i].parent; d++; } return d; };
        dirs.forEach((d, i) => { d.depth = depth(i); });
        // the level that tells the clusters apart: the first with at least four directories (a monorepo's
        // `packages/*` rather than `packages`)
        const perDepth = []; dirs.forEach(d => { perDepth[d.depth] = (perDepth[d.depth] || 0) + 1; });
        let hd = 1; while (hd < perDepth.length - 1 && perDepth[hd] < 4) hd++;
        if (!perDepth[hd]) hd = 1;
        hueDepth = hd;
        const top = []; dirs.forEach((d, i) => { if (d.depth === hd) top.push(i); });
        const topHue = new Map(top.map((i, k) => [i, k % HUES.length]));
        const hueOf = (i) => { while (i >= 0 && dirs[i].depth > hd) i = dirs[i].parent; return topHue.get(i) ?? 0; };
        dirs.forEach((d, i) => { d.hue = d.depth === 0 ? 0 : hueOf(i); });
        N = m.nodes.length; E = m.edges.length;
        nodes = m.nodes.map(([path, dir, syms, degree, test, lang], i) => ({ path, dir, syms, deg: degree, test: !!test, lang: m.langs[lang] }));
        deg = Float32Array.from(nodes, n => n.deg);
        nodeDir = Int32Array.from(nodes, n => n.dir);
        layout();
        let maxDeg = 1; for (let i = 0; i < N; i++) maxDeg = Math.max(maxDeg, deg[i]);
        // a point is about 6 px for a hundred files and 2 px for fifty thousand, whatever the scene's size in world units
        const s0 = 7.4 * Math.pow(Math.max(N, 20) / 100, -0.15) * 1.25 * scene.fit / 380;
        sizeArr = new Float32Array(N); colArr = new Float32Array(N * 3);
        const pal = HUES.map(rgb), teal = rgb(COL.teal);
        for (let i = 0; i < N; i++) {
            const k = Math.log1p(deg[i]) / Math.log1p(maxDeg);
            sizeArr[i] = (0.55 + 1.5 * k * k + 0.3 * Math.min(1, Math.log1p(nodes[i].syms) / 5)) * s0;
            const c = nodes[i].test ? teal : pal[dirs[nodes[i].dir]?.hue ?? 0];
            const dim = 0.6 + 0.5 * Math.sqrt(k);
            colArr[i * 3] = c[0] * dim; colArr[i * 3 + 1] = c[1] * dim; colArr[i * 3 + 2] = c[2] * dim;
        }
        edgesA = Int32Array.from(m.edges, e => e[0]); edgesB = Int32Array.from(m.edges, e => e[1]); edgeW = Float32Array.from(m.edges, e => e[2]);
        adj = null;
        symbolsByPath.clear();
        for (const k of ['reveal', 'ripple']) (M[k] || []).forEach((mod, idx) => { if (!mod.symbol) return; const a = symbolsByPath.get(mod.symbol.path) ?? symbolsByPath.set(mod.symbol.path, []).get(mod.symbol.path); a.push({ k, idx, qname: mod.symbol.qname }); });
    }
    function neighbors(i) {
        if (!adj) { adj = Array.from({ length: N }, () => []); for (let e = 0; e < E; e++) { adj[edgesA[e]].push([edgesB[e], edgeW[e], 1]); adj[edgesB[e]].push([edgesA[e], edgeW[e], 0]); } for (const l of adj) l.sort((a, b) => b[1] - a[1]); }
        return adj[i];
    }

    // ── the lists ──
    // a filament between two files: its control point is pulled toward the lowest directory they share
    function control(a, b) {
        const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2], bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
        let da = nodeDir[a], db = nodeDir[b];
        while (da !== db) { if (dirs[da].depth >= dirs[db].depth) da = dirs[da].parent; else db = dirs[db].parent; if (da < 0 || db < 0) { da = db = 0; break; } }
        const L = dirs[da], beta = Math.max(0.32, 0.8 - 0.11 * L.depth);
        return [lerp((ax + bx) / 2, L.c[0], beta), lerp((ay + by) / 2, L.c[1], beta), lerp((az + bz) / 2, L.c[2], beta)];
    }
    const P3 = (i) => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
    function build() {
        const d = new Float32Array(N * NODE), pal = HUES.map(rgb), amber = rgb(COL.amber), c0 = scene.c;
        for (let i = 0; i < N; i++) {
            // the files leave the middle one directory after another, turning into place
            const h = hash32(nodes[i].path), r = (h % 1000) / 1000, hue = dirs[nodeDir[i]]?.hue ?? 0, x = pos[i * 3] - c0[0], y = pos[i * 3 + 1] - c0[1], z = pos[i * 3 + 2] - c0[2];
            const col = [colArr[i * 3], colArr[i * 3 + 1], colArr[i * 3 + 2]];
            putNode(d, i, { p0: [c0[0] + (x * 0.5 - z * 0.8) * 0.16, c0[1] + y * 0.16, c0[2] + (z * 0.5 + x * 0.8) * 0.16], p1: P3(i), s0: sizeArr[i] * 0.3, s1: sizeArr[i] * 0.5, c0: [0.8, 0.88, 1], c1: col, born: 0.05 + r * 0.3, tint: 0.5 + r * 0.5, move: 0.15 + hue * 0.05 + r * 0.35, dur: 1.5, glow: 0.15 + 0.5 * Math.min(1, deg[i] / (deg[0] || 1)) });
        }
        GFX.upload(dots, d, N);
        let maxW = 1; for (let e = 0; e < E; e++) maxW = Math.max(maxW, edgeW[e]);
        const l = new Float32Array(E * LINK), stream = Math.min(E, 900);
        for (let e = 0; e < E; e++) {
            const a = edgesA[e], b = edgesB[e], doubt = m.edges[e][3] >= 50, k = Math.log1p(edgeW[e]) / Math.log1p(maxW);
            putLink(l, e, { a: P3(a), b: P3(b), c: control(a, b), ca: doubt ? amber : pal[dirs[nodeDir[a]]?.hue ?? 0], cb: doubt ? amber : pal[dirs[nodeDir[b]]?.hue ?? 0], width: 0.9 + k * 0.9, alpha: (0.07 + 0.22 * k) * (doubt ? 0.75 : 1), born: 1.25 + (e / E) * 0.9, grow: 0.8, flow: e < stream && !doubt ? 0.22 + 0.5 * k : 0, speed: 0.1 + (e % 11) * 0.008, tail: 11 });
        }
        GFX.upload(wires, l, E);
        // a faint cloud where each main directory's code is
        const cl = dirs.filter(q => q.depth >= 1 && q.depth <= 3 && q.files > 0).sort((a, b) => b.files - a.files).slice(0, 40), hz = new Float32Array(cl.length * NODE);
        cl.forEach((q, i) => putNode(hz, i, { p0: q.lc, s0: q.lr * 2, c0: pal[q.hue], born: 0.9 + i * 0.03, shape0: SHAPE.haze, alpha: 0.05 + 0.05 * Math.min(1, q.syms / 2000) }));
        GFX.upload(haze, hz, cl.length);
        GFX.upload(near, new Float32Array(0), 0);
    }
    /** The links of one file, drawn over the others: from it to what it uses, and from its users to it. */
    function linksOf(i) {
        const list = [];
        if (i >= 0) for (let e = 0; e < E && list.length < 600; e++) if (edgesA[e] === i || edgesB[e] === i) list.push(e);
        const l = new Float32Array(list.length * LINK), t = STATIC ? 0 : now(), out = rgb('#8fb4ff'), inn = rgb('#d9e6ff'), amber = rgb(COL.amber);
        list.forEach((e, k) => { const a = edgesA[e], b = edgesB[e], doubt = m.edges[e][3] >= 50, c = doubt ? amber : a === i ? out : inn; putLink(l, k, { a: P3(a), b: P3(b), c: control(a, b), ca: c, cb: c, width: 1.7, alpha: list.length > 80 ? 0.3 : 0.55, born: t + Math.min(0.4, k * 0.006), grow: 0.55, flow: doubt ? 0 : 1, speed: 0.34, tail: 7 }); });
        GFX.upload(near, l, list.length);
    }

    // ── camera ──
    // the distance at which the content's bounding sphere fills the free part of the stage
    function fitDist() {
        const free = Math.max(200, S.w - S.panelW), vh = Math.tan(FOV / 2), hh = vh * free / Math.max(1, S.h);
        const half = Math.atan(Math.min(vh, hh));
        return (scene.fit || scene.r) / Math.sin(half);
    }
    const CAM = ['yaw', 'pitch', 'dist', 'tx', 'ty', 'tz'];
    function resetCam() { const d = fitDist(), c = scene.c || [0, 0, 0]; goal = { yaw: 0.6, pitch: 0.34, dist: d, tx: c[0], ty: c[1], tz: c[2] }; cam = { ...goal, d0: d, vy: 0, vp: 0 }; }
    const settle = () => { for (const k of CAM) cam[k] = goal[k]; projDirty = true; };
    function eye() { const cp = Math.cos(cam.pitch); return [cam.tx + cam.dist * cp * Math.sin(cam.yaw), cam.ty + cam.dist * Math.sin(cam.pitch), cam.tz + cam.dist * cp * Math.cos(cam.yaw)]; }
    let MV, PR, VP;
    function matrices(t) {
        const e = eye();
        MV = lookAt(e, [cam.tx, cam.ty, cam.tz], [0, 1, 0]);
        PR = perspective(FOV, S.w / S.h, Math.max(0.05, scene.r * 0.004), scene.r * 16);
        PR[8] = S.panelW / S.w; // centre the scene in the part of the stage the panel leaves free
        VP = mul(PR, MV);
        view = { V: MV, P: PR, dist: cam.dist, scale: pxScale(), far: cam.dist + scene.fit * 1.6 };
    }
    function project(x, y, z) { const w = VP[3] * x + VP[7] * y + VP[11] * z + VP[15]; if (w <= 0) return null; return [(VP[0] * x + VP[4] * y + VP[8] * z + VP[12]) / w * S.w / 2 + S.w / 2, -(VP[1] * x + VP[5] * y + VP[9] * z + VP[13]) / w * S.h / 2 + S.h / 2, w]; }
    function projectAll() {
        if (!proj || proj.length !== N * 3) proj = new Float32Array(N * 3);
        const hw = S.w / 2, hh = S.h / 2;
        for (let i = 0; i < N; i++) {
            const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
            const w = VP[3] * x + VP[7] * y + VP[11] * z + VP[15];
            if (w <= 0) { proj[i * 3 + 2] = -1; continue; }
            proj[i * 3] = (VP[0] * x + VP[4] * y + VP[8] * z + VP[12]) / w * hw + hw; proj[i * 3 + 1] = -(VP[1] * x + VP[5] * y + VP[9] * z + VP[13]) / w * hh + hh; proj[i * 3 + 2] = w;
        }
        projDirty = false;
    }
    const pxScale = () => (S.h / 2) / Math.tan(FOV / 2);
    const worldToPx = (r, w) => r * pxScale() / Math.max(w, 1e-3);

    // ── frame ──
    function frame(t) {
        const dt = S.dt || 0.016;
        if (fly) { const k = easeIO((performance.now() - fly.t0) / fly.ms); for (const key of CAM) goal[key] = cam[key] = lerp(fly.from[key], fly.to[key], k); if (k >= 1) fly = null; projDirty = true; }
        else {
            if (!drag && (Math.abs(cam.vy) > 1e-4 || Math.abs(cam.vp) > 1e-4)) { goal.yaw += cam.vy * dt; goal.pitch = clamp(goal.pitch + cam.vp * dt, -1.5, 1.5); const f = Math.exp(-dt * 4.2); cam.vy *= f; cam.vp *= f; }
            if (!interacted && !STATIC && FIXED_T == null) goal.yaw += dt * 0.05 * S.rate;
            else if (!interacted && FIXED_T != null && !STATIC) goal.yaw = 0.6 + FIXED_T * 0.05;
            // the camera follows the hand with a little weight
            const k = STATIC || FIXED_T != null ? 1 : 1 - Math.exp(-dt * 16); let far = 0;
            for (const key of CAM) { const q = goal[key] - cam[key]; far = Math.max(far, Math.abs(q)); cam[key] += q * k; }
            if (far > 1e-5) projDirty = true;
        }
        render(t);
        return true;
    }
    function render(t) {
        if (!m) return;
        if (!GFX.ok) t = 1e3;
        const rest = cam.dist;
        cam.dist = rest * (1 + 0.55 * (1 - easeOut(t / 2.4)));   // the camera comes in while the files spread
        matrices(t);
        cam.dist = rest;
        // level of detail: far away few filaments (the strongest), close all of them
        const ratio = clamp((cam.dist / cam.d0 - 0.3) / 0.9);
        const kEdges = lastEdgeK = showEdges ? Math.min(E, Math.max(Math.min(E, 1400), Math.round(E * Math.pow(1 - ratio, 1.7)))) : 0;
        const dimmed = sel >= 0 || searchHits;
        if (GFX.ok) {
            GFX.begin(view, t);
            GFX.nodes(dots, { min: 1, max: 26, small: 0.35 });   // what is not in use shrinks: it must not cover what is
            GFX.nodes(haze, { light: true, max: Math.max(S.w, S.h) });
            GFX.links(wires, { count: kEdges, seg: kEdges > 5000 ? 7 : 12, alpha: Math.min(1.5, Math.pow(1400 / Math.max(1400, kEdges), 0.32)) * (dimmed ? 0.04 : 1) });
            GFX.links(near, { seg: 36 });
            GFX.end({ bloom: 1.05, h1: HUES[tops[0] ?? 0], h2: HUES[tops[1] ?? 1] });
        }
        if (!ink(`${cam.yaw.toFixed(4)}|${cam.pitch.toFixed(4)}|${cam.dist.toFixed(3)}|${cam.tx.toFixed(3)}|${cam.ty.toFixed(3)}|${cam.tz.toFixed(3)}|${Math.min(t, 3).toFixed(2)}|${hover}|${sel}|${searchHits?.length}|${showEdges}|${GFX.ok}`) && !fading) return;
        begin2d();
        if (!GFX.ok) { GFX.paint(view, dots, wires, kEdges); GFX.paint(view, null, near); }
        ctx.globalAlpha = 1;
        drawLabels(ctx, clamp((t - 1.5) / 0.7));
        drawMarks(ctx);
    }
    const at2d = (i) => GFX.project(view, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);

    // a directory's name; a generic one ('src', 'lib') carries its parent's
    const GENERIC = new Set(['src', 'lib', 'app', 'apps', 'packages', 'pkg', 'source', 'sources', 'main', 'java', 'core', 'internal', 'modules', 'dist', 'build', 'test', 'tests']);
    function dirName(d) {
        const parts = d.path.split('/'), last = parts[parts.length - 1] || d.path;
        return GENERIC.has(last) && parts.length > 1 ? parts.slice(-2).join('/') : last;
    }
    let fading = false;
    function drawLabels(c, show) {
        fading = false;
        if (show <= 0) return;
        c.textBaseline = 'middle'; c.textAlign = 'center'; c.lineJoin = 'round';
        avoid ??= taken2d();
        const placed = [...avoid], W = S.w - S.panelW, k = STATIC || FIXED_T != null ? 1 : 1 - Math.exp(-(S.dt || 0.016) * 7);
        const fits = (x, y, w, h) => { if (x < 4 || x + w > W - 4 || y < 4 || y + h > S.h - 4) return false; for (const r of placed) if (x < r[0] + r[2] && x + w > r[0] && y < r[1] + r[3] && y + h > r[1]) return false; return true; };
        const cand = [];
        for (let i = 1; i < dirs.length; i++) {
            const d = dirs[i]; d.want = 0;
            // a generic parent ('packages') is not a place: its children, one level down, are labelled instead
            if (hueDepth > 1 && d.depth < hueDepth) continue;
            const p = GFX.project(view, d.lc[0], d.lc[1], d.lc[2]); if (!p) continue;
            const r = worldToPx(d.lr, p[2]), prim = d.depth <= hueDepth, need = (prim ? 16 : 56 + (d.depth - hueDepth) * 12) * (d.la > 0.05 ? 0.85 : 1);   // one already shown is kept a little longer
            if (p[0] < -r || p[1] < -r || p[0] > S.w + r || p[1] > S.h + r) continue;
            if (r < need || r > S.h * 2.2 && d.depth > 1) continue;
            const y = p[1] - Math.min(worldToPx(d.le, p[2]), 90) - (prim ? 20 : 12);   // above the cluster, so its points stay readable
            cand.push([d, p[0], y, r, prim]);
        }
        cand.sort((a, b) => b[4] - a[4] || a[0].depth - b[0].depth || (b[0].la > 0.05) - (a[0].la > 0.05) || b[3] - a[3]);
        let drawn = 0;
        for (const q of cand) {
            const [d, x, y, r, prim] = q;
            d.name ??= dirName(d); c.font = prim ? '600 12px system-ui,sans-serif' : '11px system-ui,sans-serif';
            d.tw ??= c.measureText(d.name).width;
            const w = d.tw + 14, h = prim && r > 34 ? 32 : 16;   // the file-count line under a main label counts as part of it
            if (drawn < 34 && fits(x - w / 2, y - 9, w, h + 2)) { placed.push([x - w / 2, y - 9, w, h + 2]); drawn++; d.want = prim ? 0.98 : 0.75; }
        }
        for (const [d, x, y, r, prim] of cand) {
            d.la = lerp(d.la || 0, d.want, k); if (Math.abs(d.la - d.want) > 0.01) fading = true; else d.la = d.want;
            if (d.la < 0.02) continue;
            c.globalAlpha = d.la * show * (sel >= 0 || searchHits ? 0.45 : 1);
            c.font = prim ? '600 12px system-ui,sans-serif' : '11px system-ui,sans-serif';
            c.lineWidth = 4; c.strokeStyle = 'rgba(7,8,12,.8)'; c.strokeText(d.name, x, y); c.fillStyle = prim ? '#eef1f6' : '#aab1bd'; c.fillText(d.name, x, y);
            if (prim && r > 34) { d.sub ??= plural(d.files, 'file'); c.font = '10.5px system-ui,sans-serif'; c.strokeText(d.sub, x, y + 14); c.fillStyle = HUES[d.hue]; c.fillText(d.sub, x, y + 14); }
        }
        c.globalAlpha = show;
        // file labels: the pointed-at one, the selected one, search matches, and the big points when close
        c.font = '11px ui-monospace,Menlo,monospace'; c.textAlign = 'left';
        const label = (i, strong) => {
            const p = at2d(i); if (!p) return false;
            const text = basename(nodes[i].path), w = c.measureText(text).width + 10;
            if (!strong && !fits(p[0] + 8, p[1] - 8, w, 16)) return false;
            placed.push([p[0] + 8, p[1] - 8, w, 16]);
            c.lineWidth = 4; c.strokeStyle = 'rgba(7,8,12,.88)'; c.strokeText(text, p[0] + 11, p[1]); c.fillStyle = strong ? '#fff' : '#cfd5de'; c.fillText(text, p[0] + 11, p[1]);
            return true;
        };
        if (hover >= 0) label(hover, true);
        if (sel >= 0 && sel !== hover) label(sel, true);
        if (sel >= 0) for (const [j] of neighbors(sel).slice(0, 12)) label(j, false);
        else if (searchHits) for (const i of searchHits.slice(0, 25)) label(i, false);
        else if (N <= 40 || cam.dist < cam.d0 * 0.55) for (let i = 0, n = 0; i < Math.min(N, 900) && n < (N <= 40 ? 40 : 16); i++) { const p = at2d(i); if (p && worldToPx(sizeArr[i], p[2]) >= 9 && label(i, false)) n++; }   // files come sorted by degree
        c.globalAlpha = 1;
    }
    function drawMarks(c) {
        for (const [i, r, col] of [[hover, 9, 'rgba(255,255,255,.9)'], [sel, 12, rgba(COL.accent2, 0.9)]]) {
            const p = i >= 0 ? at2d(i) : null; if (!p) continue;
            c.beginPath(); c.arc(p[0], p[1], Math.max(r, worldToPx(sizeArr[i], p[2]) / 2 + 5), 0, Math.PI * 2); c.strokeStyle = col; c.lineWidth = 1.4; c.stroke();
        }
    }

    // ── interaction ──
    function pickNode(x, y) {
        if (!VP) return -1;
        if (projDirty || !proj || proj.length !== N * 3) projectAll();
        let best = -1, bd = 1e9; const sc = pxScale();
        for (let i = 0; i < N; i++) {
            const w = proj[i * 3 + 2]; if (w <= 0) continue;
            const dx = proj[i * 3] - x, dy = proj[i * 3 + 1] - y; const d = dx * dx + dy * dy;
            const r = Math.max(6, Math.min(24, sizeArr[i] * sc / w / 2 + 3));
            if (d < r * r && d < bd) { bd = d; best = i; }
        }
        return best;
    }
    function flyTo(to, ms = 1100) { const from = {}; for (const k of CAM) from[k] = cam[k]; fly = { from, to: { ...from, ...to }, t0: performance.now(), ms: STATIC ? 1 : ms }; cam.vy = cam.vp = 0; interacted = true; if (STATIC) { Object.assign(goal, fly.to); settle(); fly = null; } invalidate(); }
    /** A selected file and its neighbours, or the files a search found, stand out; the rest steps back. */
    function light() {
        const on = sel >= 0 ? new Set(neighbors(sel).slice(0, 400).map(x => x[0])) : searchHits ? new Set(searchHits) : null;
        GFX.emphasize(dots, (i) => (!on ? 1 : i === sel ? 2 : on.has(i) ? 1.35 : 0.06), now());
        linksOf(sel);
        fading = true;
    }
    function select(i, { fly: doFly = false } = {}) {
        sel = i; S.sel = i >= 0 ? i : null;
        light();
        if (i >= 0) {
            showPanel(panelFor(i)); openSheet();
            if (doFly) flyTo({ tx: pos[i * 3], ty: pos[i * 3 + 1], tz: pos[i * 3 + 2], dist: Math.min(cam.dist, scene.fit * 1.1) });
        } else showPanel(panelOverview());
        invalidate();
    }
    function panelFor(i) {
        const n = nodes[i], out = [el('h4', null, 'File'), el('h3', null, n.path)];
        out.push(kv([['directory', n.path.includes('/') ? n.path.slice(0, n.path.lastIndexOf('/')) : '(root)'], ['language', n.lang || '?'], ['symbols', fmt(n.syms)], ['references across files', fmt(n.deg)], ['kind', n.test ? 'test' : 'source']]));
        const models = symbolsByPath.get(n.path);
        if (models) { out.push(el('h4', null, 'Open')); for (const x of models) out.push(el('p', null, el('a', { class: 'btn', href: '#', onclick: (e) => { e.preventDefault(); setView(x.k, x.idx); } }, `${x.k === 'reveal' ? 'Reveal' : 'Ripple'} ${x.qname}`))); }
        const nb = neighbors(i);
        if (nb.length) {
            out.push(el('h4', null, 'Most connected files'));
            for (const [j, w, outgoing] of nb.slice(0, 10)) out.push(row(outgoing ? COL.accent : COL.mut, basename(nodes[j].path) + '  ' + (nodes[j].path.includes('/') ? nodes[j].path.slice(0, nodes[j].path.lastIndexOf('/')) : ''), `${outgoing ? '→' : '←'} ${fmt(w)}`, () => select(j, { fly: true })));
        } else out.push(el('p', null, 'No reference crosses this file in the part of the map that is drawn.'));
        out.push(el('p', null, el('a', { class: 'btn', href: '#', onclick: (e) => { e.preventDefault(); select(-1); } }, 'Back to overview')));
        return out;
    }
    function panelOverview() {
        const st = m.stats, out = [el('h3', null, m.root || 'repository')];
        out.push(kv([['files', fmt(st.files)], ['symbols', fmt(st.symbols)], ['references', `${fmt(st.refs)} (${fmt(st.resolved)} bound, ${fmt(st.exact)} exact)`], ['drawn', `${fmt(N)} files, ${fmt(E)} file-to-file links`]]));
        if (m.omitted.files || m.omitted.edges) out.push(el('div', { class: 'note' }, `${fmt(m.omitted.files)} files and ${fmt(m.omitted.edges)} lighter links are counted but not drawn: the map keeps the files most references cross.`));
        const top = dirs.map((d, i) => [d, i]).filter(([d]) => d.depth === hueDepth).sort((a, b) => b[0].files - a[0].files).slice(0, 10);
        if (top.length) out.push(el('h4', null, 'Largest directories'));
        for (const [d, i] of top) out.push(row(HUES[d.hue], d.path, fmt(d.files), () => { flyTo({ tx: d.lc[0], ty: d.lc[1], tz: d.lc[2], dist: Math.max(scene.r * 0.05, d.lr * 3.4) }); }, false, d.files / Math.max(1, top[0][0].files)));
        out.push(el('h4', null, 'How to read it'));
        out.push(el('p', null, 'Each point is a file; clusters are directories. Filaments are references that cross files, bundled through the directory they share. Amber filaments are mostly uncertain bindings. Drag to orbit, scroll to zoom, right-drag or shift-drag to pan, click a file.'));
        out.push(el('ul', { class: 'sr' }, top.map(([d]) => el('li', null, `${d.path}: ${d.files} files`))));
        return out;
    }

    function enter(model) {
        prep(model);
        GFX.init(); dots = GFX.mesh(); wires = GFX.mesh(); haze = GFX.mesh(); near = GFX.mesh();
        build();
        tops = [...new Set(dirs.filter(d => d.depth === hueDepth).sort((a, b) => b.files - a.files).map(d => d.hue))];
        if (HASH.has('debug')) window.__gi = { get nodes() { return nodes; }, get dirs() { return dirs; }, get pos() { return pos; }, project, get cam() { return cam; }, get sizes() { return sizeArr; } };
        resetCam(); hover = -1; sel = -1; searchHits = null; interacted = false; fly = null; projDirty = true; avoid = null;
        const st = m.stats;
        setHud(el('div', { class: 'sym' }, m.root || 'repository'), el('div', { class: 'cap' }, 'atlas'),
            el('div', { class: 'big' }, el('div', { class: 'gi' }, el('span', { class: 'num' }, fmt(st.files)), el('span', { class: 'unit' }, 'files')), el('div', { class: 'grep' }, el('span', { class: 'num' }, fmt(st.symbols)), el('span', { class: 'unit' }, 'symbols'))),
            el('div', { class: 'sub' }, `${fmt(E)} links between files, bundled through shared directories`));
        setLegend([[COL.accent, 'file, sized by the references that cross it'], [COL.accent, 'filament: bound references', false, 'line'], [COL.amber, 'filament: mostly uncertain bindings', false, 'line'], [COL.teal, 'test file']]);
        showPanel(panelOverview());
        $('#q').value = '';
        // #dist=0.4 (of the default), #yaw=, #pitch=, #focus=<path text>: views for screenshots and links
        if (HASH.has('dist')) goal.dist = cam.d0 * parseFloat(HASH.get('dist'));
        if (HASH.has('yaw')) goal.yaw = parseFloat(HASH.get('yaw'));
        if (HASH.has('pitch')) goal.pitch = parseFloat(HASH.get('pitch'));
        if (HASH.has('focus')) { const q = HASH.get('focus').toLowerCase(), hits = []; for (let i = 0; i < N; i++) if (nodes[i].path.toLowerCase().includes(q)) hits.push(i); if (hits.length) { searchHits = hits; light(); flyToHits(); if (fly) { Object.assign(goal, fly.to); fly = null; } } }
        settle();
        if (!GFX.ok) toast('WebGL2 is not available: drawing with Canvas 2D');
    }
    $('#links').addEventListener('click', () => { showEdges = !showEdges; $('#links').setAttribute('aria-pressed', String(showEdges)); invalidate(); });
    function leave() { fly = null; drag = null; touches.clear(); GFX.free(dots, wires, haze, near); }

    function doSearch(q) {
        q = q.trim().toLowerCase();
        if (!q) { searchHits = null; light(); if (sel < 0) showPanel(panelOverview()); invalidate(); return; }
        searchHits = [];
        for (let i = 0; i < N; i++) if (nodes[i].path.toLowerCase().includes(q)) searchHits.push(i);
        sel = -1; S.sel = null; light();
        showPanel([el('h4', null, 'Search'), el('h3', null, `${fmt(searchHits.length)} file${searchHits.length === 1 ? '' : 's'} match “${q}”`), ...searchHits.slice(0, 40).map(i => row(HUES[dirs[nodes[i].dir]?.hue ?? 0], nodes[i].path, null, () => select(i, { fly: true }))), searchHits.length > 40 ? el('p', null, `… ${searchHits.length - 40} more`) : null, el('p', { style: 'color:var(--dim)' }, 'Enter flies to the matches, Escape clears.')]);
        invalidate();
    }
    function flyToHits() {
        if (!searchHits?.length) return;
        let cx = 0, cy = 0, cz = 0; for (const i of searchHits) { cx += pos[i * 3]; cy += pos[i * 3 + 1]; cz += pos[i * 3 + 2]; }
        cx /= searchHits.length; cy /= searchHits.length; cz /= searchHits.length;
        let r = 1; for (const i of searchHits) r = Math.max(r, Math.hypot(pos[i * 3] - cx, pos[i * 3 + 1] - cy, pos[i * 3 + 2] - cz));
        flyTo({ tx: cx, ty: cy, tz: cz, dist: Math.max(scene.r * 0.06, Math.min(cam.d0, r * 3.2)) });
    }
    $('#q').addEventListener('input', (e) => { if (S.view === VIEWS.atlas) doSearch(e.target.value); });
    $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') flyToHits(); else if (e.key === 'Escape') { e.target.value = ''; doSearch(''); stage.focus(); } e.stopPropagation(); });

    function move(x, y, e) {
        if (touches.has(e.pointerId)) touches.set(e.pointerId, [x, y]);
        if (drag && (e.buttons || e.pointerType === 'touch')) {
            if (touches.size >= 2) {
                const pts = [...touches.values()], d = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]), mx = (pts[0][0] + pts[1][0]) / 2, my = (pts[0][1] + pts[1][1]) / 2;
                if (drag.pinch) { goal.dist = clamp(goal.dist * drag.pinch / d, scene.r * 0.03, scene.r * 8); pan(mx - drag.mx, my - drag.my); }
                drag.pinch = d; drag.mx = mx; drag.my = my; projDirty = true; invalidate(); return;
            }
            const dx = x - drag.x, dy = y - drag.y; drag.x = x; drag.y = y;
            if (Math.abs(x - drag.x0) + Math.abs(y - drag.y0) > 3) drag.moved = true;
            if (drag.pan) pan(dx, dy); else { goal.yaw -= dx * 0.0052; goal.pitch = clamp(goal.pitch + dy * 0.0052, -1.5, 1.5); const f = 0.0052 / Math.max(0.008, S.dt || 0.016) * 0.6; cam.vy = lerp(cam.vy, -dx * f, 0.5); cam.vp = lerp(cam.vp, dy * f, 0.5); }
            projDirty = true; interacted = true; hideTip(); invalidate(); return;
        }
        const i = pickNode(x, y);
        if (i !== hover) { hover = i; stage.style.cursor = i >= 0 ? 'pointer' : 'grab'; invalidate(); }
        if (i >= 0) showTip(x, y, nodes[i].path, `${fmt(nodes[i].syms)} symbols · ${fmt(nodes[i].deg)} references cross it`); else hideTip();
    }
    function pan(dx, dy) {
        // the content follows the pointer: the target moves against the screen-right vector and along screen-up
        const k = cam.dist * Math.tan(FOV / 2) * 2 / S.h;
        const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), sp = Math.sin(cam.pitch), cp = Math.cos(cam.pitch);
        const rx = cy, rz = -sy, ux = -sp * sy, uy = cp, uz = -sp * cy;
        goal.tx += (-rx * dx + ux * dy) * k; goal.ty += uy * dy * k; goal.tz += (-rz * dx + uz * dy) * k;
    }
    function down(x, y, e) {
        touches.set(e.pointerId, [x, y]);
        drag = { x, y, x0: x, y0: y, pan: e.button === 2 || e.shiftKey || e.button === 1, moved: false };
        if (touches.size === 2) { const pts = [...touches.values()]; drag.pinch = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]); drag.mx = (pts[0][0] + pts[1][0]) / 2; drag.my = (pts[0][1] + pts[1][1]) / 2; }
        stage.style.cursor = 'grabbing'; cam.vy = cam.vp = 0; fly = null; interacted = true;
    }
    function up(x, y, e) {
        touches.delete(e.pointerId);
        const wasClick = drag && !drag.moved && touches.size === 0;
        if (touches.size === 0) drag = null;
        stage.style.cursor = hover >= 0 ? 'pointer' : 'grab';
        if (wasClick) { const i = pickNode(x, y); if (i >= 0) { select(i); } else if (sel >= 0) select(-1); }
    }
    function wheel(x, y, e) {
        const k = Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016));
        // zoom toward the point under the pointer: move the target a little toward it
        const before = goal.dist; goal.dist = clamp(goal.dist * k, scene.r * 0.03, scene.r * 8);
        if (k < 1) { const i = pickNode(x, y); if (i >= 0) { const f = (1 - goal.dist / before) * 0.5; goal.tx += (pos[i * 3] - goal.tx) * f; goal.ty += (pos[i * 3 + 1] - goal.ty) * f; goal.tz += (pos[i * 3 + 2] - goal.tz) * f; } }
        interacted = true; fly = null; projDirty = true; invalidate();
    }
    function key(e) {
        const k = e.key;
        if (k === 'ArrowLeft') goal.yaw -= 0.16; else if (k === 'ArrowRight') goal.yaw += 0.16; else if (k === 'ArrowUp') goal.pitch = clamp(goal.pitch + 0.12, -1.5, 1.5); else if (k === 'ArrowDown') goal.pitch = clamp(goal.pitch - 0.12, -1.5, 1.5);
        else if (k === '+' || k === '=') goal.dist = Math.max(scene.r * 0.03, goal.dist * 0.82); else if (k === '-') goal.dist = Math.min(scene.r * 8, goal.dist / 0.82);
        else if (k === '0' || k === 'Home') { const c = scene.c; flyTo({ yaw: 0.6, pitch: 0.34, dist: cam.d0, tx: c[0], ty: c[1], tz: c[2] }); } else if (k === '/') { $('#q').focus(); e.preventDefault(); return; }
        else if (k === 'Escape') { select(-1);  $('#q').value = ''; doSearch(''); } else return;
        e.preventDefault(); interacted = true; projDirty = true; invalidate();
    }

    return { enter, leave, frame, render, busy: (t) => t < 2.8 || !!fly || !!drag || Math.abs(cam?.vy) > 0.01 || Math.abs(cam?.vp) > 0.01,
        resize() { projDirty = true; avoid = null; if (cam && !fly) { const was = Math.abs(goal.dist - cam.d0) < 1e-3; cam.d0 = fitDist(); if (was) { goal.dist = cam.d0; if (!interacted) settle(); } } },
        move, down, up, wheel, key, cancel() { drag = null; touches.clear(); }, leaveStage() { if (hover >= 0) { hover = -1; invalidate(); } }, replay() { resetCam(); interacted = false; },
        stats() { return { gl: GFX.ok, nodes: N, edges: E, edgesDrawn: lastEdgeK }; } };
})();

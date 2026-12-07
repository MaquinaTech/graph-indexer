// ── Atlas: the repository as a 3D map. Directories are clusters, files are points sized by how many
// references cross them, aggregated references are bundled filaments. Hand-written WebGL2 (one draw
// call for the points, one for the filaments), with a Canvas 2D fallback. ───────────────────────────
VIEWS.atlas = (() => {
    const HUES = ['#7ba5ff', '#a58bff', '#52d0c4', '#68b0e8', '#d08cf0', '#4fc3e0', '#8f9dff', '#7fd9ac', '#e8a0c8', '#9cc4ff'];
    const hex = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
    const SEG = 6; // segments per filament
    const FOV = 48 * Math.PI / 180;

    let m, N = 0, D = 0, E = 0, hueDepth = 1, showEdges = true;
    let dirs, nodes, pos, sizeArr, colArr, flagArr, deg, edgesA, edgesB, edgeW, adj, nodeDir, searchHits = null;
    let scene = { r: 100 };
    let gl = null, useGL = false, P = {}, B = {}, edgeVerts = 0, uAlphaBase = 1;
    let cam, hover = -1, sel = -1, proj = null, projDirty = true, dirScreen = [], lastT = 0, drag = null, touches = new Map(), interacted = false, fly = null, lastEdgeK = 0, pointerAt = null;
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
        // the content's own bounding sphere: the camera frames this, not the origin's farthest reach
        let lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30];
        for (let i = 0; i < N; i++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], pos[i * 3 + k]); hi[k] = Math.max(hi[k], pos[i * 3 + k]); }
        scene.c = [0, 1, 2].map(k => (lo[k] + hi[k]) / 2);
        let fr = 1; for (let i = 0; i < N; i++) fr = Math.max(fr, Math.hypot(pos[i * 3] - scene.c[0], pos[i * 3 + 1] - scene.c[1], pos[i * 3 + 2] - scene.c[2]));
        scene.fit = fr * 1.06 + 2;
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
        const s0 = 6 * Math.pow(Math.max(N, 20) / 100, -0.15) * 1.25 * scene.r / 380;
        sizeArr = new Float32Array(N); colArr = new Float32Array(N * 3); flagArr = new Float32Array(N);
        const pal = HUES.map(hex), teal = hex('#4fd1c5');
        for (let i = 0; i < N; i++) {
            const k = Math.log1p(deg[i]) / Math.log1p(maxDeg);
            sizeArr[i] = (0.55 + 1.5 * k * k + 0.3 * Math.min(1, Math.log1p(nodes[i].syms) / 5)) * s0;
            const c = nodes[i].test ? teal : pal[dirs[nodes[i].dir]?.hue ?? 0];
            const dim = 0.55 + 0.45 * Math.sqrt(k);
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

    // ── WebGL ──
    const VS = `#version 300 es
in vec3 aPos; in float aSize; in vec3 aCol; in float aFlag;
uniform mat4 uV; uniform mat4 uP; uniform float uScale; uniform float uExpand; uniform vec3 uCenter; uniform float uMaxPx; uniform float uFar;
out vec3 vCol; out float vA; out float vFlag;
void main(){
  vec3 p = mix(uCenter, aPos, uExpand);
  vec4 c = uV * vec4(p, 1.0);
  gl_Position = uP * c;
  float d = max(0.001, -c.z);
  gl_PointSize = clamp(aSize * uScale / d, 1.6, uMaxPx);
  vCol = aCol; vFlag = aFlag;
  vA = clamp(1.25 - d / uFar, 0.3, 1.0);
}`;
    const FS = `#version 300 es
precision mediump float;
in vec3 vCol; in float vA; in float vFlag; out vec4 o;
void main(){
  vec2 q = gl_PointCoord * 2.0 - 1.0; float r = dot(q, q);
  if (r > 1.0) discard;
  float core = smoothstep(1.0, 0.5, r); float glow = exp(-r * 3.2);
  vec3 col = vCol; float a = (core * 0.85 + glow * 0.4) * vA;
  if (vFlag > 1.5) { a *= 0.13; }
  else if (vFlag > 0.5) { col = mix(col, vec3(1.0), 0.55); a = min(1.0, a * 1.5 + 0.1); }
  o = vec4(col * a, a);
}`;
    const EVS = `#version 300 es
in vec3 aPos; in vec4 aCol;
uniform mat4 uV; uniform mat4 uP; uniform float uExpand; uniform vec3 uCenter; uniform float uAlpha; uniform float uFar;
out vec4 vCol;
void main(){
  vec3 p = mix(uCenter, aPos, uExpand);
  vec4 c = uV * vec4(p, 1.0);
  gl_Position = uP * c;
  float fog = clamp(1.3 - (-c.z) / uFar, 0.35, 1.0);
  vCol = vec4(aCol.rgb, aCol.a * uAlpha * fog);
}`;
    const EFS = `#version 300 es
precision mediump float;
in vec4 vCol; out vec4 o;
void main(){ o = vec4(vCol.rgb * vCol.a, vCol.a); }`;
    function compile(type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
    function program(vs, fs) { const p = gl.createProgram(); gl.attachShader(p, compile(gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p)); return p; }

    function initGL() {
        useGL = false;
        if (HASH.has('canvas2d') || Q.has('canvas2d')) return;
        try {
            gl = glc.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: 'high-performance' });
            if (!gl) return;
            P.pts = program(VS, FS); P.edge = program(EVS, EFS);
            const loc = (p, n) => gl.getAttribLocation(p, n);
            // points: interleaved pos(3) size(1) col(3), flags apart (they change with the search)
            const inter = new Float32Array(N * 7);
            for (let i = 0; i < N; i++) { inter.set([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], sizeArr[i], colArr[i * 3], colArr[i * 3 + 1], colArr[i * 3 + 2]], i * 7); }
            B.pts = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, B.pts); gl.bufferData(gl.ARRAY_BUFFER, inter, gl.STATIC_DRAW);
            B.flag = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, B.flag); gl.bufferData(gl.ARRAY_BUFFER, flagArr, gl.DYNAMIC_DRAW);
            B.pvao = gl.createVertexArray(); gl.bindVertexArray(B.pvao);
            gl.bindBuffer(gl.ARRAY_BUFFER, B.pts);
            const a = (n, size, off) => { const l = loc(P.pts, n); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, 28, off); };
            a('aPos', 3, 0); a('aSize', 1, 12); a('aCol', 3, 16);
            gl.bindBuffer(gl.ARRAY_BUFFER, B.flag); const lf = loc(P.pts, 'aFlag'); gl.enableVertexAttribArray(lf); gl.vertexAttribPointer(lf, 1, gl.FLOAT, false, 0, 0);
            // filaments: quadratic curves pulled toward the common directory, as line segments
            const { verts, cols } = buildEdges();
            edgeVerts = verts.length / 3;
            B.edge = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, B.edge); gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
            B.ecol = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, B.ecol); gl.bufferData(gl.ARRAY_BUFFER, cols, gl.STATIC_DRAW);
            B.evao = gl.createVertexArray(); gl.bindVertexArray(B.evao);
            gl.bindBuffer(gl.ARRAY_BUFFER, B.edge); let l = loc(P.edge, 'aPos'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, 0, 0);
            gl.bindBuffer(gl.ARRAY_BUFFER, B.ecol); l = loc(P.edge, 'aCol'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 4, gl.UNSIGNED_BYTE, true, 0, 0);
            // the selected node's own filaments, brighter
            B.hl = gl.createBuffer(); B.hlcol = gl.createBuffer(); B.hvao = gl.createVertexArray(); B.hlCount = 0;
            gl.bindVertexArray(B.hvao);
            gl.bindBuffer(gl.ARRAY_BUFFER, B.hl); l = loc(P.edge, 'aPos'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, 0, 0);
            gl.bindBuffer(gl.ARRAY_BUFFER, B.hlcol); l = loc(P.edge, 'aCol'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 4, gl.UNSIGNED_BYTE, true, 0, 0);
            gl.bindVertexArray(null);
            P.maxPt = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1] || 64;
            useGL = true;
        } catch (e) { console.warn('WebGL2 unavailable, using Canvas 2D:', e && e.message); useGL = false; gl = null; }
    }

    // a filament between two files: the control point is pulled toward the lowest directory they share
    function curvePoints(e, out, o) {
        const a = edgesA[e], b = edgesB[e];
        const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2], bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
        let da = nodeDir[a], db = nodeDir[b];
        while (da !== db) { if (dirs[da].depth >= dirs[db].depth) da = dirs[da].parent; else db = dirs[db].parent; if (da < 0 || db < 0) { da = db = 0; break; } }
        const L = dirs[da], beta = Math.max(0.32, 0.8 - 0.11 * L.depth);
        const cx = (ax + bx) / 2 + (L.c[0] - (ax + bx) / 2) * beta, cy = (ay + by) / 2 + (L.c[1] - (ay + by) / 2) * beta, cz = (az + bz) / 2 + (L.c[2] - (az + bz) / 2) * beta;
        for (let s = 0; s <= SEG; s++) {
            const u = s / SEG, w0 = (1 - u) * (1 - u), w1 = 2 * (1 - u) * u, w2 = u * u;
            out[o + s * 3] = w0 * ax + w1 * cx + w2 * bx; out[o + s * 3 + 1] = w0 * ay + w1 * cy + w2 * by; out[o + s * 3 + 2] = w0 * az + w1 * cz + w2 * bz;
        }
    }
    function buildEdges() {
        const verts = new Float32Array(E * SEG * 2 * 3), cols = new Uint8Array(E * SEG * 2 * 4), tmp = new Float32Array((SEG + 1) * 3);
        const pal = HUES.map(hex), amber = hex(COL.amber);
        let maxW = 1; for (let e = 0; e < E; e++) maxW = Math.max(maxW, edgeW[e]);
        for (let e = 0; e < E; e++) {
            curvePoints(e, tmp, 0);
            const ca = pal[dirs[nodeDir[edgesA[e]]]?.hue ?? 0], cb = pal[dirs[nodeDir[edgesB[e]]]?.hue ?? 0];
            const unsure = m.edges[e][3] >= 50;
            const strength = 0.07 + 0.2 * Math.log1p(edgeW[e]) / Math.log1p(maxW);
            for (let s = 0; s < SEG; s++) {
                const o = (e * SEG + s) * 6, co = (e * SEG + s) * 8;
                verts.set([tmp[s * 3], tmp[s * 3 + 1], tmp[s * 3 + 2], tmp[s * 3 + 3], tmp[s * 3 + 4], tmp[s * 3 + 5]], o);
                // brighter toward the ends, so a filament reads as a link between two points
                for (let k = 0; k < 2; k++) {
                    const u = (s + k) / SEG, ends = 0.55 + 0.45 * Math.abs(u - 0.5) * 2, t = u;
                    const c = unsure ? amber : [lerp(ca[0], cb[0], t), lerp(ca[1], cb[1], t), lerp(ca[2], cb[2], t)];
                    cols[co + k * 4] = c[0] * 255; cols[co + k * 4 + 1] = c[1] * 255; cols[co + k * 4 + 2] = c[2] * 255; cols[co + k * 4 + 3] = Math.min(255, strength * ends * 255 * (unsure ? 0.75 : 1));
                }
            }
        }
        return { verts, cols };
    }
    function highlightEdges(i) {
        if (!useGL) return;
        const list = [];
        if (i >= 0) for (let e = 0; e < E; e++) if (edgesA[e] === i || edgesB[e] === i) list.push(e);
        const verts = new Float32Array(list.length * SEG * 6), cols = new Uint8Array(list.length * SEG * 8), tmp = new Float32Array((SEG + 1) * 3);
        list.forEach((e, k) => {
            curvePoints(e, tmp, 0);
            const unsure = m.edges[e][3] >= 50, c = unsure ? hex(COL.amber) : hex('#cfe0ff');
            for (let s = 0; s < SEG; s++) {
                const o = (k * SEG + s) * 6, co = (k * SEG + s) * 8;
                verts.set([tmp[s * 3], tmp[s * 3 + 1], tmp[s * 3 + 2], tmp[s * 3 + 3], tmp[s * 3 + 4], tmp[s * 3 + 5]], o);
                for (let q = 0; q < 2; q++) { cols[co + q * 4] = c[0] * 255; cols[co + q * 4 + 1] = c[1] * 255; cols[co + q * 4 + 2] = c[2] * 255; cols[co + q * 4 + 3] = unsure ? 150 : 215; }
            }
        });
        B.hlCount = verts.length / 3;
        gl.bindBuffer(gl.ARRAY_BUFFER, B.hl); gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, B.hlcol); gl.bufferData(gl.ARRAY_BUFFER, cols, gl.DYNAMIC_DRAW);
    }
    function uploadFlags() { if (useGL) { gl.bindBuffer(gl.ARRAY_BUFFER, B.flag); gl.bufferSubData(gl.ARRAY_BUFFER, 0, flagArr); } }

    // ── camera ──
    // the distance at which the content's bounding sphere fills the free part of the stage
    function fitDist() {
        const free = Math.max(200, S.w - S.panelW), vh = Math.tan(FOV / 2), hh = vh * free / Math.max(1, S.h);
        const half = Math.atan(Math.min(vh, hh));
        return (scene.fit || scene.r) / Math.sin(half) * 1.04;
    }
    function resetCam() { const d = fitDist(), c = scene.c || [0, 0, 0]; cam = { yaw: 0.6, pitch: 0.34, dist: d, tx: c[0], ty: c[1], tz: c[2], vy: 0, vp: 0, d0: d }; }
    function eye() { const cp = Math.cos(cam.pitch); return [cam.tx + cam.dist * cp * Math.sin(cam.yaw), cam.ty + cam.dist * Math.sin(cam.pitch), cam.tz + cam.dist * cp * Math.cos(cam.yaw)]; }
    let MV, PR, VP;
    function matrices(t) {
        const e = eye();
        MV = lookAt(e, [cam.tx, cam.ty, cam.tz], [0, 1, 0]);
        PR = perspective(FOV, S.w / S.h, Math.max(0.05, scene.r * 0.004), scene.r * 14);
        PR[8] = S.panelW / S.w; // centre the scene in the part of the stage the panel leaves free
        VP = mul(PR, MV);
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
        const dt = Math.min(0.05, Math.max(0, t - lastT)); lastT = t;
        let moving = false;
        if (fly) { const k = easeIO((performance.now() - fly.t0) / fly.ms); for (const key of ['tx', 'ty', 'tz', 'dist', 'yaw', 'pitch']) cam[key] = lerp(fly.from[key], fly.to[key], k); if (k >= 1) fly = null; moving = true; projDirty = true; }
        if (!drag && (Math.abs(cam.vy) > 1e-4 || Math.abs(cam.vp) > 1e-4)) { cam.yaw += cam.vy; cam.pitch = clamp(cam.pitch + cam.vp, -1.5, 1.5); cam.vy *= 0.93; cam.vp *= 0.93; moving = true; projDirty = true; }
        if (!interacted && !STATIC && FIXED_T == null) { cam.yaw += dt * 0.05; moving = true; projDirty = true; }
        else if (!interacted && FIXED_T != null && !STATIC) { cam.yaw = 0.6 + FIXED_T * 0.05; }
        const t0 = performance.now();
        render(t);
        if (window.__gi) (window.__gi.frames ||= []).push(performance.now() - t0);
        return moving || !STATIC || t < 1.9;
    }
    function render(t) {
        if (!m) return;
        if (!cam) resetCam();
        matrices(t);
        const expand = easeOut(t / 1.7);
        const far = scene.r * 6;
        // level of detail: far away few filaments (the strongest), close all of them
        const ratio = clamp((cam.dist / cam.d0 - 0.3) / 0.9);
        const kEdges = showEdges ? Math.min(E, Math.max(Math.min(E, 1400), Math.round(E * Math.pow(1 - ratio, 1.7)))) : 0;
        lastEdgeK = kEdges;
        if (useGL) {
            gl.viewport(0, 0, glc.width, glc.height);
            gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
            gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND);
            const dimmed = sel >= 0 || searchHits;
            // filaments: additive
            gl.useProgram(P.edge);
            gl.uniformMatrix4fv(gl.getUniformLocation(P.edge, 'uV'), false, MV); gl.uniformMatrix4fv(gl.getUniformLocation(P.edge, 'uP'), false, PR);
            gl.uniform1f(gl.getUniformLocation(P.edge, 'uExpand'), expand); gl.uniform3f(gl.getUniformLocation(P.edge, 'uCenter'), 0, 0, 0); gl.uniform1f(gl.getUniformLocation(P.edge, 'uFar'), far);
            gl.blendFunc(gl.ONE, gl.ONE);
            gl.uniform1f(gl.getUniformLocation(P.edge, 'uAlpha'), Math.min(1.5, Math.pow(1400 / Math.max(1400, kEdges), 0.32) * (dimmed ? 0.35 : 1) * 0.7) * clamp(expand * 1.4));
            gl.bindVertexArray(B.evao); gl.drawArrays(gl.LINES, 0, kEdges * SEG * 2);
            if (B.hlCount) { gl.uniform1f(gl.getUniformLocation(P.edge, 'uAlpha'), 1.3 * clamp(expand * 1.4)); gl.bindVertexArray(B.hvao); gl.drawArrays(gl.LINES, 0, B.hlCount); }
            // points: premultiplied alpha
            gl.useProgram(P.pts);
            gl.uniformMatrix4fv(gl.getUniformLocation(P.pts, 'uV'), false, MV); gl.uniformMatrix4fv(gl.getUniformLocation(P.pts, 'uP'), false, PR);
            gl.uniform1f(gl.getUniformLocation(P.pts, 'uScale'), pxScale() * S.dpr); gl.uniform1f(gl.getUniformLocation(P.pts, 'uExpand'), expand);
            gl.uniform3f(gl.getUniformLocation(P.pts, 'uCenter'), 0, 0, 0); gl.uniform1f(gl.getUniformLocation(P.pts, 'uMaxPx'), Math.min(P.maxPt, 56 * S.dpr)); gl.uniform1f(gl.getUniformLocation(P.pts, 'uFar'), far);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            gl.bindVertexArray(B.pvao); gl.drawArrays(gl.POINTS, 0, N);
            gl.bindVertexArray(null);
        }
        begin2d();
        if (projDirty || hover === -2) projectAll();
        const c = ctx;
        if (!useGL) drawFallback(c, expand, kEdges);
        drawClusterGlow(c, expand);
        drawLabels(c, expand);
        drawHudBits(c);
    }

    function drawFallback(c, expand, kEdges) {
        c.fillStyle = 'rgba(8,9,12,0)';
        const lim = Math.min(kEdges, 2600);
        c.lineWidth = 1;
        const dimmed = sel >= 0 || searchHits;
        for (let e = 0; e < lim; e++) {
            const a = edgesA[e], b = edgesB[e];
            if (proj[a * 3 + 2] <= 0 || proj[b * 3 + 2] <= 0) continue;
            const unsure = m.edges[e][3] >= 50;
            c.strokeStyle = unsure ? `rgba(242,184,75,${dimmed ? 0.03 : 0.07})` : `rgba(123,165,255,${dimmed ? 0.03 : 0.08 + 0.1 * Math.min(1, Math.log1p(edgeW[e]) / 6)})`;
            c.beginPath(); c.moveTo(proj[a * 3], proj[a * 3 + 1]); c.lineTo(proj[b * 3], proj[b * 3 + 1]); c.stroke();
        }
        const sc = pxScale();
        for (let i = 0; i < N; i++) {
            const w = proj[i * 3 + 2]; if (w <= 0) continue;
            const x = proj[i * 3], y = proj[i * 3 + 1]; if (x < -10 || y < -10 || x > S.w + 10 || y > S.h + 10) continue;
            const r = Math.max(0.9, Math.min(14, sizeArr[i] * sc / w / 2));
            const f = flagArr[i], rgb = `${(colArr[i * 3] * 255) | 0},${(colArr[i * 3 + 1] * 255) | 0},${(colArr[i * 3 + 2] * 255) | 0}`;
            c.fillStyle = f > 1.5 ? `rgba(${rgb},0.1)` : f > 0.5 ? 'rgba(255,255,255,0.95)' : `rgba(${rgb},${Math.min(1, 0.45 + 0.1 * r)})`;
            if (r < 1.8) c.fillRect(x - r, y - r, r * 2, r * 2); else { c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fill(); }
        }
    }

    // a faint glow behind the main directories: where the code is concentrated
    function drawClusterGlow(c, expand) {
        c.globalCompositeOperation = 'lighter';
        const dirsShown = dirs.length > 400 ? dirs.filter(d => d.depth <= 2) : dirs.filter(d => d.depth >= 1 && d.depth <= 3);
        for (const d of dirsShown) {
            const p = project(d.lc[0] * expand, d.lc[1] * expand, d.lc[2] * expand); if (!p) continue;
            const r = worldToPx(d.lr * 1.6 * expand, p[2]);
            if (r < 14 || r > 4000) continue;
            const col = HUES[d.hue];
            const g = c.createRadialGradient(p[0], p[1], 0, p[0], p[1], r);
            g.addColorStop(0, rgba(col, 0.05 + 0.03 * Math.min(1, d.syms / 2000))); g.addColorStop(1, rgba(col, 0));
            c.fillStyle = g; c.fillRect(p[0] - r, p[1] - r, r * 2, r * 2);
        }
        c.globalCompositeOperation = 'source-over';
    }

    // a directory's name; a generic one ('src', 'lib') carries its parent's
    const GENERIC = new Set(['src', 'lib', 'app', 'apps', 'packages', 'pkg', 'source', 'sources', 'main', 'java', 'core', 'internal', 'modules', 'dist', 'build', 'test', 'tests']);
    function dirName(d) {
        const parts = d.path.split('/'), last = parts[parts.length - 1] || d.path;
        return GENERIC.has(last) && parts.length > 1 ? parts.slice(-2).join('/') : last;
    }
    function drawLabels(c, expand) {
        if (expand < 0.85) return;
        c.font = '11px system-ui,-apple-system,sans-serif'; c.textBaseline = 'middle'; c.textAlign = 'center';
        const placed = [];
        // the headline and the legend are text too: no label is drawn over them
        const sr = stage.getBoundingClientRect();
        for (const e of [hud, legend]) { const r = e.getBoundingClientRect(); if (r.width) placed.push([r.left - sr.left - 6, r.top - sr.top - 6, r.width + 12, r.height + 12]); }
        const fits = (x, y, w, h) => { for (const r of placed) if (x < r[0] + r[2] && x + w > r[0] && y < r[1] + r[3] && y + h > r[1]) return false; return true; };
        const cand = [];
        dirScreen = [];
        for (let i = 1; i < dirs.length; i++) {
            const d = dirs[i], p = project(d.lc[0], d.lc[1], d.lc[2]); if (!p) continue;
            const r = worldToPx(d.lr, p[2]);
            dirScreen[i] = [p[0], p[1], r];
            if (p[0] < -r || p[1] < -r || p[0] > S.w + r || p[1] > S.h + r) continue;
            // a generic parent ('packages') is not a place: its children, one level down, are labelled instead
            if (hueDepth > 1 && d.depth < hueDepth) continue;
            const prim = d.depth <= hueDepth, need = prim ? 16 : 56 + (d.depth - hueDepth) * 12;
            if (r < need || r > S.h * 2.2 && d.depth > 1) continue;
            cand.push([i, p[0], p[1], r, worldToPx(d.le, p[2])]);
        }
        cand.sort((a, b) => (dirs[a[0]].depth <= hueDepth ? 0 : 1) - (dirs[b[0]].depth <= hueDepth ? 0 : 1) || dirs[a[0]].depth - dirs[b[0]].depth || b[3] - a[3]);
        let drawn = 0;
        for (const [i, x, y, r, re] of cand) {
            if (drawn > 42) break;
            const d = dirs[i], name = dirName(d);
            const text = `${name}`, w = c.measureText(text).width + 10;
            const prim0 = dirs[i].depth <= hueDepth, ly = y - Math.min(re, 90) - (prim0 ? 20 : 12);   // above the cluster, so its points stay readable
            const hgt = prim0 && r > 34 ? 32 : 16;   // the file-count line under a main label counts as part of it
            if (!fits(x - w / 2 - 4, ly - 9, w + 8, hgt + 2)) continue;
            placed.push([x - w / 2 - 4, ly - 9, w + 8, hgt + 2]); drawn++;
            const prim = d.depth <= hueDepth, alpha = prim ? 0.85 + 0.13 * clamp((r - 16) / 30) : clamp((r - 56) / 40) * 0.78 + 0.12;
            c.globalAlpha = alpha;
            c.lineWidth = 3.5; c.strokeStyle = 'rgba(8,9,12,.85)'; c.strokeText(text, x, ly);
            c.fillStyle = prim ? '#e9ebef' : '#aab1bd'; c.font = prim ? '600 12px system-ui,sans-serif' : '11px system-ui,sans-serif';
            c.fillText(text, x, ly);
            if (prim && r > 34) { const sub = `${fmt(d.files)} file${d.files === 1 ? '' : 's'}`; c.font = '10.5px system-ui,sans-serif'; c.lineWidth = 3.5; c.strokeStyle = 'rgba(8,9,12,.9)'; c.strokeText(sub, x, ly + 14); c.fillStyle = '#9aa2ae'; c.fillText(sub, x, ly + 14); }
            c.globalAlpha = 1;
        }
        // file labels: the pointed-at one, the selected one, search matches, and the big points when close
        c.font = '11px ui-monospace,Menlo,monospace'; c.textAlign = 'left';
        const label = (i, strong) => {
            if (proj[i * 3 + 2] <= 0) return;
            const x = proj[i * 3], y = proj[i * 3 + 1], text = basename(nodes[i].path), w = c.measureText(text).width + 10;
            if (!strong && !fits(x + 8, y - 8, w, 16)) return;
            placed.push([x + 8, y - 8, w, 16]);
            c.lineWidth = 3.5; c.strokeStyle = 'rgba(8,9,12,.9)'; c.strokeText(text, x + 10, y); c.fillStyle = strong ? '#fff' : '#cfd5de'; c.fillText(text, x + 10, y);
        };
        if (hover >= 0) label(hover, true);
        if (sel >= 0 && sel !== hover) label(sel, true);
        if (searchHits) { let k = 0; for (const i of searchHits) { if (k++ > 24) break; label(i, false); } }
        else if (sel < 0 && cam.dist < cam.d0 * 0.55) {
            // the heaviest files in view
            const sc = pxScale(); let k = 0;
            const order = Array.from({ length: Math.min(N, 3000) }, (_, i) => i); // nodes come sorted by degree
            for (const i of order) { const w = proj[i * 3 + 2]; if (w <= 0 || proj[i * 3] < 0 || proj[i * 3] > S.w || proj[i * 3 + 1] < 0 || proj[i * 3 + 1] > S.h) continue; if (sizeArr[i] * sc / w < 9) continue; label(i, false); if (++k > 16) break; }
        }
    }
    function drawHudBits(c) {
        if (hover >= 0 && proj[hover * 3 + 2] > 0) { const x = proj[hover * 3], y = proj[hover * 3 + 1]; c.beginPath(); c.arc(x, y, 9, 0, Math.PI * 2); c.strokeStyle = 'rgba(255,255,255,.9)'; c.lineWidth = 1.3; c.stroke(); }
        if (sel >= 0 && proj[sel * 3 + 2] > 0) { const x = proj[sel * 3], y = proj[sel * 3 + 1], k = (Math.sin(performance.now() / 380) + 1) / 2; c.beginPath(); c.arc(x, y, 11 + (STATIC ? 0 : k * 3), 0, Math.PI * 2); c.strokeStyle = rgba(COL.accent2, 0.9); c.lineWidth = 1.6; c.stroke(); }
    }

    // ── interaction ──
    function pickNode(x, y) {
        if (!proj) return -1;
        let best = -1, bd = 1e9; const sc = pxScale();
        for (let i = 0; i < N; i++) {
            const w = proj[i * 3 + 2]; if (w <= 0) continue;
            const dx = proj[i * 3] - x, dy = proj[i * 3 + 1] - y; const d = dx * dx + dy * dy;
            const r = Math.max(6, Math.min(24, sizeArr[i] * sc / w / 2 + 3));
            if (d < r * r && d < bd) { bd = d; best = i; }
        }
        return best;
    }
    function flyTo(to, ms = 900) { fly = { from: { tx: cam.tx, ty: cam.ty, tz: cam.tz, dist: cam.dist, yaw: cam.yaw, pitch: cam.pitch }, to: { tx: cam.tx, ty: cam.ty, tz: cam.tz, dist: cam.dist, yaw: cam.yaw, pitch: cam.pitch, ...to }, t0: performance.now(), ms: STATIC ? 1 : ms }; interacted = true; invalidate(); }
    function setFlags() {
        flagArr.fill(0);
        if (sel >= 0) { flagArr.fill(2); flagArr[sel] = 1; for (const [j] of neighbors(sel).slice(0, 400)) flagArr[j] = 1; }
        else if (searchHits) { flagArr.fill(2); for (const i of searchHits) flagArr[i] = 1; }
        uploadFlags();
        highlightEdges(sel);
    }
    function select(i, { fly: doFly = false } = {}) {
        sel = i; S.sel = i >= 0 ? i : null;
        setFlags();
        if (i >= 0) {
            showPanel(panelFor(i)); openSheet();
            if (doFly) flyTo({ tx: pos[i * 3], ty: pos[i * 3 + 1], tz: pos[i * 3 + 2], dist: Math.max(scene.r * 0.12, Math.min(cam.dist, scene.r * 0.5)) });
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
        out.push(el('h4', null, 'Largest directories'));
        const top = dirs.map((d, i) => [d, i]).filter(([d]) => d.depth === hueDepth).sort((a, b) => b[0].files - a[0].files).slice(0, 10);
        for (const [d, i] of top) out.push(row(HUES[d.hue], d.path, fmt(d.files), () => { const sc = dirScreen[i]; void sc; flyTo({ tx: d.lc[0], ty: d.lc[1], tz: d.lc[2], dist: Math.max(scene.r * 0.05, d.lr * 3.4) }); }));
        out.push(el('h4', null, 'How to read it'));
        out.push(el('p', null, 'Each point is a file; clusters are directories. Filaments are references that cross files, bundled through the directory they share. Amber filaments are mostly uncertain bindings. Drag to orbit, scroll to zoom, right-drag or shift-drag to pan, click a file.'));
        out.push(el('ul', { class: 'sr' }, top.map(([d]) => el('li', null, `${d.path}: ${d.files} files`))));
        return out;
    }

    function enter(model) {
        prep(model);
        initGL();
        if (HASH.has('debug')) window.__gi = { get nodes() { return nodes; }, get dirs() { return dirs; }, get pos() { return pos; }, project, get cam() { return cam; }, get sizes() { return sizeArr; } };
        resetCam(); hover = -1; sel = -1; searchHits = null; interacted = false; fly = null; projDirty = true; lastT = 0;
        const st = m.stats;
        setHud(el('div', { class: 'sym' }, m.root || 'repository'), el('div', { class: 'cap' }, 'atlas'),
            el('div', { class: 'big' }, el('div', { class: 'gi' }, el('span', { class: 'num' }, fmt(st.files)), el('span', { class: 'unit' }, 'files'), '  ', el('span', { class: 'num', style: 'color:var(--mut)' }, fmt(st.symbols)), el('span', { class: 'unit' }, 'symbols'))),
            el('div', { class: 'sub' }, `${fmt(E)} links between files, bundled through shared directories`));
        setLegend([[COL.accent, 'file, sized by the references that cross it'], [COL.accent, 'filament: bound references', false, 'line'], [COL.amber, 'filament: mostly uncertain bindings', false, 'line'], [COL.teal, 'test file']]);
        showPanel(panelOverview());
        $('#q').value = '';
        // #dist=0.4 (of the default), #yaw=, #pitch=, #focus=<path text>: views for screenshots and links
        if (HASH.has('dist')) cam.dist = cam.d0 * parseFloat(HASH.get('dist'));
        if (HASH.has('yaw')) cam.yaw = parseFloat(HASH.get('yaw'));
        if (HASH.has('pitch')) cam.pitch = parseFloat(HASH.get('pitch'));
        if (HASH.has('focus')) { const q = HASH.get('focus').toLowerCase(), hits = []; for (let i = 0; i < N; i++) if (nodes[i].path.toLowerCase().includes(q)) hits.push(i); if (hits.length) { searchHits = hits; setFlags(); flyToHits(); if (fly) { Object.assign(cam, fly.to); fly = null; } } }
        if (!useGL) toast('WebGL2 is not available: drawing with Canvas 2D');
    }
    $('#links').addEventListener('click', () => { showEdges = !showEdges; $('#links').setAttribute('aria-pressed', String(showEdges)); invalidate(); });
    function leave() { fly = null; if (gl) { gl.clear(gl.COLOR_BUFFER_BIT); } }

    function doSearch(q) {
        q = q.trim().toLowerCase();
        if (!q) { searchHits = null; setFlags(); if (sel < 0) showPanel(panelOverview()); invalidate(); return; }
        searchHits = [];
        for (let i = 0; i < N; i++) if (nodes[i].path.toLowerCase().includes(q)) searchHits.push(i);
        sel = -1; S.sel = null; setFlags();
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
        pointerAt = [x, y];
        if (touches.has(e.pointerId)) touches.set(e.pointerId, [x, y]);
        if (drag && (e.buttons || e.pointerType === 'touch')) {
            if (touches.size >= 2) {
                const pts = [...touches.values()], d = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]), mx = (pts[0][0] + pts[1][0]) / 2, my = (pts[0][1] + pts[1][1]) / 2;
                if (drag.pinch) { cam.dist = clamp(cam.dist * drag.pinch / d, scene.r * 0.03, scene.r * 8); pan(mx - drag.mx, my - drag.my); }
                drag.pinch = d; drag.mx = mx; drag.my = my; projDirty = true; invalidate(); return;
            }
            const dx = x - drag.x, dy = y - drag.y; drag.x = x; drag.y = y;
            if (Math.abs(x - drag.x0) + Math.abs(y - drag.y0) > 3) drag.moved = true;
            if (drag.pan) pan(dx, dy); else { cam.yaw -= dx * 0.0052; cam.pitch = clamp(cam.pitch + dy * 0.0052, -1.5, 1.5); cam.vy = -dx * 0.0052 * 0.9; cam.vp = dy * 0.0052 * 0.9; }
            projDirty = true; interacted = true; hideTip(); invalidate(); return;
        }
        if (projDirty) projectAll();
        const i = pickNode(x, y);
        if (i !== hover) { hover = i; stage.style.cursor = i >= 0 ? 'pointer' : 'grab'; invalidate(); }
        if (i >= 0) showTip(x, y, nodes[i].path, `${fmt(nodes[i].syms)} symbols · ${fmt(nodes[i].deg)} references cross it`); else hideTip();
    }
    function pan(dx, dy) {
        // the content follows the pointer: the target moves against the screen-right vector and along screen-up
        const k = cam.dist * Math.tan(FOV / 2) * 2 / S.h;
        const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), sp = Math.sin(cam.pitch), cp = Math.cos(cam.pitch);
        const rx = cy, rz = -sy, ux = -sp * sy, uy = cp, uz = -sp * cy;
        cam.tx += (-rx * dx + ux * dy) * k; cam.ty += uy * dy * k; cam.tz += (-rz * dx + uz * dy) * k;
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
        if (wasClick) { projectAll(); const i = pickNode(x, y); if (i >= 0) { select(i); } else if (sel >= 0) select(-1); }
    }
    function wheel(x, y, e) {
        const k = Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016));
        // zoom toward the point under the pointer: move the target a little toward it
        const before = cam.dist; cam.dist = clamp(cam.dist * k, scene.r * 0.03, scene.r * 8);
        if (k < 1 && proj) { const i = pickNode(x, y); if (i >= 0) { const f = (1 - cam.dist / before) * 0.5; cam.tx += (pos[i * 3] - cam.tx) * f; cam.ty += (pos[i * 3 + 1] - cam.ty) * f; cam.tz += (pos[i * 3 + 2] - cam.tz) * f; } }
        interacted = true; fly = null; projDirty = true; invalidate();
    }
    function key(e) {
        const k = e.key;
        if (k === 'ArrowLeft') cam.yaw -= 0.12; else if (k === 'ArrowRight') cam.yaw += 0.12; else if (k === 'ArrowUp') cam.pitch = clamp(cam.pitch + 0.1, -1.5, 1.5); else if (k === 'ArrowDown') cam.pitch = clamp(cam.pitch - 0.1, -1.5, 1.5);
        else if (k === '+' || k === '=') cam.dist = Math.max(scene.r * 0.03, cam.dist * 0.85); else if (k === '-') cam.dist = Math.min(scene.r * 8, cam.dist / 0.85);
        else if (k === '0' || k === 'Home') { resetCam(); interacted = true; } else if (k === '/') { $('#q').focus(); e.preventDefault(); return; }
        else if (k === 'Escape') { select(-1); $('#q').value = ''; doSearch(''); } else return;
        e.preventDefault(); interacted = true; projDirty = true; invalidate();
    }

    return { enter, leave, frame, render, resize() { projDirty = true; if (cam && !interacted && !fly) { const was = cam.dist === cam.d0; cam.d0 = fitDist(); if (was) cam.dist = cam.d0; } }, move, down, up, wheel, key, cancel() { drag = null; touches.clear(); }, leaveStage() { if (hover >= 0) { hover = -1; invalidate(); } }, replay() { resetCam(); interacted = false; },
        stats() { return { gl: useGL, nodes: N, edges: E, edgesDrawn: lastEdgeK }; } };
})();

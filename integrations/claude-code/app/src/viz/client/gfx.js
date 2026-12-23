// ── gfx: the one renderer of the three drawn views (hand-written WebGL2, no library) ─────────────
// A view gives it lists of nodes and links once; from then on every appearance, flight, tint, highlight and pulse is
// computed on the GPU from the time, so a frame costs a few uniforms and draw calls whatever the size of the graph.
// The scene is drawn in high dynamic range, its light spreads (a chain of small blurs), and one last pass puts it over
// the background, tone-mapped and dithered. Without WebGL2 the same lists are painted, at rest, with Canvas 2D.
const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
const SHAPE = { disc: 0, ring: 1, diamond: 2, hollowDiamond: 3, square: 4, hollowSquare: 5, haze: 6, soft: 7 };
const NODE = 24, LINK = 24;

const GFX = (() => {
    const FOV = 40 * Math.PI / 180;
    let gl = null, ok = false, P = {}, T = null, W = 0, H = 0, quality = 1, fmt16 = true, fmt11 = true, cam = null, bound = null;

    const HEAD = '#version 300 es\nprecision highp float;\n';
    const EASE = `
float io(float t){ t = clamp(t, 0., 1.); return t < .5 ? 4.*t*t*t : 1. - pow(-2.*t + 2., 3.)/2.; }
float outx(float t){ t = clamp(t, 0., 1.); return 1. - pow(1. - t, 4.); }
float spring(float x){ x = max(x, 0.); return 1. - exp(-6.5*x)*cos(9.5*x); }
`;
    const NVS = HEAD + EASE + `
layout(location=0) in vec4 a0; layout(location=1) in vec4 a1; layout(location=2) in vec4 a2;
layout(location=3) in vec4 a3; layout(location=4) in vec4 a4; layout(location=5) in vec4 a5; layout(location=6) in vec3 aS;
uniform mat4 uV, uP; uniform float uT, uScale, uMax, uFar, uLift, uMin, uSmall; uniform vec2 uRes;
flat out vec3 vCol; flat out vec4 vK; flat out vec2 vR; out vec2 vQ;
void main(){
  float mv = clamp((uT - a4.z)/max(a4.w, .001), 0., 1.);
  bool dies = a5.x >= 0.;
  float k = dies ? mv*mv : a4.y == 6. ? outx(mv) : io(mv);
  vec3 p = mix(a0.xyz, a1.xyz, k);
  if (!dies) p.z += sin(k*3.14159)*uLift*(.4 + .6*a5.z);
  float tint = smoothstep(0., 1., (uT - a3.w)/.35);
  float born = uT - a2.w;
  float st = mix(aS.x, aS.y, smoothstep(0., 1., (uT - aS.z)/.28));
  float size = mix(a0.w, a1.w, k)*(born <= 0. ? 0. : spring(born*1.5))*(1. + .22*max(0., st - 1.))*mix(uSmall, 1., clamp(st, 0., 1.));
  vec4 c = uV*vec4(p, 1.);
  float d = max(.001, -c.z);
  float px = size*uScale/d;
  float fog = uFar > 0. ? clamp(1.35 - d/uFar, .22, 1.) : 1.;
  float a = a5.w*fog*smoothstep(0., .25, born)*mix(.1, 1., clamp(st, 0., 1.));
  if (dies) a *= 1. - smoothstep(.15, .95, mv);
  if (px < uMin) { a *= mix(.45, 1., clamp(px/uMin, 0., 1.)); px = uMin; }
  px = min(px, uMax);
  vCol = mix(a2.rgb, a3.rgb, tint);
  vK = vec4(k > .5 ? a4.y : a4.x, a5.y*tint + .9*max(0., st - 1.), a, px);
  vR = vec2(a4.x == 4. && a4.y == 0. ? k : -1., a5.z);
  float m = a4.y == 6. ? 1. : 1. + 1.6/px + .06;
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1)*2. - 1.;
  vQ = q*m;
  vec4 clip = uP*c;
  clip.xy += q*m*px/uRes*2.*clip.w;
  clip.z -= .0006*clip.w;
  gl_Position = a <= .003 || px <= 0. ? vec4(2., 2., 2., 1.) : clip;
}`;
    const NFS = HEAD + `
flat in vec3 vCol; flat in vec4 vK; flat in vec2 vR; in vec2 vQ; uniform float uA; out vec4 o;
float box(vec2 p, float r){ vec2 d = abs(p) - (.92 - r); return length(max(d, 0.)) + min(max(d.x, d.y), 0.) - r; }
void main(){
  float s = vK.x, aa = 1.25/vK.w, r = length(vQ), cov, fill = 1.; vec3 col = vCol;
  if (s == 6.) { float g = exp(-r*r*4.2)*(1. - smoothstep(.7, 1., r)); o = vec4(col*g*vK.z, 0.); return; }
  if (s == 7.) { float g = exp(-r*r*3.)*(1. - smoothstep(.7, 1., r)); o = vec4(col*g*vK.z*(1. + vK.y), 0.); return; }
  bool round_ = s < 1.5 || vR.x >= 0.;
  if (vR.x >= 0.) cov = 1. - smoothstep(-aa, aa, mix(box(vQ, .28), r - 1., vR.x));
  else if (s < 1.5) cov = 1. - smoothstep(-aa, aa, r - 1.);
  else if (s < 3.5) cov = 1. - smoothstep(-aa, aa, (abs(vQ.x) + abs(vQ.y) - 1.)*.707);
  else cov = 1. - smoothstep(-aa, aa, box(vQ, .3));
  if (cov <= .002) discard;
  if (s == 1.) { // not certain: a dashed ring
    float e = 1. - smoothstep(-aa, aa, abs(r - .84) - .15), an = atan(vQ.y, vQ.x)/6.28318;
    float w = fwidth(an*7.); e *= vK.w < 3. ? 1. : smoothstep(0., max(.08, w > .5 ? .08 : w*1.5), .62 - fract(an*7. + uA*.12 + vR.y));
    fill = mix(.16, 1., e); 
  } else if (s == 3.) { float e = 1. - smoothstep(-aa, aa, abs((abs(vQ.x) + abs(vQ.y) - .8)*.707) - .13); fill = mix(.12, 1., e); }
  else if (s == 5.) { float e = 1. - smoothstep(-aa, aa, abs(box(vQ, .3) + .17) - .14); fill = mix(.14, 1., e); }
  if (round_ && s != 1. && vK.w > 2.5) { // a small lit sphere
    float k = clamp((vK.w - 2.5)/3., 0., 1.)*(vR.x >= 0. ? vR.x : 1.), z = sqrt(max(0., 1. - min(r, 1.)*min(r, 1.)));
    vec3 n = vec3(vQ, z); float df = max(0., dot(n, vec3(-.46, .62, .636))), rim = pow(1. - z, 3.);
    vec3 lit = col*(.5 + .75*df) + col*rim*.55 + vec3(pow(df, 22.)*.55);
    col = mix(col, lit, k);
  }
  float a = cov*fill*vK.z;
  o = vec4(col*(1. + vK.y)*a, a);
}`;
    const LVS = HEAD + EASE + `
layout(location=0) in vec4 l0; layout(location=1) in vec4 l1; layout(location=2) in vec4 l2;
layout(location=3) in vec4 l3; layout(location=4) in vec4 l4; layout(location=5) in vec4 l5; layout(location=6) in vec3 aS;
uniform mat4 uV, uP; uniform float uT, uSeg, uDpr, uFar, uRef, uAlpha; uniform vec2 uRes;
out vec4 vC; out vec2 vU; flat out vec4 vF; flat out vec3 vG;
vec3 at(float u){ float v = 1. - u; return v*v*l0.xyz + 2.*v*u*l2.xyz + u*u*l1.xyz; }
void main(){
  float u = float(gl_VertexID >> 1)/uSeg, side = float(gl_VertexID & 1)*2. - 1.;
  float st = mix(aS.x, aS.y, smoothstep(0., 1., (uT - aS.z)/.28));
  float grow = outx((uT - l2.w)/max(.001, l3.w));
  float us = u*grow, e = .5/uSeg;
  vec4 c0 = uV*vec4(at(us), 1.), p0 = uP*c0, p1 = uP*uV*vec4(at(min(1., us + e)), 1.), pm = uP*uV*vec4(at(max(0., us - e)), 1.);
  vec2 d = (p1.xy/max(p1.w, .001) - pm.xy/max(pm.w, .001))*uRes; float L = length(d); d = L > 1e-4 ? d/L : vec2(1., 0.);
  float dist = max(.001, -c0.z), fog = uFar > 0. ? clamp(1.4 - dist/uFar, .15, 1.) : 1.;
  float w = l0.w*uDpr*mix(1., clamp(uRef/dist, .4, 2.5), .5)*(1. + .7*max(0., st - 1.)), full = w + 1.5*uDpr;
  p0.xy += vec2(-d.y, d.x)*side*full/uRes*2.*p0.w;
  float a = l1.w*uAlpha*fog*mix(.07, 1., clamp(st, 0., 1.))*(1. + 2.2*max(0., st - 1.));
  vC = vec4(mix(l3.rgb, l4.rgb, us), a);
  vU = vec2(us, side*full);
  vF = vec4(w, l5.x*mix(.0, 1., clamp(st, 0., 1.))*(1. + .8*max(0., st - 1.)), l5.y, l5.z);
  vG = vec3(l4.w, grow, l5.w);
  gl_Position = grow <= 0. || a < .001 ? vec4(2., 2., 2., 1.) : p0;
}`;
    const LFS = HEAD + `
in vec4 vC; in vec2 vU; flat in vec4 vF; flat in vec3 vG; uniform float uA; out vec4 o;
void main(){
  float v = abs(vU.y), c = 1. - smoothstep(max(0., vF.x - 1.), vF.x + 1.2, v);
  float dash = vG.x > 0. ? smoothstep(.0, .12, .55 - abs(fract(vU.x*vG.x - uA*.35) - .5)*1.6) : 1.;
  // a pulse runs from the user to what it uses: a bright head and a tail
  float f = fract(uA*vF.w + vF.z - vU.x), head = exp(-f*vG.z) + exp(-(1. - f)*vG.z*9.);
  float tip = vG.y < 1. ? exp(-(vG.y - vU.x)*26.)*1.6 : 0.;
  vec3 col = vC.rgb*(vC.a*dash + vF.y*head*.9 + tip*vC.a*2.) + vec3(.55, .7, 1.)*vF.y*exp(-f*vG.z*5.)*.35;
  o = vec4(col*c, 0.);
}`;
    // a circle of the ground plane: kind 0 a fine line with a light that runs along it, 1 the front of a wave
    const RVS = HEAD + `
uniform mat4 uV, uP; uniform vec3 uC; uniform float uR, uW; out vec2 vU;
void main(){ float a = float(gl_VertexID >> 1)/128.*6.2831853, s = float(gl_VertexID & 1)*2. - 1.; vU = vec2(a, s);
  gl_Position = uP*uV*vec4(uC + vec3(cos(a), sin(a), 0.)*(uR + s*uW), 1.); }`;
    const RFS = HEAD + `
in vec2 vU; uniform vec4 uCol; uniform float uKind, uA, uSpin, uTick; out vec4 o;
void main(){
  float a;
  if (uKind < .5) { float w = fwidth(vU.y); a = 1. - smoothstep(.0, 1., (abs(vU.y) - .12)/max(w, .001)*.7);
    a *= .42 + 1.5*pow(.5 + .5*cos(vU.x - uA*uSpin), 10.);
    if (uTick > 0.) a *= mix(.35, 1., step(.5, fract(vU.x/6.2831853*uTick))); }
  else { float k = vU.y*.5 + .5; a = pow(k, 4.)*(1. - smoothstep(.985, 1., k))*.55 + exp(-pow((k - .975)*70., 2.))*1.6; }
  o = vec4(uCol.rgb*uCol.a*a, 0.);
}`;
    // the definition: a small star
    const CVS = HEAD + `
uniform mat4 uV, uP; uniform vec3 uC; uniform float uR; uniform vec2 uRes; uniform float uScale; out vec2 vQ;
void main(){ vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1)*2. - 1.; vQ = q*4.; vec4 c = uV*vec4(uC, 1.), p = uP*c; p.xy += q*4.*uR*uScale/max(.001, -c.z)/uRes*2.*p.w; gl_Position = p; }`;
    const CFS = HEAD + `
in vec2 vQ; uniform float uA, uK; uniform vec3 uTint; out vec4 o;
float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7)))*43758.5453); }
float n(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3. - 2.*f); return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
void main(){
  float r = length(vQ), e = fwidth(r); if (r > 4.) discard;
  float an = atan(vQ.y, vQ.x);
  float body = 1. - smoothstep(1. - e, 1. + e, r), z = sqrt(max(0., 1. - r*r));
  vec2 s = vQ/(1. + z)*3.; float t = uA*.35;
  float f = n(s + vec2(t, -t*.7) + 1.6*n(s*1.7 - t)); f = .6*f + .4*n(s*3.1 + f*2. + t*1.3);
  vec3 col = mix(uTint*.85, vec3(1.), smoothstep(.05, .7, f*.7 + z*.6))*(1.05 + .55*z);
  float ray = .72 + .28*n(vec2(an*2.2 + 9., t*1.6)) + .18*n(vec2(an*6. - 4., t*2.4));
  float cor = pow(clamp(1. - (r - 1.)/2.9, 0., 1.), 3.4)*step(1. - e, r)*ray*.62;
  vec2 q = mat2(cos(uA*.21), sin(uA*.21), -sin(uA*.21), cos(uA*.21))*vQ; float el = length(q*vec2(1., 2.7)), we = fwidth(el);
  float orb = (1. - smoothstep(0., we*1.5, abs(el - 2.3)))*(.18 + .82*pow(.5 + .5*cos(atan(q.y*2.7, q.x) - uA*1.7), 8.))*(1. - body);
  float a = body*uK;
  o = vec4((col*body*1.25 + uTint*cor + uTint*orb*1.2)*uK, a);
}`;
    const QVS = HEAD + `out vec2 vUv; void main(){ vUv = vec2(gl_VertexID & 1, gl_VertexID >> 1)*2.; gl_Position = vec4(vUv*2. - 1., 0., 1.); }`;
    // light of the scene, halved at each step with a wide filter that does not flicker
    const DFS = HEAD + `in vec2 vUv; uniform sampler2D uS; uniform vec2 uPx; uniform float uFirst; out vec4 o;
vec3 t(float x, float y){ return texture(uS, vUv + vec2(x, y)*uPx).rgb; }
void main(){
  vec3 c = t(0., 0.)*.125 + (t(-2., -2.) + t(2., -2.) + t(-2., 2.) + t(2., 2.))*.03125 + (t(0., -2.) + t(-2., 0.) + t(2., 0.) + t(0., 2.))*.0625 + (t(-1., -1.) + t(1., -1.) + t(-1., 1.) + t(1., 1.))*.125;
  if (uFirst > .5) { float m = max(c.r, max(c.g, c.b)); c = min(c, vec3(12.))*smoothstep(.22, 1.1, m); }
  o = vec4(c, 1.); }`;
    const UFS = HEAD + `in vec2 vUv; uniform sampler2D uS; uniform vec2 uPx; uniform float uK; out vec4 o;
vec3 t(float x, float y){ return texture(uS, vUv + vec2(x, y)*uPx).rgb; }
void main(){ o = vec4(((t(-1., -1.) + t(1., -1.) + t(-1., 1.) + t(1., 1.)) + 2.*(t(0., -1.) + t(-1., 0.) + t(1., 0.) + t(0., 1.)) + 4.*t(0., 0.))/16.*uK, 1.); }`;
    const FFS = HEAD + `in vec2 vUv; uniform sampler2D uS, uB; uniform vec2 uC, uAsp; uniform float uA, uBloom, uFade; uniform vec3 uH1, uH2; out vec4 o;
void main(){
  vec2 p = (vUv - uC)*uAsp; float r = length(p);
  vec3 bg = vec3(.0235, .0265, .0365) + vec3(.017, .024, .046)*exp(-r*r*2.2);
  bg += uH1*.062*exp(-pow(length(p - vec2(-.55 + .06*sin(uA*.07), .28 + .05*cos(uA*.09))), 2.)*2.4);
  bg += uH2*.052*exp(-pow(length(p - vec2(.6 + .05*cos(uA*.06), -.34 + .06*sin(uA*.08))), 2.)*2.8);
  vec4 s = texture(uS, vUv); vec3 b = texture(uB, vUv).rgb;
  vec3 c = s.rgb + b*uBloom;
  float m = max(c.r, max(c.g, c.b)), k = m > .72 ? (.72 + (1. - exp(-(m - .72)*1.15))*.28)/m : 1.; // what is brighter than the screen goes to white, not to a flat colour
  c = mix(c*k, vec3(1.), clamp((m - 1.6)*.16, 0., .7));
  c = bg*(1. - s.a*uFade) + c*uFade;
  c *= 1. - .34*smoothstep(.55, 1.5, r);
  float n = fract(52.9829189*fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715))));
  o = vec4(c + (n - .5)/255., 1.); }`;
    const BVS = HEAD + `uniform mat4 uV, uP; uniform vec4 uBox; out vec2 vU; void main(){ vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1); vU = q; gl_Position = uP*uV*vec4(mix(uBox.xy, uBox.zw, q), 0., 1.); }`;
    const BFS = HEAD + `in vec2 vU; uniform vec4 uCol; out vec4 o; void main(){ float e = smoothstep(0., .14, vU.y)*smoothstep(0., .14, 1. - vU.y), a = pow(vU.x, 3.)*.32 + smoothstep(.985, 1., vU.x)*2.4; o = vec4(uCol.rgb*uCol.a*a*e, 0.); }`;

    function program(vs, fs) {
        const p = gl.createProgram();
        for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
            const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
            if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
            gl.attachShader(p, s);
        }
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
        const u = {};
        for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) { const x = gl.getActiveUniform(p, i).name; u[x] = gl.getUniformLocation(p, x); }
        return { p, u };
    }
    function init() {
        if (ok || HASH.has('canvas2d') || Q.has('canvas2d')) return ok;
        try {
            gl = glc.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance', desynchronized: false });
            if (!gl) return false;
            fmt11 = !!gl.getExtension('EXT_color_buffer_float'); fmt16 = fmt11 || !!gl.getExtension('EXT_color_buffer_half_float');
            P = { node: program(NVS, NFS), link: program(LVS, LFS), ring: program(RVS, RFS), core: program(CVS, CFS), beam: program(BVS, BFS), down: program(QVS, DFS), up: program(QVS, UFS), fin: program(QVS, FFS) };
            P.none = gl.createVertexArray();
            ok = true;
        } catch (e) { console.warn('WebGL2 unavailable, using Canvas 2D:', e && e.message); ok = false; gl = null; }
        return ok;
    }
    glc.addEventListener('webglcontextlost', (e) => { e.preventDefault(); ok = false; T = null; });
    glc.addEventListener('webglcontextrestored', () => { ok = false; init(); setView(cur.name, cur.idx, { keepTime: true }); });

    // ── targets ──
    function target(w, h, depth) {
        const tex = gl.createTexture(), fb = gl.createFramebuffer();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        if (fmt16) gl.texImage2D(gl.TEXTURE_2D, 0, depth || !fmt11 ? gl.RGBA16F : gl.R11F_G11F_B10F, w, h, 0, depth || !fmt11 ? gl.RGBA : gl.RGB, gl.HALF_FLOAT, null);
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        let rb = null;
        if (depth) { rb = gl.createRenderbuffer(); gl.bindRenderbuffer(gl.RENDERBUFFER, rb); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb); }
        return { tex, fb, rb, w, h };
    }
    function targets() {
        const w = Math.max(2, Math.round(glc.width * quality)), h = Math.max(2, Math.round(glc.height * quality));
        if (T && W === w && H === h) return;
        for (const t of T ? [T.scene, ...T.chain] : []) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); if (t.rb) gl.deleteRenderbuffer(t.rb); }
        W = w; H = h;
        T = { scene: target(w, h, true), chain: [] };
        for (let i = 0, a = w >> 1, b = h >> 1; i < 6 && a > 8 && b > 8; i++, a >>= 1, b >>= 1) T.chain.push(target(a, b, false));
    }

    // ── lists on the GPU ──
    function mesh() {
        const m = { n: 0, data: null, state: null, vao: gl && ok ? gl.createVertexArray() : null };
        if (!m.vao) return m;
        m.buf = gl.createBuffer(); m.sbuf = gl.createBuffer();
        gl.bindVertexArray(m.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, m.buf);
        for (let i = 0; i < 6; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 4, gl.FLOAT, false, 96, i * 16); gl.vertexAttribDivisor(i, 1); }
        gl.bindBuffer(gl.ARRAY_BUFFER, m.sbuf);
        gl.enableVertexAttribArray(6); gl.vertexAttribPointer(6, 3, gl.FLOAT, false, 12, 0); gl.vertexAttribDivisor(6, 1);
        gl.bindVertexArray(null);
        return m;
    }
    function upload(m, data, n) {
        m.data = data; m.n = n; m.state = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) { m.state[i * 3] = m.state[i * 3 + 1] = 1; m.state[i * 3 + 2] = -9; }
        if (!m.vao || !ok) return m;
        gl.bindBuffer(gl.ARRAY_BUFFER, m.buf); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, m.sbuf); gl.bufferData(gl.ARRAY_BUFFER, m.state, gl.DYNAMIC_DRAW);
        return m;
    }
    /** Emphasis of each item (0 dimmed, 1 as it is, 2 lit), reached in a quarter of a second from `t`. */
    function emphasize(m, level, t) {
        if (!m) return;
        for (let i = 0; i < m.n; i++) {
            const to = level(i), o = i * 3; if (m.state[o + 1] === to) continue;
            const k = clamp((t - m.state[o + 2]) / 0.28), was = lerp(m.state[o], m.state[o + 1], k * k * (3 - 2 * k));
            m.state[o] = STATIC || FIXED_T != null ? to : was; m.state[o + 1] = to; m.state[o + 2] = t;
        }
        if (m.vao && ok) { gl.bindBuffer(gl.ARRAY_BUFFER, m.sbuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, m.state); }
    }
    function free(...ms) { for (const m of ms) if (m?.vao && gl) { gl.deleteBuffer(m.buf); gl.deleteBuffer(m.sbuf); gl.deleteVertexArray(m.vao); m.vao = null; } }

    // ── camera of the flat views: one unit is one pixel on the plane of the drawing, y up, tilted back by `tilt` ──
    function flat(cx, cy, tilt, px, py) {
        const dist = S.h / 2 / Math.tan(FOV / 2), ca = Math.cos(tilt + py), sa = -Math.sin(tilt + py), cb = Math.cos(px), sb = Math.sin(px);
        const V = new Float32Array([cb, sa * sb, -ca * sb, 0, 0, ca, sa, 0, sb, -sa * cb, ca * cb, 0, 0, 0, -dist, 1]);
        const f = 1 / Math.tan(FOV / 2), n = dist * 0.1, far = dist * 6;
        const Pm = new Float32Array([f * S.h / S.w, 0, 0, 0, 0, f, 0, 0, -(cx / S.w * 2 - 1), -(1 - cy / S.h * 2), (far + n) / (n - far), -1, 0, 0, 2 * far * n / (n - far), 0]);
        return { V, P: Pm, dist, scale: dist, far: 0 };
    }
    function project(c, x, y, z) {
        const V = c.V, Pm = c.P, vx = V[0] * x + V[4] * y + V[8] * z + V[12], vy = V[1] * x + V[5] * y + V[9] * z + V[13], vz = V[2] * x + V[6] * y + V[10] * z + V[14];
        const w = -vz; if (w <= 0) return null;
        return [((Pm[0] * vx + Pm[8] * vz) / w + 1) * S.w / 2, (1 - (Pm[5] * vy + Pm[9] * vz) / w) * S.h / 2, w];
    }

    // ── a frame ──
    let time = 0, amb = 0;
    function begin(c, t) {
        cam = c; time = t; amb = S.amb; bound = null;
        targets();
        gl.bindFramebuffer(gl.FRAMEBUFFER, T.scene.fb); gl.viewport(0, 0, W, H);
        gl.depthMask(true); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    }
    function use(p) { if (bound !== p) { gl.useProgram(p.p); bound = p; if (p.u.uV) { gl.uniformMatrix4fv(p.u.uV, false, cam.V); gl.uniformMatrix4fv(p.u.uP, false, cam.P); } if (p.u.uA) gl.uniform1f(p.u.uA, amb); if (p.u.uT) gl.uniform1f(p.u.uT, time); if (p.u.uRes) gl.uniform2f(p.u.uRes, W, H); } return p.u; }
    const glow = () => { gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false); };
    const px = () => W / S.w; // device pixels of the scene per CSS pixel
    function nodes(m, { count = m.n, lift = 0, light = false, min = 1.1, max = 90, small = 1 } = {}) {
        if (!count) return;
        const u = use(P.node);
        gl.uniform1f(u.uScale, cam.scale * px()); gl.uniform1f(u.uFar, cam.far || 0); gl.uniform1f(u.uLift, lift); gl.uniform1f(u.uSmall, small); gl.uniform1f(u.uMin, min * px()); gl.uniform1f(u.uMax, max * px());
        if (light) glow(); else { gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(true); }
        gl.bindVertexArray(m.vao); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }
    function links(m, { count = m.n, seg = 18, alpha = 1 } = {}) {
        if (!count) return;
        const u = use(P.link);
        gl.uniform1f(u.uSeg, seg); gl.uniform1f(u.uDpr, px()); gl.uniform1f(u.uFar, cam.far || 0); gl.uniform1f(u.uRef, cam.dist); gl.uniform1f(u.uAlpha, alpha);
        glow(); gl.bindVertexArray(m.vao); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (seg + 1) * 2, count);
    }
    function ring(x, y, z, r, { width = 3, col = COL.accent, alpha = 1, wave = false, spin = 0, tick = 0 } = {}) {
        const u = use(P.ring), c = rgb(col);
        gl.uniform3f(u.uC, x, y, z); gl.uniform1f(u.uR, r); gl.uniform1f(u.uW, width); gl.uniform4f(u.uCol, c[0], c[1], c[2], alpha); gl.uniform1f(u.uKind, wave ? 1 : 0); gl.uniform1f(u.uSpin, spin); gl.uniform1f(u.uTick, tick);
        glow(); gl.bindVertexArray(P.none); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 258);
    }
    function core(x, y, z, r, k, tint = COL.accent) {
        if (k <= 0) return;
        const u = use(P.core), c = rgb(tint);
        gl.uniform3f(u.uC, x, y, z); gl.uniform1f(u.uR, r); gl.uniform1f(u.uK, k); gl.uniform1f(u.uScale, cam.scale * px()); gl.uniform3f(u.uTint, c[0], c[1], c[2]);
        gl.disable(gl.DEPTH_TEST); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.bindVertexArray(P.none); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.enable(gl.DEPTH_TEST);
    }
    function beam(x0, y0, x1, y1, alpha) {
        const u = use(P.beam), c = rgb(COL.accent); gl.uniform4f(u.uBox, x0, y0, x1, y1); gl.uniform4f(u.uCol, c[0], c[1], c[2], alpha);
        gl.disable(gl.DEPTH_TEST); glow(); gl.bindVertexArray(P.none); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.enable(gl.DEPTH_TEST);
    }
    function end({ bloom = 1, fade = 1, h1 = COL.accent, h2 = COL.violet } = {}) {
        gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.depthMask(false); gl.bindVertexArray(P.none); gl.activeTexture(gl.TEXTURE0);
        const tri = (t) => { gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null); gl.viewport(0, 0, t ? t.w : glc.width, t ? t.h : glc.height); gl.drawArrays(gl.TRIANGLES, 0, 3); };
        const ch = T.chain;
        let u = use(P.down), from = T.scene;
        gl.uniform1i(u.uS, 0);
        ch.forEach((t, i) => { gl.bindTexture(gl.TEXTURE_2D, from.tex); gl.uniform2f(u.uPx, 1 / from.w, 1 / from.h); gl.uniform1f(u.uFirst, i ? 0 : 1); tri(t); from = t; });
        u = use(P.up); gl.uniform1i(u.uS, 0); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
        for (let i = ch.length - 1; i > 0; i--) { gl.bindTexture(gl.TEXTURE_2D, ch[i].tex); gl.uniform2f(u.uPx, 1 / ch[i].w, 1 / ch[i].h); gl.uniform1f(u.uK, 0.86); tri(ch[i - 1]); }
        gl.disable(gl.BLEND);
        u = use(P.fin);
        gl.bindTexture(gl.TEXTURE_2D, T.scene.tex); gl.uniform1i(u.uS, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, (ch[0] || T.scene).tex); gl.uniform1i(u.uB, 1); gl.activeTexture(gl.TEXTURE0);
        const s = Math.max(S.w, S.h) / 1.4, a = rgb(h1), b = rgb(h2);
        gl.uniform2f(u.uC, (S.w - S.panelW) / 2 / S.w, 0.5); gl.uniform2f(u.uAsp, S.w / s, S.h / s); gl.uniform1f(u.uBloom, 0.3 * bloom); gl.uniform1f(u.uFade, fade);
        gl.uniform3f(u.uH1, a[0], a[1], a[2]); gl.uniform3f(u.uH2, b[0], b[1], b[2]);
        tri(null);
    }

    // ── the same lists with Canvas 2D, as they are when everything has arrived ──
    function paint(c, nodeMesh, linkMesh, count = linkMesh?.n ?? 0) {
        const css = (d, o, a) => `rgba(${(d[o] * 255) | 0},${(d[o + 1] * 255) | 0},${(d[o + 2] * 255) | 0},${a})`, x = ctx;
        const dim = (m, i) => (m.state[i * 3 + 1] < 1 ? 0.12 : 1);
        for (let i = 0, d = linkMesh?.data; i < Math.min(count, 2600); i++) {
            const o = i * LINK, a = project(c, d[o], d[o + 1], d[o + 2]), b = project(c, d[o + 4], d[o + 5], d[o + 6]), k = project(c, d[o + 8], d[o + 9], d[o + 10]); if (!a || !b || !k) continue;
            x.strokeStyle = css(d, o + 12, clamp(d[o + 7] * 1.4) * dim(linkMesh, i)); x.lineWidth = Math.max(0.8, d[o + 3] * 1.4); x.setLineDash(d[o + 19] ? [4, 5] : []);
            x.beginPath(); x.moveTo(a[0], a[1]); x.quadraticCurveTo(k[0], k[1], b[0], b[1]); x.stroke();
        }
        x.setLineDash([]);
        for (let i = 0, d = nodeMesh?.data; i < (nodeMesh?.n ?? 0); i++) {
            const o = i * NODE, s = d[o + 17]; if (d[o + 20] >= 0 || s >= 6) continue;
            const p = project(c, d[o + 4], d[o + 5], d[o + 6]); if (!p) continue;
            const r = clamp(d[o + 7] * c.scale / p[2], 1, 40), a = d[o + 23] * dim(nodeMesh, i), hollow = s === 1 || s === 3 || s === 5;
            x.beginPath();
            if (s === 2 || s === 3) { x.moveTo(p[0], p[1] - r); x.lineTo(p[0] + r, p[1]); x.lineTo(p[0], p[1] + r); x.lineTo(p[0] - r, p[1]); x.closePath(); }
            else if (s >= 4) x.rect(p[0] - r, p[1] - r, r * 2, r * 2); else x.arc(p[0], p[1], r, 0, Math.PI * 2);
            x.fillStyle = css(d, o + 12, hollow ? a * 0.2 : a); x.fill();
            if (hollow) { x.setLineDash(s === 1 ? [2.5, 2.2] : []); x.strokeStyle = css(d, o + 12, a); x.lineWidth = 1.5; x.stroke(); x.setLineDash([]); }
        }
    }
    /** Fewer pixels for a machine that does not keep up. */
    function lower() { if (quality <= 0.5) return false; quality = quality > 0.75 ? 0.75 : 0.5; return true; }

    return { init, get ok() { return ok; }, get quality() { return quality; }, lower, mesh, upload, emphasize, free, flat, project, begin, nodes, links, ring, core, beam, end, paint, FOV };
})();

/** Writes the i-th node: where, how big and of what colour it is before (0) and after (1) it moves, and when each thing happens. */
function putNode(d, i, { p0, p1 = p0, s0 = 4, s1 = s0, c0 = [1, 1, 1], c1 = c0, born = 0, tint = 0, shape0 = 0, shape = shape0, move = 0, dur = 0, fade = -1, glow = 0, alpha = 1, seed = (i * 0.618034) % 1 }) {
    d.set([p0[0], p0[1], p0[2], s0, p1[0], p1[1], p1[2], s1, c0[0], c0[1], c0[2], born, c1[0], c1[1], c1[2], tint, shape0, shape, move, dur, fade, glow, seed, alpha], i * NODE);
}
/** Writes the i-th link, a quadratic curve from a user (`a`) to what it uses (`b`). `flow`: how bright its pulse is; `tail`: how short. */
function putLink(d, i, { a, b, c, ca, cb = ca, width = 1, alpha = 0.3, born = 0, grow = 0.001, dash = 0, flow = 0, phase = (i * 0.618034) % 1, speed = 0.2, tail = 9 }) {
    d.set([a[0], a[1], a[2], width, b[0], b[1], b[2], alpha, c[0], c[1], c[2], born, ca[0], ca[1], ca[2], grow, cb[0], cb[1], cb[2], dash, flow, phase, speed, tail], i * LINK);
}

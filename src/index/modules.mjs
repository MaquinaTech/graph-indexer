/**
 * Module resolution: turns an import's source string into repository files (or a package
 * directory). Everything is computed from the file list plus a few manifest files
 * (package.json workspaces, tsconfig paths, go.mod) — no build, no network.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readRepoFile } from '../util/paths.mjs';
import { PYTHON_STDLIB } from '../parse/lang/python.mjs';

const ECMA_EXTS = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
// the extensions tried after an include or a require of a language that finds files by the end of their path
const SUFFIX_EXTS = { c: [''], cpp: [''], ruby: ['', '.rb'], css: ['', '.css', '.scss'], bash: ['', '.sh', '.bash'] };
// files that are not indexed themselves but decide where imports lead
const MANIFEST = /(^|\/)(package\.json|[tj]sconfig(\.[\w-]+)?\.json|svelte\.config\.[jt]s|go\.mod|Cargo\.toml)$/;

/** Is this path a manifest the module map is read from? A change to one can move any import. */
export function isManifestPath(rel) { return MANIFEST.test(rel); }

// A manifest as editors write it: comments and trailing commas are dropped, and strings are left as
// they are, since a path pattern (`"@/*"`, then `"**/*.ts"`) looks like the start and the end of a comment.
function readJson(root, rel) {
    try {
        const outsideStrings = (text, re) => text.replace(new RegExp(`"(?:[^"\\\\\\n]|\\\\.)*"|${re.source}`, 'g'), (m) => m[0] === '"' ? m : '');
        const text = readRepoFile(root, rel).replace(/^\uFEFF/, '');
        return JSON.parse(outsideStrings(outsideStrings(text, /\/\*[\s\S]*?\*\/|\/\/.*/), /,(?=\s*[}\]])/));
    } catch { return null; }
}

/** Of the patterns a path fits, the one that decides: the exact one, else the one with the longest start (`@/lib/*` before `@/*`). */
const mostSpecific = (a, b) => (a.includes('*') ? a.indexOf('*') : Infinity) === (b.includes('*') ? b.indexOf('*') : Infinity) ? 0
    : (b.includes('*') ? b.indexOf('*') : Infinity) - (a.includes('*') ? a.indexOf('*') : Infinity) || 0;

/** What the text of a pattern's one `*` is in `text` (`./icons/*` in `./icons/star`: `star`), '' where it is the text itself, null where it does not fit. */
function starOf(pattern, text) {
    const star = pattern.indexOf('*');
    if (star < 0) return pattern === text ? '' : null;
    const end = pattern.length - star - 1;
    return text.length >= star + end && text.startsWith(pattern.slice(0, star)) && text.endsWith(pattern.slice(star + 1)) ? text.slice(star, text.length - end) : null;
}

/** The files a package's `exports` names for `sub` (`.`, `./button`), whatever the condition, those of the source and the types first; null where it names none. */
function exportTargets(exports, sub) {
    const all = (v) => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(all) : v && typeof v === 'object'
        ? ['source', 'development', 'types', 'import', 'module', 'default'].flatMap(k => all(v[k])).concat(Object.keys(v).flatMap(k => all(v[k]))) : []);
    const bySub = exports && typeof exports === 'object' && !Array.isArray(exports) && Object.keys(exports).some(k => k.startsWith('.'));
    if (!bySub) return sub === '.' && exports ? all(exports) : null;
    for (const pat of Object.keys(exports).sort(mostSpecific)) {
        const mid = starOf(pat, sub);
        if (mid !== null) return [...new Set(all(exports[pat]))].map(t => t.replaceAll('*', mid));
    }
    return null;
}

export class ModuleResolver {
    constructor(root, filePaths) {
        this.root = root;
        this.setFiles(filePaths);
    }

    setFiles(filePaths) {
        const before = this.files, dirsBefore = this.dirs;
        this.files = new Set(filePaths);
        this.bySuffix = null; // lazy
        this.dirs = new Map(); // dir -> [paths]
        for (const f of filePaths) {
            const d = path.posix.dirname(f);
            (this.dirs.get(d) ?? this.dirs.set(d, []).get(d)).push(f);
        }
        if (this.changes && before) {
            for (const f of this.files) if (!before.has(f)) this.changes.paths.add(f);
            for (const f of before) if (!this.files.has(f)) this.changes.paths.add(f);
            if (this.dirs.size !== dirsBefore.size || [...this.dirs.keys()].some(d => !dirsBefore.has(d))) this.changes.dirs = true;
        }
        this.#loadManifests();
    }

    /**
     * The files that came or went since the last call, and whether a directory appeared or emptied
     * (null: not known, as for a map just built, so every import has to be looked at). From here on
     * the changes are noted again, so the next call answers for what happened in between.
     * @returns {{ paths: Set<string>, dirs: boolean } | null}
     */
    takeChanges() {
        const was = this.changes ?? null;
        this.changes = { paths: new Set(), dirs: false };
        return was;
    }

    /** Has a file come or gone since takeChanges? */
    changed() { return !!this.changes && (this.changes.paths.size > 0 || this.changes.dirs); }

    /** @returns {boolean} whether the set of source directories changed (manifests are looked for next to them) */
    addFile(f) {
        if (this.files.has(f)) return false;
        this.files.add(f);
        const d = path.posix.dirname(f);
        const fresh = !this.dirs.has(d);
        (this.dirs.get(d) ?? this.dirs.set(d, []).get(d)).push(f);
        this.bySuffix = null;
        this.bare = new Map();
        if (this.changes) { this.changes.paths.add(f); if (fresh) this.changes.dirs = true; }
        return fresh;
    }

    /** @returns {boolean} whether the set of source directories changed */
    removeFile(f) {
        if (!this.files.delete(f)) return false;
        const d = path.posix.dirname(f);
        const list = this.dirs.get(d);
        let gone = false;
        // a directory that lost its last file is no package any more (a Go import of it leads nowhere)
        if (list) { const i = list.indexOf(f); if (i >= 0) list.splice(i, 1); if (!list.length) { this.dirs.delete(d); gone = true; } }
        this.bySuffix = null;
        this.bare = new Map();
        if (this.changes) { this.changes.paths.add(f); if (gone) this.changes.dirs = true; }
        return gone;
    }

    /** Read the manifests again (after one changed, or the file list did). */
    reloadManifests() { this.#loadManifests(); }

    /**
     * Everything the manifests contribute to resolution, as one string: when it differs from the one
     * an index was resolved with, every import has to be looked at again.
     */
    fingerprint() {
        const pkgs = [...this.packages].map(([name, { dir, json: j }]) => [name, dir, j.source, j.types, j.typings, j.module, j.main, j.imports, j.exports]).sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
        return JSON.stringify([pkgs, [...this.tsScopes].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)), this.goModules, [...this.rustCrates].sort(), [...this.rustPackages].sort()]);
    }

    #loadManifests() {
        this.bare = new Map(); // answers for imports that name a package or an alias, by tsconfig scope and text
        this.scopeOf = new Map(); // directory -> its tsconfig scopes
        this.packagesBeside = null; // see #packageDir
        // the files read here whose names do not say they are manifests (the base a tsconfig extends)
        this.manifestReads = new Set();
        this.manifests = new Set(); // every manifest found
        // JS/TS workspace packages: package name -> directory
        this.packages = new Map();
        const pkgJsons = [...this.files].length ? this.#findManifests('package.json') : [];
        for (const rel of pkgJsons) {
            const j = readJson(this.root, rel);
            if (!j?.name) continue;
            // a name two manifests declare (a monorepo whose root is named like one of its packages):
            // the published one, and the package rather than the root
            const dir = path.posix.dirname(rel), prev = this.packages.get(j.name);
            const rank = (d, json) => (json.private ? 2 : 0) + (d === '.' ? 1 : 0);
            if (!prev || rank(dir, j) <= rank(prev.dir, prev.json)) this.packages.set(j.name, { dir, json: j });
        }
        // tsconfig paths and baseUrl, per project: a file resolves through the nearest tsconfig.json
        // above it (in a monorepo each package maps its own aliases, often the same `@/*` to a
        // different directory), then through the root's
        this.tsScopes = new Map();
        // (a JavaScript project keeps the same aliases in a jsconfig.json, read where there is no tsconfig.json)
        const rootCfg = ['tsconfig.json', 'tsconfig.base.json', 'jsconfig.json'].find(f => fs.existsSync(path.join(this.root, f)));
        const rootScope = rootCfg ? this.#tsScope(rootCfg) : null;
        if (rootScope) this.tsScopes.set('.', rootScope);
        for (const rel of [...this.#findManifests('tsconfig.json'), ...this.#findManifests('jsconfig.json')]) {
            const dir = path.posix.dirname(rel);
            if (dir === '.' || this.tsScopes.has(dir)) continue;
            const scope = this.#tsScope(rel);
            if (scope) this.tsScopes.set(dir, scope);
        }
        // package.json "imports" (subpath imports, `#/*` → `./src/*`): aliases of that package's files
        for (const [, { dir, json }] of this.packages) {
            const imp = json.imports;
            if (!imp || typeof imp !== 'object') continue;
            const at = (p) => path.posix.normalize(dir === '.' ? p : `${dir}/${p}`);
            const target = (v) => typeof v === 'string' ? v : (v && typeof v === 'object' ? (v.types ?? v.import ?? v.default ?? v.node ?? null) : null);
            const paths = Object.entries(imp).map(([pat, v]) => [pat, target(v)]).filter(([pat, t]) => typeof t === 'string' && t.startsWith('.') && pat.startsWith('#'))
                .map(([pat, t]) => ({ pat, targets: [at(t)] }));
            if (!paths.length) continue;
            const scope = this.tsScopes.get(dir);
            this.tsScopes.set(dir, scope ? { ...scope, paths: [...scope.paths, ...paths] } : { paths, baseUrl: null });
        }
        // SvelteKit: `$lib` (and `kit.alias`) map into the project; they live in a generated
        // .svelte-kit/tsconfig.json that a repository does not carry, so read svelte.config itself
        for (const rel of [...this.#findManifests('svelte.config.js'), ...this.#findManifests('svelte.config.ts')]) {
            const dir = path.posix.dirname(rel), at = (p) => path.posix.normalize(dir === '.' ? p : `${dir}/${p}`);
            const text = readRepoFile(this.root, rel) ?? '';
            const lib = /\bfiles\s*:\s*\{[^}]*\blib\s*:\s*['"]([^'"]+)['"]/.exec(text)?.[1] ?? 'src/lib';
            const aliases = [['$lib', lib]];
            const block = /\balias\s*:\s*\{([^}]*)\}/.exec(text)?.[1] ?? '';
            for (const m of block.matchAll(/['"]?([$@#~\w/-]+?)(?:\/\*)?['"]?\s*:\s*['"]([^'"]+?)(?:\/\*)?['"]/g)) aliases.push([m[1], m[2]]);
            const paths = aliases.flatMap(([a, t]) => [{ pat: a, targets: [at(t)] }, { pat: `${a}/*`, targets: [`${at(t)}/*`] }]);
            const scope = this.tsScopes.get(dir);
            this.tsScopes.set(dir, scope ? { ...scope, paths: [...scope.paths, ...paths] } : { paths, baseUrl: null });
        }
        // Go module path
        this.goModules = [];
        for (const rel of this.#findManifests('go.mod')) {
            try {
                // (the path may be quoted: `module "example.com/m"`)
                const m = /^module\s+["`]?([^\s"`]+)/m.exec(readRepoFile(this.root, rel) ?? '');
                if (m) this.goModules.push({ module: m[1], dir: path.posix.dirname(rel) });
            } catch { /* unreadable */ }
        }
        // the most specific module path first; of several modules declaring one path, the outermost
        this.goModules.sort((a, b) => b.module.length - a.module.length || a.dir.length - b.dir.length || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
        // Rust crates of the repository (a workspace's members, or one package): the name other
        // crates, tests and examples use for each library (`serde_json::Value`, `tokio::sync`)
        this.rustCrates = new Map();
        this.rustPackages = [];
        for (const rel of this.#findManifests('Cargo.toml')) {
            const text = readRepoFile(this.root, rel);
            if (text == null) continue;
            const dir = path.posix.dirname(rel), at = (p) => (dir === '.' ? p : `${dir}/${p}`);
            if (/^\[package\]\s*$/m.test(text)) this.rustPackages.push(dir);
            const table = (name) => { const m = new RegExp(`^\\[${name}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(text); return m?.[1] ?? ''; };
            const key = (body, k) => new RegExp(`^\\s*${k}\\s*=\\s*"([^"]+)"`, 'm').exec(body)?.[1];
            const pkg = key(table('package'), 'name'), lib = table('lib');
            const libFile = path.posix.normalize(at(key(lib, 'path') ?? 'src/lib.rs'));
            if (!pkg || !this.files.has(libFile)) continue;
            this.rustCrates.set((key(lib, 'name') ?? pkg).replace(/-/g, '_'), libFile);
        }
    }

    /**
     * Resolve one import (`imp.source`, `imp.imported`). In Rust, `use a::b::c` resolves to the
     * module `c` when c is a module (a file `c.rs` or `c/mod.rs`), not to the module that declares it.
     */
    resolveImport(lang, fromFile, imp) {
        if (lang === 'rust' && imp.imported && !['self', '*', 'super', 'crate'].includes(imp.imported) && /^[a-z_][a-z0-9_]*$/.test(imp.imported)) {
            const sub = this.resolve(lang, fromFile, imp.source ? `${imp.source}::${imp.imported}` : imp.imported);
            if (sub?.file && new RegExp(`(^|/)${imp.imported}(\\.rs|/mod\\.rs)$`).test(sub.file)) return sub;
        }
        return this.resolve(lang, fromFile, imp.source);
    }

    /**
     * Can an import lead somewhere else now that these files came or went (no directory appeared or
     * emptied)? Resolution only asks whether a path it builds from the import's text is a file, so
     * an import is left alone when none of the paths it can build is one of them. `true` is the
     * safe answer: the import is resolved again.
     * @param {Set<string>} paths
     * @returns {(lang: string, imp: object) => boolean}
     */
    affectedBy(paths) {
        const list = [...paths];
        const pyOrRust = (ext) => list.some(p => p.endsWith(ext));
        const py = pyOrRust('.py'), rs = pyOrRust('.rs');
        // a relative ES import names a file by its last segment: `./a/x` is `x.ts` or `x/index.ts`, `x.js` stands for `x.ts`
        const names = new Set(), stems = new Set();
        for (const p of list) {
            const base = path.posix.basename(p);
            names.add(base);
            for (const ext of ECMA_EXTS) if (base.endsWith(ext)) {
                const stem = base.slice(0, -ext.length);
                stems.add(stem);
                if (stem === 'index') stems.add(path.posix.basename(path.posix.dirname(p)));
            }
        }
        return (lang, imp) => {
            switch (lang) {
                case 'javascript': case 'typescript': case 'tsx': case 'vue': case 'svelte': {
                    const src = imp.source;
                    if (!src) return false;
                    if (!src.startsWith('.')) return true; // an alias or a package: its targets come from a manifest
                    const last = src.slice(src.lastIndexOf('/') + 1);
                    if (last === '' || last === '.' || last === '..') return true;
                    return names.has(last) || stems.has(last.replace(/\.(m|c)?jsx?$/, ''));
                }
                case 'python': return py;
                case 'rust': return rs;
                case 'go': return false; // leads to a directory, and none appeared or emptied
                // found by direct path or by the end of a path: the file is named like the import's last segment, with an extension or without
                case 'c': case 'cpp': case 'ruby': case 'bash': case 'css': {
                    const src = imp.source;
                    if (!src) return false;
                    const last = src.slice(src.lastIndexOf('/') + 1);
                    if (last === '' || last === '.' || last === '..') return true;
                    return SUFFIX_EXTS[lang].some(e => names.has(last + e));
                }
                default: return false; // package-based languages resolve to nothing here
            }
        };
    }

    /** compilerOptions of a tsconfig file, following relative `extends` (a child's paths replace its parent's). */
    // `seen` holds each config of this chain once per depth (the depth limit cuts its own parents
    // differently): a config that extends itself, or names the same parent many times over several
    // levels, is read a few times, not exponentially often
    #tsOptions(rel, depth = 0, seen = new Map()) {
        if (depth > 5) return null;
        const key = `${depth}\0${rel}`;
        if (seen.has(key)) return seen.get(key);
        seen.set(key, null);
        this.manifestReads.add(rel);
        const j = readJson(this.root, rel);
        if (!j) return null;
        const dir = path.posix.dirname(rel);
        let out = { paths: null, pathsDir: null, baseUrl: null };
        for (const ext of [j.extends ?? []].flat().slice(0, 16)) {
            if (typeof ext !== 'string') continue;
            // (a base kept in a package of the workspace: `"extends": "@acme/config/base.json"`)
            const n = ext.startsWith('@') ? 2 : 1, from = ext.startsWith('.') ? dir : this.#packageDir(ext.split('/').slice(0, n).join('/'));
            if (from == null) continue;
            const file = ext.startsWith('.') ? ext : ext.split('/').slice(n).join('/') || 'tsconfig.json';
            const parent = this.#tsOptions(path.posix.normalize(path.posix.join(from, file.endsWith('.json') ? file : file + '.json')), depth + 1, seen);
            if (parent) out = { paths: parent.paths ?? out.paths, pathsDir: parent.paths ? parent.pathsDir : out.pathsDir, baseUrl: parent.baseUrl ?? out.baseUrl };
        }
        const co = j.compilerOptions ?? {};
        if (co.baseUrl != null) out.baseUrl = path.posix.normalize(path.posix.join(dir, co.baseUrl));
        if (co.paths) { out.paths = co.paths; out.pathsDir = dir; }
        seen.set(key, out);
        return out;
    }

    /** The directory of the workspace package of this name, one that holds no source file too (it keeps the shared configuration): those are beside another package's, or at the top. */
    #packageDir(name) {
        const known = this.packages.get(name);
        if (known) return known.dir;
        this.packagesBeside ??= new Map();
        for (const up of new Set(['.', ...[...this.packages.values()].map(p => path.posix.dirname(p.dir))])) {
            if (!this.packagesBeside.has(up)) {
                let names = [];
                try { names = fs.readdirSync(path.join(this.root, up), { withFileTypes: true }).filter(d => d.isDirectory() && !/^(?:node_modules|\.)/.test(d.name)).slice(0, 200); } catch { /* unreadable */ }
                this.packagesBeside.set(up, names.map(d => (up === '.' ? d.name : `${up}/${d.name}`)).filter(d => fs.existsSync(path.join(this.root, d, 'package.json'))).map(dir => ({ dir, name: readJson(this.root, `${dir}/package.json`)?.name })));
            }
            const hit = this.packagesBeside.get(up).find(p => p.name === name);
            if (hit) return hit.dir;
        }
        return null;
    }

    /** The aliases a tsconfig (or, when it has none, the app/lib configs next to it) declares. */
    #tsScope(rel) {
        let o = this.#tsOptions(rel);
        const dir = path.posix.dirname(rel);
        if (o && !o.paths && !o.baseUrl) {
            for (const alt of ['tsconfig.app.json', 'tsconfig.lib.json', 'tsconfig.build.json']) {
                const a = this.#tsOptions(dir === '.' ? alt : `${dir}/${alt}`);
                if (a?.paths || a?.baseUrl) { o = a; break; }
            }
        }
        if (!o || (!o.paths && !o.baseUrl)) return null;
        // targets are relative to baseUrl, or to the config that declares them when there is none
        const base = o.baseUrl ?? o.pathsDir;
        // bounded: every unresolved import is tried against every pattern and target, so a config of
        // thousands of them would multiply the cost of each import (real ones hold a few dozen)
        const paths = Object.entries(o.paths && typeof o.paths === 'object' ? o.paths : {}).slice(0, 256)
            .map(([pat, targets]) => ({ pat, targets: [targets].flat().filter(t => typeof t === 'string').slice(0, 8).map(t => path.posix.normalize(path.posix.join(base, t))) }))
            .sort((a, b) => mostSpecific(a.pat, b.pat));
        return { paths, baseUrl: o.baseUrl };
    }

    /** The tsconfig scopes a file in `fromDir` resolves through, and the directory of the nearest one (they are the same for all of its files). */
    #tsScopesFor(fromDir) {
        let hit = this.scopeOf.get(fromDir);
        if (hit) return hit;
        const out = [];
        let nearest = '';
        for (let d = fromDir; ; d = path.posix.dirname(d)) {
            const s = this.tsScopes.get(d);
            if (s && d !== '.') { out.push(s); nearest = d; break; }
            if (d === '.' || d === '/' || !d) break;
        }
        const root = this.tsScopes.get('.');
        if (root) out.push(root);
        hit = { scopes: out, nearest };
        this.scopeOf.set(fromDir, hit);
        return hit;
    }

    #findManifests(name) {
        // manifests are not source files, so look for them next to source directories (bounded)
        const out = [];
        const seen = new Set();
        const consider = (dir) => {
            if (seen.has(dir)) return; seen.add(dir);
            const rel = dir === '.' ? name : `${dir}/${name}`;
            if (fs.existsSync(path.join(this.root, rel))) { out.push(rel); this.manifests.add(rel); }
        };
        consider('.');
        for (const d of this.dirs.keys()) {
            let cur = d;
            for (let i = 0; i < 6 && cur && cur !== '.'; i++) {
                if (/(^|\/)node_modules(\/|$)/.test(cur)) break;
                consider(cur);
                cur = path.posix.dirname(cur);
            }
        }
        return out.sort(); // the same order whatever order the files were added in
    }

    #suffixIndex() {
        if (!this.bySuffix) {
            this.bySuffix = new Map();
            for (const f of this.files) {
                const parts = f.split('/');
                for (let i = Math.max(0, parts.length - 6); i < parts.length; i++) {
                    const suf = parts.slice(i).join('/');
                    (this.bySuffix.get(suf) ?? this.bySuffix.set(suf, []).get(suf)).push(f);
                }
            }
            // (and the directories that hold Python, `app/`: see #resolvePython)
            for (const [d, files] of this.dirs) {
                if (!files.some(f => f.endsWith('.py'))) continue;
                const parts = d.split('/');
                for (let i = Math.max(0, parts.length - 6); i < parts.length; i++) {
                    const suf = parts.slice(i).join('/') + '/';
                    (this.bySuffix.get(suf) ?? this.bySuffix.set(suf, []).get(suf)).push(d + '/');
                }
            }
        }
        return this.bySuffix;
    }

    #ecmaFile(base) {
        if (this.files.has(base)) return base;
        const noJs = base.replace(/\.(m|c)?jsx?$/, '');
        for (const ext of ECMA_EXTS) if (this.files.has(noJs + ext)) return noJs + ext;
        for (const ext of ECMA_EXTS) if (this.files.has(`${noJs}/index${ext}`)) return `${noJs}/index${ext}`;
        return null;
    }

    /**
     * The first of a package's entries (paths in it, as its manifest writes them) that is a file here, or is built from one: an
     * entry in a build directory the repository does not hold (`./build/engine.io.d.ts`, `dist/esm/index.js`) is the source it
     * is built from, by the usual layouts, before a later entry (`./wrapper.mjs`, which only hands the build on).
     */
    #entryOf(base, entries) {
        for (const e of entries) {
            const at = path.posix.normalize(base + String(e).replace(/^\.\//, ''));
            const f = this.#ecmaFile(at.replace(/\.d\.[cm]?ts$/, '')) ?? this.#ecmaFile(at);
            if (f) return f;
            const m = /^(?:\.\/)?(?:build|dist|out|output|compiled)\/(?:(?:esm|cjs|es|commonjs|types|esm-debug)\/)?(.+?)(?:\.d\.[cm]?ts|\.[cm]?jsx?)?$/.exec(String(e));
            const from = m && (this.#ecmaFile(base + 'lib/' + m[1]) ?? this.#ecmaFile(base + 'src/' + m[1]) ?? this.#ecmaFile(base + m[1]));
            if (from) return from;
        }
        return null;
    }

    /**
     * Resolve an import from `fromFile`.
     * @returns {{ file?: string, dir?: string } | null}  null → external dependency
     */
    resolve(lang, fromFile, source) {
        if (!source) return null;
        const fromDir = path.posix.dirname(fromFile);
        switch (lang) {
            case 'javascript': case 'typescript': case 'tsx': case 'vue': case 'svelte': return this.#resolveEcma(fromDir, source);
            case 'python': return this.#resolvePython(fromDir, source);
            case 'go': return this.#resolveGo(fromDir, source);
            case 'c': case 'cpp': return this.#resolveInclude(fromDir, source);
            case 'ruby': case 'bash': case 'css': return this.#resolveRelativeOrSuffix(fromDir, source, lang);
            case 'rust': return this.#resolveRust(fromFile, source);
            default: return null; // package-based languages resolve through the package index
        }
    }

    #resolveEcma(fromDir, source) {
        if (source.startsWith('.')) {
            const f = this.#ecmaFile(path.posix.join(fromDir, source).replace(/(?<=.)\/+$/, '')); // (`from '../src/'`: the directory's index)
            return f ? { file: f } : null;
        }
        if (source.startsWith('/')) return null;
        // where a package or an alias leads depends on the scope and the text only, and thousands of
        // imports repeat the same few: each is worked out once per state of the file set
        const { scopes, nearest } = this.#tsScopesFor(fromDir);
        const memo = nearest + '\0' + source;
        if (this.bare.has(memo)) return this.bare.get(memo);
        const found = this.#resolveBare(scopes, source);
        this.bare.set(memo, found);
        return found;
    }

    #resolveBare(scopes, source) {
        for (const { pat, targets } of scopes.flatMap(s => s.paths)) {
            const mid = starOf(pat, source);
            for (const t of mid === null ? [] : targets) {
                const f = this.#ecmaFile(t.replace('*', mid));
                if (f) return { file: f };
            }
        }
        // workspace package (monorepo): '@scope/pkg' or '@scope/pkg/sub/path'
        const parts = source.split('/');
        const pkgName = source.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
        const sub = source.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/');
        const pkg = this.packages.get(pkgName);
        if (pkg) {
            const base = pkg.dir === '.' ? '' : pkg.dir + '/';
            const j = pkg.json;
            // what its `exports` says first; then, for a path in it that it does not export, that path
            const said = this.#entryOf(base, exportTargets(j.exports, sub ? './' + sub : '.') ?? []);
            if (said) return { file: said };
            if (sub) {
                const f = this.#ecmaFile(base + sub) ?? this.#ecmaFile(base + 'src/' + sub) ?? this.#ecmaFile(base + 'lib/' + sub);
                if (f) return { file: f };
            } else {
                const f = this.#entryOf(base, [j.source, j.types, j.typings, j.module, j.main, 'index', 'src/index', 'lib/index'].filter(Boolean));
                if (f) return { file: f };
            }
            return { dir: pkg.dir }; // a package of the repository, entered at a place not found: not one from outside
        }
        for (const s of scopes) if (s.baseUrl) {
            const f = this.#ecmaFile(path.posix.normalize(path.posix.join(s.baseUrl, source)));
            if (f) return { file: f };
        }
        return null;
    }

    #resolvePython(fromDir, source) {
        let base;
        let mod = source;
        if (source.startsWith('.')) {
            const dots = /^\.+/.exec(source)[0].length;
            base = fromDir;
            for (let i = 1; i < dots; i++) base = path.posix.dirname(base);
            mod = source.slice(dots);
            const p = mod ? path.posix.join(base, mod.replace(/\./g, '/')) : base;
            const init = path.posix.join(p, '__init__.py'); // (`from . import x` at the top of the repository: p is `.`)
            if (this.files.has(p + '.py')) return { file: p + '.py' };
            if (this.files.has(init)) return { file: init, dir: p };
            if (this.dirs.has(p)) return { dir: p };
            return null;
        }
        const rel = mod.replace(/\./g, '/');
        const idx = this.#suffixIndex();
        const above = (dir) => !dir || fromDir === dir || fromDir.startsWith(dir + '/');
        const at = (end) => (idx.get(rel + end) ?? []).map(f => {
            const root = f.slice(0, -(rel.length + end.length)).replace(/\/$/, '');
            // where Python looks when this file runs: the directories above it, and the sources beside one of them
            return { f, root, near: above(root) || (/(^|\/)(src|lib|python)$/.test(root) && above(root.replace(/\/?[^/]*$/, ''))) };
            // an absolute import starts at an import root: `import json` is not `flask/json/`, since
            // `flask/` is a package (it has an __init__.py) and only reaches it as `flask.json`
        }).filter(c => !c.root || !this.files.has(c.root + '/__init__.py'));
        // a repository may hold several projects with a package `app`: the nearest is the one a file means
        const nearest = (cands) => cands.filter(c => c.near).sort((a, b) => b.root.length - a.root.length || a.f.length - b.f.length)[0]?.f;
        const found = (f) => (f.endsWith('/__init__.py') ? { file: f, dir: path.posix.dirname(f) } : f.endsWith('/') ? { dir: f.slice(0, -1) } : { file: f });
        const cands = [...at('.py'), ...at('/__init__.py')];
        const top = mod.split('.')[0];
        // `import logging` is the standard library's, unless a `logging.py` or a package of that name is within reach
        if (PYTHON_STDLIB.has(top)) {
            const own = nearest(cands.filter(({ root }) => ['.py', '/__init__.py'].some(end => this.files.has((root ? root + '/' : '') + top + end))));
            return own ? found(own) : null;
        }
        // a package without an __init__.py is its directory. Last, what another project of the repository has: it may be installed
        const f = nearest(cands) ?? nearest(at('/')) ?? cands.map(c => c.f).sort((a, b) => a.length - b.length)[0];
        return f ? found(f) : null;
    }

    /**
     * An import path of a Go module of the repository → its directory. The importing file's own
     * module (the nearest go.mod above it) is asked first: a repository may hold several modules
     * that declare one path (a test fixture that stands in for the real module), and each file
     * imports from its own. Then the other modules, the most specific path first.
     */
    #resolveGo(fromDir, source) {
        const inside = (dir) => dir === '.' || fromDir === dir || fromDir.startsWith(dir + '/');
        const own = this.goModules.filter(m => inside(m.dir)).sort((a, b) => b.dir.length - a.dir.length)[0] ?? null;
        const order = own ? [own, ...this.goModules.filter(m => m !== own)] : this.goModules;
        for (const { module, dir } of order) {
            if (source !== module && !source.startsWith(module + '/')) continue;
            const sub = source.slice(module.length).replace(/^\//, '');
            const d = path.posix.normalize(dir === '.' ? (sub || '.') : (sub ? `${dir}/${sub}` : dir));
            if (this.dirs.has(d)) return { dir: d };
        }
        return null;
    }

    /**
     * May an import that leads to no directory here be a package of the repository all the same? Only in Go, for a
     * file that no go.mod covers (a GOPATH tree, a checkout without its go.mod): which path the repository has is
     * not known then, and `github.com/me/app/store` can be its `store`, whose files are here.
     */
    mayBeOwnGoPackage(fromPath, source) {
        if (!/^[^/]*\./.test(source ?? '')) return false; // the standard library's paths have no host
        const fromDir = path.posix.dirname(fromPath);
        if (this.goModules.some(m => m.dir === '.' || fromDir === m.dir || fromDir.startsWith(m.dir + '/'))) return false;
        const segs = source.split('/');
        for (let i = 1; i < segs.length; i++) if (this.dirs.get(segs.slice(i).join('/'))?.some(f => f.endsWith('.go'))) return true;
        return false;
    }

    #resolveInclude(fromDir, source) {
        const direct = path.posix.normalize(path.posix.join(fromDir, source));
        if (this.files.has(direct)) return { file: direct };
        const idx = this.#suffixIndex();
        const cands = (idx.get(source) ?? []).filter(f => f === source || f.endsWith('/' + source));
        if (cands.length) {
            cands.sort((a, b) => a.length - b.length);
            return { file: cands[0] };
        }
        return null;
    }

    #resolveRelativeOrSuffix(fromDir, source, lang) {
        const exts = lang === 'ruby' ? ['', '.rb'] : lang === 'css' ? ['', '.css', '.scss'] : ['', '.sh', '.bash'];
        if (source.startsWith('.') || lang === 'bash') {
            for (const e of exts) {
                const p = path.posix.normalize(path.posix.join(fromDir, source + e));
                if (this.files.has(p)) return { file: p };
            }
        }
        const idx = this.#suffixIndex();
        for (const e of exts) {
            const s = source.replace(/^\.\//, '') + e;
            const cands = (idx.get(s) ?? []).filter(f => f === s || f.endsWith('/' + s));
            if (cands.length) { cands.sort((a, b) => a.length - b.length); return { file: cands[0] }; }
        }
        return null;
    }

    #resolveRust(fromFile, source) {
        // crate::a::b / self::a / super::a  → src/a/b.rs | src/a/b/mod.rs | src/a.rs (item b inside)
        const segs = source.split('::').filter(Boolean);
        if (!segs.length) return null;
        let baseDir;
        const crateRoot = this.#rustCrateRoot(fromFile);
        if (segs[0] === 'crate') { baseDir = crateRoot; segs.shift(); }
        else if (segs[0] === 'self') { baseDir = this.#rustModDir(fromFile); segs.shift(); }
        else if (segs[0] === 'super') { baseDir = path.posix.dirname(this.#rustModDir(fromFile)); segs.shift(); while (segs[0] === 'super') { baseDir = path.posix.dirname(baseDir); segs.shift(); } }
        else if (this.rustCrates?.has(segs[0])) {
            // another crate of the repository, by name; its root module is its lib.rs
            const lib = this.rustCrates.get(segs.shift());
            if (!segs.length) return { file: lib };
            baseDir = path.posix.dirname(lib);
        }
        // a child module of this one (2018 paths: `mod runtime; pub use runtime::Runtime;`)
        else if (['.rs', '/mod.rs'].some(e => this.files.has(path.posix.join(this.#rustModDir(fromFile), segs[0]) + e))) baseDir = this.#rustModDir(fromFile);
        else return null; // external crate
        for (let n = segs.length; n > 0; n--) {
            const p = path.posix.join(baseDir, ...segs.slice(0, n));
            if (this.files.has(p + '.rs')) return { file: p + '.rs' };
            if (this.files.has(p + '/mod.rs')) return { file: p + '/mod.rs' };
        }
        // the module itself: `dir/mod.rs`, or `dir.rs` next to its directory (2018 layout)
        if (this.files.has(baseDir + '.rs') && !['lib.rs', 'main.rs', 'mod.rs'].some(f => this.files.has(path.posix.join(baseDir, f)))) return { file: baseDir + '.rs' };
        const lib = ['lib.rs', 'main.rs', 'mod.rs'].map(f => path.posix.join(baseDir, f)).find(f => this.files.has(f)) ?? this.#rustRootIn(baseDir);
        return lib ? { file: lib } : null;
    }

    /** The directory of the Cargo package a file belongs to (its nearest `Cargo.toml` with a `[package]`), or null. */
    rustPackageOf(file) {
        let best = null;
        for (const d of this.rustPackages ?? []) if ((d === '.' || file.startsWith(d + '/')) && (best == null || d.length > best.length)) best = d;
        return best;
    }

    /** The library a manifest places in a directory under a name of its own (`[lib] path = "src/root.rs"`). */
    #rustRootIn(dir) {
        for (const file of this.rustCrates?.values() ?? []) if (path.posix.dirname(file) === dir) return file;
        return undefined;
    }

    #rustCrateRoot(fromFile) {
        let d = path.posix.dirname(fromFile);
        while (d && d !== '.') {
            if (this.files.has(d + '/lib.rs') || this.files.has(d + '/main.rs') || this.#rustRootIn(d)) return d;
            d = path.posix.dirname(d);
        }
        if (this.files.has('lib.rs') || this.files.has('main.rs')) return '.';
        return 'src';
    }

    #rustModDir(fromFile) {
        const base = path.posix.basename(fromFile);
        const dir = path.posix.dirname(fromFile);
        return (base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs' || this.#rustRootIn(dir) === fromFile) ? dir : path.posix.join(dir, base.replace(/\.rs$/, ''));
    }
}

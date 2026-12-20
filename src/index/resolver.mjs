/**
 * Reference resolution: binds every reference occurrence to the definition it most likely
 * denotes, with an explicit confidence, using only what a parser can see:
 *
 *   receiver `this`/`self`/`super`   → members of the enclosing type (+ inherited)
 *   receiver with an inferred type    → members of that type (+ inherited), across files
 *   receiver that is an import alias  → exported symbol of that module / package
 *   bare name                         → nested scope → enclosing type (implicit-this languages)
 *                                       → same file → explicit import → same package/dir
 *                                       → wildcard import → unique global name → ambiguous
 *
 * Confidence scale: ≥0.9 exact (scope/type/import proven) · ≥0.7 high · ≥0.4 likely · <0.4 possible.
 * Ambiguous references stay attached to the best candidate with a low confidence and a
 * candidate count, so tools can say "3 possible targets" instead of guessing silently.
 */
import path from 'node:path';
import { normalizeType } from '../parse/extract.mjs';
import { fits, sigArity, sigParamTypes, simpleParamType } from '../parse/arity.mjs';
import { escapeRegExp } from '../util/regex.mjs';

const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'trait', 'type', 'object', 'module', 'impl']);
// generic wrappers whose members are those of their argument (`InstanceType<typeof Repl>`): a call on
// one is not on a type the index lacks, so it keeps the by-name fallback
const TYPE_WRAPPERS = new Set(['ReturnType', 'InstanceType', 'Awaited', 'Partial', 'Required', 'Readonly', 'NonNullable', 'Pick', 'Omit', 'Mocked', 'MockedObject', 'Type']);
// element accesses one descriptor may stack (`xs[i][j]`…): a field assigned an element of itself
// (`self.impl = self.impl[0]`) would add one on every lookup, with no end
const MAX_ELEM = 8;
const VALUE_TYPED_KINDS = new Set(['variable', 'constant', 'field', 'property']);
const CALLABLE_KINDS = new Set(['function', 'method', 'constructor', 'macro']);
const MEMBER_HOLDERS = new Set(['class', 'interface', 'struct', 'enum', 'trait', 'object', 'impl', 'module']);
const MEMBER_KINDS = new Set(['field', 'property', 'method', 'constructor']);
const PACKAGE_LANGS = new Set(['java', 'kotlin', 'scala', 'csharp', 'php']);
const DIR_PACKAGE_LANGS = new Set(['go']);
const SINGLE_TYPE_IMPORTS = new Set(['java', 'kotlin', 'scala']);
const MAX_GLOBAL_CANDIDATES = 12;

/**
 * Method names that standard-library types of each language family also define (`map.get(k)`,
 * `promise.then()`, `w.Header().Get()`, `list.append()`). A call with an unknown receiver and one
 * of these names is never bound by name alone: it is far more often the library's method than a
 * same-named method in the repository.
 */
const COMMON_MEMBERS = {
    ecma: 'get set has delete add clear forEach map filter reduce reduceRight find findIndex findLast findLastIndex some every includes indexOf lastIndexOf join split slice splice concat push pop shift unshift sort reverse keys values entries fill flat flatMap at apply call bind then catch finally toString valueOf toJSON emit on once off addListener removeListener removeAllListeners listeners send write end close open read pipe resolve reject next return throw test exec match matchAll replace replaceAll trim trimStart trimEnd startsWith endsWith padStart padEnd charAt charCodeAt codePointAt substring substr toLowerCase toUpperCase localeCompare normalize repeat assign create freeze defineProperty hasOwnProperty isArray from of parse stringify log error warn info debug trace json status sendStatus header set setHeader getHeader removeHeader writeHead redirect render use listen subscribe unsubscribe complete pipe lift toPromise getTime toISOString setTimeout clone copy dispose destroy init start stop run update create remove insert append',
    python: 'get set items keys values update pop popitem append extend insert remove clear copy sort reverse index count join split rsplit splitlines strip lstrip rstrip replace format startswith endswith lower upper title encode decode read write close open readline readlines seek tell flush send recv add discard union intersection difference issubset setdefault fromkeys sleep info debug warning warn error exception critical log search match fullmatch findall finditer sub compile group groups groupdict dumps loads dump load exists mkdir makedirs is_file is_dir resolve cast run start stop wait acquire release put get_nowait put_nowait result done cancel',
    go: 'Get Set Add Del Delete Has Len Less Swap String Error Write Read Close Next Value Done Err Lock Unlock RLock RUnlock Wait Load Store LoadOrStore Header WriteHeader Printf Println Print Sprintf Errorf Fatal Fatalf Log Logf Run Cleanup Helper Skip Parse Format Unix Now Since Sub Before After Equal Scan Query QueryRow Exec Begin Commit Rollback Marshal Unmarshal Encode Decode New Copy Reset Bytes Seek Flush Cancel Deadline WithValue Context Body Cookie Query',
    jvm: 'get set add addAll put putAll remove contains containsKey containsValue size isEmpty clear iterator stream map filter collect forEach equals hashCode toString valueOf of apply accept test length charAt substring append build close write read flush println print printf format getName getClass orElse orElseThrow isPresent ifPresent join compareTo keySet values entrySet getKey getValue sort',
    csharp: 'Add AddRange Remove Contains ContainsKey Get Set ToString Equals GetHashCode Count Any All Select Where First FirstOrDefault Last ToList ToArray Dispose Write WriteLine Read ReadLine Close Invoke GetValue SetValue TryGetValue Append Clear Insert IndexOf Join Split Trim Replace Format',
    rust: 'get get_mut set insert remove push pop len is_empty iter iter_mut into_iter map filter collect unwrap expect clone to_string to_owned as_str as_ref as_mut borrow borrow_mut lock read write send recv next fmt eq cmp partial_cmp hash from into new default ok err is_some is_none and_then unwrap_or unwrap_or_else map_err contains extend join split trim',
    ruby: 'each map select reject find detect include? push pop shift unshift each_with_index each_with_object to_s to_i to_a to_h to_sym keys values fetch merge join split strip call new puts print send respond_to? nil? empty? any? all? first last count size length',
    php: 'get set has add remove count toArray all first last map filter each push pop merge keys values',
    c: 'push_back pop_back size begin end find insert erase at c_str get reset clear empty front back emplace emplace_back data swap',
};
const COMMON_BY_FAMILY = Object.fromEntries(Object.entries(COMMON_MEMBERS).map(([k, v]) => [k, new Set(v.split(/\s+/))]));

function push(map, key, val) {
    const a = map.get(key);
    if (a) a.push(val); else map.set(key, [val]);
}

/** Receiver type whose members never live in the repository (primitives, builtins, collections). */
export const EXTERNAL = Object.freeze({ external: true });
// a generic type of another package (`atomic.Pointer[T]`): its members are that package's, but what
// they hand back may be a type of the repository, which nothing here reads
const EXTERNAL_OPEN = Object.freeze({ external: true, open: true });
const AMBIGUOUS = Object.freeze([]); // several declarations fit and nothing read tells them apart

/** Split a list at top-level commas (brackets, generics and nested function types kept whole). */
function splitTopLevel(text, sep = ',') {
    const out = [];
    let depth = 0, cur = '';
    for (let k = 0; k < text.length; k++) {
        const ch = text[k];
        if ('([{<'.includes(ch)) depth++;
        else if (')]}'.includes(ch) || (ch === '>' && text[k - 1] !== '=' && text[k - 1] !== '-')) depth--;
        if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

/** The text between the bracket at `open` and its match, or null when it is not closed. */
function bracketed(text, open) {
    let depth = 0;
    for (let k = open; k < text.length; k++) {
        if (text[k] === '(') depth++;
        else if (text[k] === ')' && --depth === 0) return { inner: text.slice(open + 1, k), end: k };
    }
    return null;
}

/** Declared type of a parameter (`name?: T = x` → `T`), or null when it has none. */
function paramType(param) {
    if (/^\.\.\./.test(param)) return null; // rest parameter
    const colon = splitTopLevel(param, ':');
    if (colon.length < 2) return null;
    const type = colon.slice(1).join(':');
    // a default value starts at a top-level `=` that is not part of `=>`, `==`, `<=`, `>=`, `!=`
    let depth = 0;
    for (let k = 0; k < type.length; k++) {
        const ch = type[k];
        if ('([{<'.includes(ch)) depth++;
        else if (')]}'.includes(ch) || (ch === '>' && type[k - 1] !== '=')) depth--;
        else if (ch === '=' && depth === 0 && !'=>'.includes(type[k + 1] ?? '') && !'=!<>'.includes(type[k - 1] ?? '')) return type.slice(0, k).trim() || null;
    }
    return type.trim() || null;
}

/**
 * `cb` in `on(event: string, cb: (socket: JsonSocket, n: number) => void)`: the declared type of
 * parameter `j` of the function type that parameter `i` of `name` declares, from its signature.
 */
export function callbackParamTypeText(sig, name, i, j) {
    if (!sig) return null;
    const m = new RegExp(`(?:^|[^\\w$])${escapeRegExp(name)}\\s*(?:<[^()]*>)?\\s*\\(`).exec(sig);
    const list = m ? bracketed(sig, m.index + m[0].length - 1) : null;
    let type = list ? paramType(splitTopLevel(list.inner)[i] ?? '') : null;
    if (!type) return null;
    // `cb?: ((s: T) => void) | undefined`: drop null/undefined, unwrap parentheses
    const alts = splitTopLevel(type, '|').filter(t => t !== 'undefined' && t !== 'null');
    if (alts.length !== 1) return null;
    type = alts[0];
    for (let g = 0; g < 3 && type.startsWith('('); g++) {
        const b = bracketed(type, 0);
        if (!b || b.end !== type.length - 1) break;
        type = b.inner.trim();
    }
    const fn = type.startsWith('(') ? bracketed(type, 0) : null;
    if (!fn || !/^\s*=>/.test(type.slice(fn.end + 1))) return null;
    return paramType(splitTopLevel(fn.inner)[j] ?? '');
}

/**
 * `options` in `create(module: Type, options?: Partial<AppOptions> & Extra)`: the declared type of
 * parameter `i` of `name`, from its signature, as the types it is made of (an intersection gives
 * several), whether the argument is one element of a rest parameter, and the parameter's name.
 * @returns {{ types: string[], rest: boolean, name: string|null }|null}
 */
/** The `<…>` group that opens at `open` in `text`, balanced (`=>` and `->` are not closing brackets): its inside and where it ends. */
function angleGroup(text, open) {
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === '<') depth++;
        else if (text[i] === '>' && text[i - 1] !== '=' && text[i - 1] !== '-' && --depth === 0) return { inner: text.slice(open + 1, i), end: i + 1 };
    }
    return null;
}

/** Rust: the type parameters a type declares, lifetimes apart (`struct Pair<'a, K: Ord, V = u8>`: K, V). */
function rustTypeParams(sig, name) {
    const m = sig ? new RegExp('\\b(?:struct|enum|union|trait|type)\\s+' + escapeRegExp(name) + '\\s*<').exec(sig) : null;
    const g = m ? angleGroup(sig, m.index + m[0].length - 1) : null;
    return g ? splitTopLevel(g.inner).filter(x => x && !x.startsWith("'")).map(x => /^(?:const\s+)?([A-Za-z_]\w*)/.exec(x)?.[1] ?? '') : [];
}

/** The type arguments written for `head` in a type text, lifetimes apart (`&'a Pair<'_, K, Vec<V>>`: K and Vec<V>); null when none. */
function typeArgumentsOf(text, head) {
    const m = text ? new RegExp('(?:^|[^\\w$])' + escapeRegExp(head) + '\\s*(?:::\\s*)?<').exec(text) : null;
    const g = m ? angleGroup(text, m.index + m[0].length - 1) : null;
    const args = g ? splitTopLevel(g.inner).filter(x => x && !x.startsWith("'")) : null;
    return args?.length ? args : null;
}

/** Rust: the type a function's signature says it returns, as written (`fn guard(&self) -> Guard<'_, T> where …`: `Guard<'_, T>`). */
function rustResultText(sig, name) {
    const m = sig ? new RegExp('\\bfn\\s+' + escapeRegExp(name) + '\\s*').exec(sig) : null;
    if (!m) return null;
    let at = m.index + m[0].length;
    if (sig[at] === '<') { const g = angleGroup(sig, at); if (!g) return null; at = g.end; }
    while (sig[at] === ' ') at++;
    if (sig[at] !== '(') return null;
    let depth = 0;
    for (; at < sig.length; at++) { if (sig[at] === '(') depth++; else if (sig[at] === ')' && --depth === 0) break; }
    const rest = sig.slice(at + 1).trim();
    if (!rest.startsWith('->')) return null;
    return rest.slice(2).split(/\s+where\s|\{/)[0].trim() || null;
}

/** The type parameters a class or interface declares, from its signature: `[{ name, bound }]`, the bound being the constraint or the default. */
function declaredTypeParams(sig, name) {
    const m = sig ? new RegExp('\\b(?:class|interface)\\s+' + escapeRegExp(name) + '\\s*<').exec(sig) : null;
    const g = m ? angleGroup(sig, m.index + m[0].length - 1) : null;
    if (!g) return [];
    return splitTopLevel(g.inner).map(x => /^(?:(?:in|out|const)\s+)*([A-Za-z_$][\w$]*)\s*(?:extends\s+([^=]+?))?\s*(?:=\s*(.+))?$/s.exec(x.trim()))
        .filter(Boolean).map(q => ({ name: q[1], bound: (q[2] ?? q[3] ?? '').trim() || null }));
}

/** The names of the type parameters a callable declares itself (`name<T, U extends X>(…)`), from its signature. */
function ownTypeParams(sig, name) {
    const m = sig ? new RegExp('(?:^|[^\\w$])' + escapeRegExp(name) + '\\s*<').exec(sig) : null;
    const g = m ? angleGroup(sig, m.index + m[0].length - 1) : null;
    return g ? splitTopLevel(g.inner).map(x => /^(?:(?:in|out|const)\s+)*([A-Za-z_$][\w$]*)/.exec(x.trim())?.[1]).filter(Boolean) : [];
}

/** The type arguments a class or interface passes to what it extends or implements, from its signature: base name → argument texts. */
function heritageArguments(sig, name) {
    const out = new Map();
    const m = sig ? new RegExp('\\b(?:class|interface)\\s+' + escapeRegExp(name) + '\\s*').exec(sig) : null;
    if (!m) return out;
    let at = m.index + m[0].length;
    if (sig[at] === '<') { const own = angleGroup(sig, at); if (!own) return out; at = own.end; }
    const rest = sig.slice(at), re = /([A-Za-z_$][\w$.]*)\s*</g;
    for (let k; (k = re.exec(rest));) {
        const g = angleGroup(rest, k.index + k[0].length - 1);
        if (!g) break;
        out.set(k[1].split('.').pop(), splitTopLevel(g.inner).map(x => x.trim()).filter(Boolean));
        re.lastIndex = g.end;
    }
    return out;
}

export function paramTypeTexts(sig, name, i) {
    if (!sig) return null;
    // `name(…)`, `name<T>(…)`, and a function held by a constant: `name = (…) =>`, `name = async function (…)`
    const m = new RegExp(`(?:^|[^\\w$])${escapeRegExp(name)}\\s*(?:=\\s*(?:async\\s+)?(?:function\\s*\\*?\\s*)?)?(?:<[^()]*>)?\\s*\\(`).exec(sig);
    const list = m ? bracketed(sig, m.index + m[0].length - 1) : null;
    if (!list) return null;
    const params = splitTopLevel(list.inner).map(s => s.trim()).filter(Boolean);
    // an argument at or past a rest parameter is one of its elements
    const last = params[params.length - 1] ?? '';
    const rest = i >= params.length - 1 && /^\.\.\./.test(last);
    const param = (rest ? last.replace(/^\.\.\.\s*/, '') : params[i] ?? '').replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '');
    const type = paramType(param);
    if (!type) return null;
    const called = /^[A-Za-z_$][\w$]*/.exec(param)?.[0] ?? null; // none for a pattern (`{ a, b }: {…}`)
    // `A & B` is every type it names; so, for the keys of a literal passed there, is `A | B` (the key says which)
    const parts = splitTopLevel(type, '&').map(s => s.trim()).filter(Boolean);
    // (one with an alternative written in place, `{ a: A } | { b: B }`, is read whole: its fields are the callable's own)
    const types = type.includes('=>') ? parts : parts.flatMap(s => { const alts = splitTopLevel(s, '|').map(x => x.trim()).filter(x => x && !/^(?:null|undefined|void)$/.test(x)); return alts.length && !alts.some(x => x.startsWith('{')) ? alts : [s]; });
    return { types, rest, name: called };
}

/** `name[][]` → { name, elem: 2 } (element access applied to a descriptor part). */
function splitElem(part) {
    let elem = 0;
    while (part.endsWith('[]')) { part = part.slice(0, -2); elem++; }
    return { name: part, elem };
}

/**
 * A lookup map that records what a resolution reads. While the table has a dependency set open
 * (`table.deps`), every key looked up is noted under the map's kind; outside resolution it is a Map.
 * What is recorded is the question asked ("the definitions named `get`"), so a later change to any
 * definition of that name invalidates the answer whether or not one existed when it was asked.
 */
class TrackedMap extends Map {
    constructor(table, kind) { super(); this.table = table; this.kind = kind; }
    get(k) { const d = this.table.deps; if (d) d[this.kind].add(k); return super.get(k); }
    has(k) { const d = this.table.deps; if (d) d[this.kind].add(k); return super.has(k); }
}

const NONE = Object.freeze([]);
const NO_SET = new Set();
const NO_MAP = new Map();

/** What one file's references read while they were resolved, by kind of question. */
export function newDeps() {
    return { N: new Set(), Q: new Set(), O: new Set(), P: new Set(), I: new Set(), FT: new Set(), X: new Set(), L: new Set(), G: new Set(), B: new Set() };
}

/** 32-bit FNV-1a of a dependency key: equal keys hash equal, so a collision can only invalidate too much. */
export function depHash(kind, key) {
    let h = 0x811c9dc5;
    const s = kind + '\u0000' + key;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return h >>> 0;
}

export class SymbolTable {
    constructor() {
        this.deps = null;               // the dependency set being recorded (see TrackedMap), or null
        this.pkgEpoch = 0;              // bumps when a package or directory gains its first file or loses its last
        this.pkgDelta = new Map();      // per package or directory key, files gained first (+1) and lost last (−1) since the indexer cleared it
        this.syms = new Map();          // id -> sym
        this.byName = new TrackedMap(this, 'N');   // name -> [id]
        this.byQname = new TrackedMap(this, 'Q');  // qname -> [id]
        this.byParent = new Map();      // parentId -> Map(name -> [id])
        this.byOwner = new TrackedMap(this, 'O');  // owner name -> [id] (members declared outside their type: Go/Rust/C++/JS prototype)
        this.fileSyms = new Map();      // fileId -> [id]
        this.fileNames = new Map();     // fileId -> Map(name -> [id]), in the file's order (see symsNamed)
        this.files = new Map();         // fileId -> { id, path, lang, package, dir, isTest }
        this.fileByPath = new TrackedMap(this, 'P');
        this.packageFiles = new Map();  // package -> [fileId]
        this.dirFiles = new Map();      // dir -> [fileId]
        this.imports = new TrackedMap(this, 'I');  // fileId -> [imp]
        this.importedBy = new Map();    // fileId -> Set(fileId)
        this.importTargets = new Map(); // fileId -> Set(fileId): the files its imports lead to, as last set
        this.importDelta = new Set();   // files whose set of importers changed since the indexer cleared it
        this.fieldTypes = new TrackedMap(this, 'FT'); // ownerQname -> Map(name -> type), merged over the files that declare fields of it
        this.fieldRows = new Map();     // fileId -> [{ owner, name, type }]
        this.fieldFiles = new Map();    // ownerQname -> Set(fileId)
    }

    /** Note a question the resolution asked that no tracked map sees (a scan filtered by name, the module map). */
    note(kind, key) { if (this.deps) this.deps[kind].add(key); }

    /**
     * The definitions named `name` declared directly in another one. The question is recorded even
     * when that one has no members yet: the first member a type gains has to reach who asked.
     */
    childrenNamed(parentId, name) {
        if (this.deps) this.deps.N.add(name);
        return Map.prototype.get.call(this.byParent.get(parentId) ?? NO_MAP, name) ?? NONE;
    }

    /** The definitions named `name` in one file, in the file's order. */
    symsNamed(fileId, name) {
        if (this.deps) this.deps.N.add(name);
        return this.fileNames.get(fileId)?.get(name) ?? NONE;
    }

    /**
     * Canonical order of definitions: by file path, then by position in the file's extraction. Every
     * list of the table is kept in it, so "the first candidate" is the same in an index built from
     * scratch and in one that re-indexed its files in any order.
     */
    cmp(a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : a.seq - b.seq; }

    #insert(map, key, s) {
        const list = map.get(key);
        if (!list?.length) { map.set(key, [s.id]); return; }
        let i = list.length;
        if (this.cmp(this.syms.get(list[i - 1]), s) > 0) {
            let lo = 0, hi = i - 1;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (this.cmp(this.syms.get(list[mid]), s) > 0) hi = mid; else lo = mid + 1; }
            i = lo;
        }
        if (i === list.length) list.push(s.id); else list.splice(i, 0, s.id);
    }

    #insertFile(map, key, file) {
        const list = map.get(key);
        if (!list) { map.set(key, [file.id]); this.pkgEpoch++; this.#delta(map, key, 1); return; }
        let i = list.length;
        while (i > 0 && this.files.get(list[i - 1]).path > file.path) i--;
        list.splice(i, 0, file.id);
    }

    #delta(map, key, d) {
        const k = (map === this.packageFiles ? 'p\u0000' : 'd\u0000') + key;
        this.pkgDelta.set(k, (this.pkgDelta.get(k) ?? 0) + d);
    }

    addFile(f) {
        const file = { ...f, dir: path.posix.dirname(f.path) };
        this.files.set(f.id, file);
        this.fileByPath.set(f.path, file);
        if (f.package) this.#insertFile(this.packageFiles, f.package, file);
        this.#insertFile(this.dirFiles, file.dir, file);
        this.fileSyms.set(f.id, []);
        this.fileNames.set(f.id, new Map());
    }

    removeFile(fileId) {
        const f = this.files.get(fileId);
        if (!f) return;
        for (const id of this.fileSyms.get(fileId) ?? []) this.#removeSym(id);
        this.fileSyms.delete(fileId);
        this.fileNames.delete(fileId);
        const rm = (map, key) => { const a = map.get(key); if (a) { const i = a.indexOf(fileId); if (i >= 0) a.splice(i, 1); if (!a.length) { map.delete(key); this.pkgEpoch++; this.#delta(map, key, -1); } } };
        if (f.package) rm(this.packageFiles, f.package);
        rm(this.dirFiles, f.dir);
        this.files.delete(fileId);
        this.fileByPath.delete(f.path);
        this.setImports(fileId, []);
        this.setFieldTypes(fileId, []);
    }

    addSym(s) {
        s.path ??= this.files.get(s.fileId)?.path ?? '';
        s.seq ??= this.fileSyms.get(s.fileId)?.length ?? 0;
        this.syms.set(s.id, s);
        this.#insert(this.byName, s.name, s);
        this.#insert(this.byQname, s.qname, s);
        if (s.parentId != null) {
            let m = this.byParent.get(s.parentId);
            if (!m) this.byParent.set(s.parentId, (m = new TrackedMap(this, 'N')));
            this.#insert(m, s.name, s);
        }
        if (s.owner && (s.parentId == null || this.syms.get(s.parentId)?.name !== s.owner)) this.#insert(this.byOwner, s.owner, s);
        push(this.fileSyms, s.fileId, s.id);
        const names = this.fileNames.get(s.fileId);
        if (names) push(names, s.name, s.id);
    }

    /**
     * Take one definition out again. Only for a definition added to ask a hypothetical question
     * ("what would bind to this name if it were still declared": see query/check.mjs); a file's own
     * definitions leave with their file.
     */
    dropSym(id) {
        const s = this.syms.get(id);
        if (!s) return;
        const rm = (list) => { if (list) { const i = list.indexOf(id); if (i >= 0) list.splice(i, 1); } return list; };
        rm(this.fileSyms.get(s.fileId));
        const names = this.fileNames.get(s.fileId);
        if (names && !rm(names.get(s.name))?.length) names.delete(s.name);
        this.#removeSym(id);
    }

    #removeSym(id) {
        const s = this.syms.get(id);
        if (!s) return;
        const rm = (map, key) => { const a = map.get(key); if (a) { const i = a.indexOf(id); if (i >= 0) a.splice(i, 1); if (!a.length) map.delete(key); } };
        rm(this.byName, s.name);
        rm(this.byQname, s.qname);
        if (s.parentId != null) { const m = this.byParent.get(s.parentId); if (m) rm(m, s.name); }
        if (s.owner) rm(this.byOwner, s.owner);
        this.byParent.delete(id);
        this.syms.delete(id);
    }

    setImports(fileId, imps) {
        // (the previous targets are kept apart: the import records are also updated in place)
        const before = this.importTargets.get(fileId) ?? NO_SET;
        const now = new Set();
        for (const imp of imps) if (imp.targetFileId != null) now.add(imp.targetFileId);
        for (const id of before) if (!now.has(id)) { this.importedBy.get(id)?.delete(fileId); this.importDelta.add(id); }
        for (const id of now) {
            if (before.has(id)) continue;
            let s = this.importedBy.get(id);
            if (!s) this.importedBy.set(id, (s = new Set()));
            s.add(fileId);
            this.importDelta.add(id);
        }
        if (now.size) this.importTargets.set(fileId, now); else this.importTargets.delete(fileId);
        this.imports.set(fileId, imps);
    }

    /** The files that import `fileId`. The question is recorded: a first importer, or the loss of the last, changes answers elsewhere. */
    importersOf(fileId) {
        if (this.deps) this.deps.B.add(fileId);
        return this.importedBy.get(fileId) ?? NO_SET;
    }

    /**
     * The field types one file infers. An owner's fields can come from several files (a Go or Rust
     * type's methods, a class reopened elsewhere): its map is merged over them in file order, the
     * first type recorded for a name kept, whichever of those files was indexed last.
     */
    setFieldTypes(fileId, rows) {
        const norm = rows.map(r => ({ owner: r.owner_qname ?? r.owner, name: r.name, type: r.type }));
        const owners = new Set(norm.map(r => r.owner));
        for (const r of this.fieldRows.get(fileId) ?? []) owners.add(r.owner);
        if (norm.length) this.fieldRows.set(fileId, norm); else this.fieldRows.delete(fileId);
        for (const owner of owners) {
            let files = this.fieldFiles.get(owner);
            const has = norm.some(r => r.owner === owner);
            if (has) { if (!files) this.fieldFiles.set(owner, (files = new Set())); files.add(fileId); }
            else if (files) { files.delete(fileId); if (!files.size) { this.fieldFiles.delete(owner); files = null; } }
            if (!files) { this.fieldTypes.delete(owner); continue; }
            const m = new Map();
            const ordered = [...files].map(id => this.files.get(id)).filter(Boolean).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
            for (const f of ordered) for (const r of this.fieldRows.get(f.id) ?? []) if (r.owner === owner && !m.has(r.name)) m.set(r.name, r.type);
            Map.prototype.set.call(this.fieldTypes, owner, m);
        }
    }

    sym(id) { return this.syms.get(id); }
    file(id) { return this.files.get(id); }
}

/** A resolved type as membersOf takes it: {id, name, fileId}, and `allOf` for a value of several traits. */
const asType = (t) => (t.allOf ? t : { id: t.id ?? null, name: t.name, fileId: t.fileId ?? null });
/** A value worked out once, when first asked for. */
const lazy = (f) => { let done = false, v = null; return () => { if (!done) { done = true; v = f(); } return v; }; };
/** A type argument nothing is known of. */
const NO_TYPE = () => null;

export class Resolver {
    constructor(table, specsById, { sigOf = null, modules = null } = {}) {
        this.t = table;
        this.specs = specsById; // lang id -> spec (implicitThis etc.)
        this.sigOf = sigOf;     // symbol id -> signature text (read on demand: callback parameter types)
        this.modules = modules; // module resolver (Rust paths: `crate::a::B`, `super::f`, `other_crate::x`)
        this.memo = new Map();
    }

    resetMemo() { this.memo.clear(); this.pkgPrefixes = null; } // (the prefixes are keyed by an epoch that starts again with a new table)

    // ── type & member helpers ─────────────────────────────────────────────────────

    /** Enclosing type of a symbol: {id?, name} or null. */
    enclosingType(symId) {
        for (let s = this.t.sym(symId), guard = 0; s && guard < 32; s = s.parentId != null ? this.t.sym(s.parentId) : null, guard++) {
            if (MEMBER_HOLDERS.has(s.kind) && s.kind !== 'module') return { id: s.id, name: s.name, fileId: s.fileId };
            // a member declared in its type's body: the type itself, not one found by name (`<anonymous>` repeats)
            const parent = s.parentId != null ? this.t.sym(s.parentId) : null;
            if (parent && MEMBER_HOLDERS.has(parent.kind) && parent.kind !== 'module' && (!s.owner || parent.name === s.owner)) continue;
            // a member of a class or an object written as a value (`static Proxy = class {…}`, `const api = { n: 0, next() { return this.n } }`): that value
            if (parent && (parent.kind === 'field' || parent.kind === 'property' || parent.kind === 'variable' || parent.kind === 'constant') && (CALLABLE_KINDS.has(s.kind) || s.kind === 'field' || s.kind === 'property')
                && this.specs[this.t.file(s.fileId)?.lang]?.family === 'ecma' && this.#holdsFields(parent.id) && !this.#isArrow(s)) return { id: parent.id, name: parent.name, fileId: parent.fileId };
            if (s.owner && (CALLABLE_KINDS.has(s.kind) || s.kind === 'field' || s.kind === 'property')) {
                const typeSym = this.#typeByNameNear(s.owner, s.fileId);
                return typeSym ? { id: typeSym.id, name: typeSym.name, fileId: typeSym.fileId } : { id: null, name: s.owner, fileId: s.fileId };
            }
        }
        return null;
    }

    /** A member written as an arrow function (`click: () => this.state`): `this` in it is the one around the value it is in. */
    #isArrow(s) {
        const sig = CALLABLE_KINDS.has(s.kind) && this.sigOf ? this.sigOf(s.id) : null;
        return !!sig && sig.includes('=>') && !/\bfunction\b/.test(sig) && !/^\s*(?:(?:static|async|get|set|public|private|protected|override|readonly)\s+)*\*?\s*[\w$#'"]+\s*(?:<[^(]*>)?\s*\(/.test(sig);
    }

    #typeByNameNear(name, fileId) {
        const ids = this.t.byName.get(name);
        if (!ids) return null;
        let best = null, bestScore = -1;
        const f = this.t.file(fileId);
        for (const id of ids) {
            const s = this.t.sym(id);
            if (!TYPE_KINDS.has(s.kind)) continue;
            const sf = this.t.file(s.fileId);
            const score = (s.fileId === fileId ? 4 : 0) + (sf?.dir === f?.dir ? 2 : 0) + (sf?.package && sf.package === f?.package ? 2 : 0);
            if (score > bestScore) { best = s; bestScore = score; }
        }
        return best;
    }

    /** Members named `name` of a type (by id and/or name), including inherited ones. */
    membersOf(type, name, depth = 0, seen = new Set()) {
        if (!type || depth > 6) return [];
        // a value bound by several traits (`W: AsyncWrite + AsyncSeek`): the member of each that has it
        if (type.allOf) {
            // (`first`: fields written in place, which stand before those of the types named beside them)
            const own = type.first ? this.membersOf(type.first, name, depth + 1, new Set(seen)) : [];
            return own.length ? own : [...new Set(type.allOf.flatMap(t => this.membersOf(t, name, depth + 1, new Set(seen))))];
        }
        const key = (type.id ?? '') + ':' + type.name;
        if (seen.has(key)) return [];
        seen.add(key);
        const out = [];
        if (type.id != null) for (const id of this.t.childrenNamed(type.id, name)) out.push(id);
        const ownSym = type.id != null ? this.t.sym(type.id) : null;
        // a type declared inside a function has no method declared for it (Go): the ones written for a
        // type of that name outside the function are that type's
        const inFunction = ownSym?.parentId != null && CALLABLE_KINDS.has(this.t.sym(ownSym.parentId)?.kind) && this.specs[this.t.file(ownSym.fileId)?.lang]?.closedTypes;
        for (const id of inFunction ? [] : this.t.byOwner.get(type.name) ?? []) {
            const s = this.t.sym(id);
            if (s.name !== name) continue;
            // a blanket impl's method (`impl<M: Matcher> Matcher for &M`) is the trait's own, called through its declaration
            if (ownSym?.kind === 'trait' && s.bases?.includes(type.name) && out.length) continue;
            // owner-declared members must live near the type (same package/dir/file family)
            if (type.fileId != null) {
                const a = this.t.file(s.fileId), b = this.t.file(type.fileId);
                if (a && b && a.lang === 'rust' && b.lang === 'rust') { if (this.#implFor(s, type, a, b)) out.push(id); }
                else if (a && b && a.lang === b.lang && (a.dir === b.dir || a.package === b.package || a.lang === 'cpp' || a.lang === 'c' || a.lang === 'javascript' || a.lang === 'typescript')) out.push(id);
            } else out.push(id);
        }
        const typeSym = type.id != null ? this.t.sym(type.id) : null;
        if (out.length) {
            // Python: `self.x = …` hoisted as a field of a class whose base declares `x` as a property
            // runs the base's setter — the attribute is the base's property, not a new field
            if (typeSym && out.every(id => this.t.sym(id)?.kind === 'field') && this.t.file(typeSym.fileId)?.lang === 'python') {
                for (const base of typeSym.bases ?? []) {
                    const bt = this.resolveTypeName(base, typeSym.fileId);
                    const inherited = bt ? this.membersOf({ id: bt.id, name: bt.name, fileId: bt.fileId }, name, depth + 1, new Set(seen)) : [];
                    if (inherited.some(id => this.t.sym(id)?.kind === 'method')) return inherited;
                }
            }
            return out;
        }
        // Java: a member found through one base may be overridden through another (`OrderedBidiMap extends BidiMap,
        // OrderedMap`: `mapIterator()` is OrderedMap's, which overrides the one BidiMap inherits): the override is the member
        let found = null;
        for (const base of typeSym?.bases ?? []) {
            const bt = this.resolveTypeName(base, typeSym.fileId);
            if (bt) {
                const r = this.membersOf({ id: bt.id, name: bt.name, fileId: bt.fileId }, name, depth + 1, seen);
                if (r.length && !this.specs[this.t.file(typeSym.fileId)?.lang]?.distinctOverloads) return r;
                if (r.length) found = found ? (this.#overridesAll(r, found) ? r : found) : r;
            } else if (base !== type.name) {
                const r = this.membersOf({ id: null, name: base, fileId: null }, name, depth + 1, seen);
                if (r.length) return r;
            }
        }
        if (found || out.length) return found ?? out;
        // Go: a type declared as another (`type DummyLogger = testhelper.DummyLogger`, `type Handlers
        // HandlerMap`) has that one's fields, and its methods when it is an alias or an interface
        if (typeSym?.kind === 'type' && typeSym.type && !/(\[\]|\{\})$/.test(typeSym.type) && !typeSym.type.startsWith('|') && this.specs[this.t.file(typeSym.fileId)?.lang]?.closedTypes) {
            const target = this.typeFromString(typeSym.type, typeSym.fileId);
            if (target && target !== EXTERNAL && target.id != null && target.id !== typeSym.id) return this.membersOf({ id: target.id, name: target.name, fileId: target.fileId }, name, depth + 1, seen);
        }
        // a union (`type Provider = ClassProvider | ValueProvider`): the member of the one alternative
        // that declares it; one that several declare is none in particular
        const alts = this.#alternatives(typeSym);
        if (alts) {
            const hits = alts.map(a => this.membersOf(a, name, depth + 1, new Set(seen))).filter(ids => ids.length);
            if (hits.length === 1) return hits[0];
        }
        return out;
    }

    /** The alternatives of a union alias (recorded as `|A|B` in its type, see extract.mjs), as types. */
    #alternatives(typeSym) {
        if (typeSym?.kind !== 'type' || !typeSym.type?.startsWith('|')) return null;
        const out = [];
        for (const name of typeSym.type.slice(1).split('|')) {
            const a = this.resolveTypeName(name, typeSym.fileId);
            if (a && a.id !== typeSym.id) out.push({ id: a.id, name: a.name, fileId: a.fileId });
        }
        return out;
    }

    /**
     * The alternative of a union that an object literal with these keys is: the only one that
     * declares every key any of them declares (`{ provide, useValue }` is a ValueProvider). null
     * when the type is no union or the keys do not tell.
     */
    #narrowUnion(type, keys) {
        const alts = type?.id != null ? this.#alternatives(this.t.sym(type.id)) : null;
        if (!alts?.length) return null;
        const has = alts.map(a => new Set(keys.filter(k => this.membersOf(a, k).length)));
        const known = keys.filter(k => has.some(h => h.has(k)));
        const fit = alts.filter((a, i) => known.every(k => has[i].has(k)));
        return known.length && fit.length === 1 ? fit[0] : null;
    }

    /** Are all of `a` declared in subtypes of where each of `b` is declared (so `a` overrides `b`)? */
    #overridesAll(a, b) {
        const decl = (id) => this.t.sym(id)?.parentId;
        return a.every(x => decl(x) != null && b.every(y => decl(y) != null && decl(x) !== decl(y) && this.mro(decl(x)).includes(decl(y))));
    }

    /**
     * Is a Rust member declared in an `impl Owner` block a member of this type? Several crates of a
     * workspace may each have a type of that name (ripgrep has four `RegexMatcher`s): the impl's
     * owner is the type its own file sees under that name, or, when that file cannot tell, a type of
     * the same Cargo package (an inherent impl lives in the type's crate).
     */
    #implFor(s, type, a, b) {
        if (type.id == null || s.fileId === type.fileId) return true;
        const seen = this.resolveTypeName(type.name, s.fileId);
        if (seen) return seen.id === type.id;
        this.t.note('G', 'modules');
        const pa = this.modules?.rustPackageOf?.(a.path), pb = this.modules?.rustPackageOf?.(b.path);
        return pa == null || pb == null || pa === pb;
    }

    /**
     * Method resolution order of a type: C3 linearization over its resolved bases (Python's MRO; for
     * single inheritance it is the chain of supertypes). Unresolved bases are left out; an inconsistent
     * hierarchy falls back to depth-first order. Ids, the type first.
     */
    mro(typeId) {
        const k = 'mro|' + typeId;
        if (this.memo.has(k)) return this.memo.get(k);
        this.memo.set(k, [typeId]); // cycle guard
        const ts = this.t.sym(typeId);
        const bases = [];
        for (const b of ts?.bases ?? []) {
            const bt = this.resolveTypeName(b, ts.fileId);
            if (bt && bt.id !== typeId && !bases.includes(bt.id)) bases.push(bt.id);
        }
        const seqs = [...bases.map(b => [...this.mro(b)]), [...bases]];
        const out = [typeId];
        for (;;) {
            const rest = seqs.filter(s => s.length);
            if (!rest.length) break;
            const head = rest.map(s => s[0]).find(h => !rest.some(s => s.indexOf(h) > 0));
            if (head === undefined) { for (const s of rest) for (const x of s) if (!out.includes(x)) out.push(x); break; }
            out.push(head);
            for (const s of rest) if (s[0] === head) s.shift();
        }
        this.memo.set(k, out);
        return out;
    }

    /** Resolve a type name visible from a file to a type symbol. */
    resolveTypeName(name, fileId) {
        if (name?.endsWith('<>')) name = name.slice(0, -2); // `pkg.T<>`: a generic instance, the type is pkg.T
        // `~#id`: a type named by what it is (the interface a Go type satisfies, see #goImplements)
        if (name?.startsWith('~#')) { const s = this.t.sym(Number(name.slice(2))); return s && TYPE_KINDS.has(s.kind) ? s : null; }
        if (!name || name.endsWith('[]') || name === '!') return null;
        const k = 't|' + fileId + '|' + name;
        if (this.memo.has(k)) return this.memo.get(k);
        this.memo.set(k, null); // cycle guard
        const q = this.#qualifiedType(name, fileId) ?? this.#nestedType(name, fileId);
        const r = q !== undefined ? null : this.#resolveName(name, 'type', fileId, null);
        const s = q !== undefined ? (q === EXTERNAL ? null : q) : r && r.id != null ? this.t.sym(r.id) : null;
        const res = s && TYPE_KINDS.has(s.kind) ? s : null;
        this.memo.set(k, res);
        return res;
    }

    /**
     * `pkg.T` in a language whose types keep their package (Go): the type in the imported package's
     * directory, EXTERNAL when the package is not in the repository, null when the repository's
     * package has no such type; undefined when the name is not package-qualified.
     */
    #qualifiedType(name, fileId) {
        if (name.endsWith('<>')) name = name.slice(0, -2);
        const dot = name.indexOf('.');
        if (dot <= 0 || name.indexOf('.', dot + 1) >= 0) return undefined;
        const lang = this.t.file(fileId)?.lang;
        if (!this.specs[lang]?.qualifiedTypes) return undefined;
        const imp = this.#importFor(fileId, name.slice(0, dot));
        if (!imp) return undefined;
        if (imp.targetFileId == null && !imp.targetDir) return EXTERNAL;
        const ids = imp.targetDir ? this.#symbolsInDir(imp.targetDir, name.slice(dot + 1), fileId) : this.exportedFrom(imp.targetFileId, name.slice(dot + 1));
        return ids.map(id => this.t.sym(id)).find(s => s && TYPE_KINDS.has(s.kind)) ?? null;
    }

    /**
     * `Outer.Inner` in a language whose stored types keep their enclosing types (Java): the type
     * nested in the one the first name resolves to; EXTERNAL when that one is the language's
     * (`Map.Entry`); undefined when the name is not nested or its outer type is unknown.
     */
    #nestedType(name, fileId) {
        const spec = this.specs[this.t.file(fileId)?.lang];
        if (!spec?.nestedTypes || !name.includes('.')) return undefined;
        const [head, ...rest] = name.split('.');
        let cur = this.resolveTypeName(head, fileId);
        if (!cur) return spec.isPrimitiveType?.(head) ? EXTERNAL : undefined;
        for (const seg of rest) {
            let ids = this.t.childrenNamed(cur.id, seg).map(id => this.t.sym(id)).filter(x => x && TYPE_KINDS.has(x.kind));
            // (a member type is inherited: `Sub.Node` where Node is declared in the class Sub extends)
            if (!ids.length) ids = this.membersOf({ id: cur.id, name: cur.name, fileId: cur.fileId }, seg).map(id => this.t.sym(id)).filter(x => x && TYPE_KINDS.has(x.kind));
            if (!ids.length) return null;
            cur = ids[0];
        }
        return cur;
    }

    /**
     * A stored type string (see extract.mjs) → type {id,name,fileId}, EXTERNAL (members never live
     * in the repository: primitives, builtins, collections) or null (unknown). `elem` applies
     * element access that many times (`xs[i]`, loop variables).
     */
    typeFromString(str, fileId, elem = 0) {
        const t = this.#typeOf(str, fileId, elem);
        return t === EXTERNAL_OPEN ? EXTERNAL : t;
    }

    /** typeFromString, telling a generic type of another package (EXTERNAL_OPEN) from the other external ones. */
    #typeOf(str, fileId, elem = 0) {
        if (!str) return null;
        if (str.startsWith('call:') || str.startsWith('cb:') || str.startsWith('arg:') || str.includes('#')) {
            const desc = str + '[]'.repeat(elem);
            return desc.split('[]').length - 1 > MAX_ELEM ? null : this.#recvType(desc, fileId, null);
        }
        let s = str;
        // a tuple (`(A,B)`, Rust): its elements are reached by position (`#0`), see resolveRecvType
        if (s.startsWith('(') && s.endsWith(')')) return elem ? null : { tupleOf: s.slice(1, -1).split(','), fileId };
        for (let i = 0; i < elem; i++) {
            if (!s.endsWith('[]') && !s.endsWith('{}')) {
                // an element of a collection class (`class Registry extends Map<string, Module>`)
                const t = s !== '!' ? this.resolveTypeName(s, fileId) : null;
                return t ? this.#elementOf(t, elem - i) : null;
            }
            s = s.slice(0, -2);
        }
        if (s === '!') return EXTERNAL;
        if (s.includes('+') && !s.endsWith('[]') && !s.endsWith('{}')) {
            // `A+B` (Rust bounds, see normalizeType): the traits of the repository among them
            const ts = s.split('+').map(x => this.typeFromString(x, fileId)).filter(Boolean);
            const own = ts.filter(x => x !== EXTERNAL && x.id != null);
            if (!own.length) return ts.length ? EXTERNAL : null;
            return own.length === 1 ? own[0] : { id: null, name: s, fileId, allOf: own };
        }
        if (s.endsWith('[]')) return { arrayOf: s.slice(0, -2), fileId }; // a collection value
        if (s.endsWith('{}')) return { mapOf: s.slice(0, -2), fileId };   // a map value
        if (this.#qualifiedType(s, fileId) === EXTERNAL) return s.endsWith('<>') ? EXTERNAL_OPEN : EXTERNAL;
        if (this.#nestedType(s, fileId) === EXTERNAL) return EXTERNAL;
        const t = this.resolveTypeName(s, fileId);
        if (t) return t;
        const spec = this.specs[this.t.file(fileId)?.lang];
        return spec?.isPrimitiveType?.(s) ? EXTERNAL : null;
    }

    /**
     * A type declared inside the definition a reference stands in (`type capable interface{…}` in a
     * function body): in scope there only, and it hides a type of that name declared outside.
     */
    #localType(name, srcId) {
        if (srcId == null || name.includes('.')) return null;
        for (let s = this.t.sym(srcId), g = 0; s && g < 32; s = s.parentId != null ? this.t.sym(s.parentId) : null, g++) {
            if (!CALLABLE_KINDS.has(s.kind)) continue;
            const id = this.t.childrenNamed(s.id, name).find(c => TYPE_KINDS.has(this.t.sym(c)?.kind));
            if (id != null) return this.t.sym(id);
        }
        return null;
    }

    /** An element of a type, `elem` levels down: of a collection value, or of a collection class. */
    #elementOf(t, elem) {
        if (t.arrayOf != null) return this.#typeOf(t.arrayOf, t.fileId, elem - 1);
        if (t.mapOf != null) return this.#typeOf(t.mapOf, t.fileId, elem - 1); // a map's value
        const s = t.id != null ? this.t.sym(t.id) : null;
        return s?.type && /(\[\]|\{\})$/.test(s.type) ? this.#typeOf(s.type, s.fileId, elem) : null;
    }

    /**
     * Rust: the methods the repository gives a type it does not declare (`impl BufMut for Vec<u8>`,
     * `impl Buf for &[u8]`, `impl Ext for str`), and the provided methods of those traits. Only
     * traits declared here count: the standard library's (`From`, `PartialEq`) have impls of their
     * own for these types, and its own methods of a type win over any trait's.
     */
    #foreignMembers(desc, name, fileId, srcId) {
        const spec = this.specs[this.t.file(fileId)?.lang];
        if (!spec?.stdMethods || spec.stdMethods.has(name) || !desc) return [];
        // the type as named first, then what it dereferences to (a String is a str, a Vec a slice).
        // A sequence is not told from another here (`Vec<u8>`, `&[u8]` and `VecDeque<u8>` are all
        // `u8[]`): a method that the impls for two of them declare stays undecided below
        let tiers;
        const sequences = () => [[...(spec.elementTypes ?? []), 'slice', 'array']];
        if (/^[A-Za-z_]\w*$/.test(desc)) tiers = desc === 'String' ? [['String'], ['str']] : desc === 'Vec' ? [['Vec'], ['slice']] : [[desc]];
        else if (/^[A-Za-z_?]\w*\[\]$/.test(desc)) tiers = sequences();
        else { this.#recvType(desc, fileId, srcId); if (!this.memo.get('c|r|' + fileId + '|' + (srcId ?? '') + '|' + desc)) return []; tiers = sequences(); }
        const traits = new Set();
        for (const owners of tiers) {
            const own = [];
            for (const o of owners) for (const id of this.t.byOwner.get(o) ?? []) {
                const s = this.t.sym(id);
                if (!s?.bases?.length || this.t.file(s.fileId)?.lang !== this.t.file(fileId)?.lang) continue;
                const tr = this.resolveTypeName(s.bases[0], s.fileId);
                if (!tr || this.t.sym(tr.id)?.kind !== 'trait') continue;
                traits.add(tr.id);
                if (s.name === name) own.push(id);
            }
            // several impls declare it (`impl AsyncWrite for Cursor<Vec<u8>>` and `for Cursor<&mut [u8]>`, a
            // Vec's and a slice's): which one runs is a matter of the type arguments, not read here
            if (own.length) return own.length === 1 ? own : AMBIGUOUS;
        }
        const out = new Set();
        for (const tid of traits) for (const id of this.t.childrenNamed(tid, name)) out.add(id);
        return out.size === 1 ? [...out] : out.size ? AMBIGUOUS : [];
    }

    /** Resolve an extraction-time receiver type descriptor to a type {id,name,fileId} or EXTERNAL. */
    resolveRecvType(desc, fileId, srcId) {
        const t = this.#recvType(desc, fileId, srcId);
        return t === EXTERNAL_OPEN ? EXTERNAL : t;
    }

    #recvType(desc, fileId, srcId) {
        if (!desc) return null;
        if (desc === '!') return EXTERNAL;
        // where overloads are told apart by the arguments of the reference being resolved, the answer
        // for a `call:` receiver is that reference's: it is kept per argument shape, so that it does
        // not depend on which reference of the file asked first
        const shaped = this.argc != null && desc.includes('call:') && this.specs[this.t.file(fileId)?.lang]?.distinctOverloads;
        // …and per enclosing definition: the head of a receiver is looked up from where the reference
        // stands (a function declared inside another one shadows an imported one of its name), so
        // the answer for one definition is not the answer for the next
        const k = 'r|' + fileId + '|' + (srcId ?? '') + '|' + desc + (shaped ? '|' + this.argc + '|' + (this.argTypes ? this.argTypes.join(',') : '') : '');
        if (this.memo.has(k)) return this.memo.get(k);
        this.memo.set(k, null);
        const parts = desc.split('#').map(splitElem);
        const head = parts[0];
        let cur = null;
        let from = 1;
        const spec = this.specs[this.t.file(fileId)?.lang];
        // `f#1`, `x.m#1`: the second value a call yields (Go `v, err := f()`), read from the signature
        const resultAt = (i) => (spec?.resultTypes && /^\d+$/.test(parts[i]?.name ?? '') ? Number(parts[i].name) : -1);
        if (head.name.startsWith('call:')) {
            // `call:~pkg.F`: a package its file gives type arguments to (see `genericCallers`)
            const generic = head.name[5] === '~', callee = head.name.slice(generic ? 6 : 5);
            const dot = callee.lastIndexOf('.');
            // `call:pkg.New`: the function is reached through a module / import alias
            const r = dot > 0 ? this.#resolveMember(callee.slice(dot + 1), 'call', callee.slice(0, dot), null, fileId, srcId)
                : this.#resolveName(callee, 'call', fileId, srcId);
            const s = r?.id != null ? this.t.sym(r.id) : null;
            if (s && resultAt(1) >= 0 && !head.elem) { cur = this.#resultOf(s, resultAt(1), parts[1].elem); from = 2; }
            else if (s) {
                if (TYPE_KINDS.has(s.kind)) cur = head.elem ? null : s; // constructor call
                else if (s.type) {
                    cur = this.#typeOf(s.type, s.fileId, head.elem);
                    // (with the arguments its signature writes; the type parameters in scope there are not known here)
                    if (cur?.id != null && !head.elem && this.specs[this.t.file(s.fileId)?.lang]?.valueTypeArguments) {
                        const holder = s.parentId != null ? this.t.sym(s.parentId) : s.owner ? this.resolveTypeName(s.owner, s.fileId) : null;
                        cur = this.#withArguments(cur, this.#declaredTypeText(s), s.fileId, this.#scopeOf(holder?.id != null && TYPE_KINDS.has(this.t.sym(holder.id)?.kind) ? { id: holder.id } : null, s));
                    }
                }
            }
            if ((cur?.arrayOf != null || cur?.mapOf != null || cur?.tupleOf != null) && parts.length === 1) { if (cur.arrayOf != null) this.memo.set('c|' + k, true); cur = EXTERNAL; }
            // a function of a package outside the repository returns a value of a type declared outside
            // it, and such a type has no member declared here (Go) — unless the package is generic over
            // its caller's types (`slices.Max(xs)`), whose result is the caller's own
            // …or its file gives it type arguments somewhere (`mapset.Set[*Node]`): then the value's own
            // members are still that package's, and what they hand back is not read
            if (!s && r?.external && dot > 0 && this.specs[this.t.file(fileId)?.lang]?.closedTypes && !this.#genericPackage(fileId, callee.slice(0, dot), srcId)) {
                cur = generic ? EXTERNAL_OPEN : EXTERNAL;
            }
        } else if (head.name.startsWith('cb:')) {
            cur = this.#callbackParam(head.name, fileId, srcId, head.elem);
        } else if (head.name.startsWith('arg:')) {
            cur = this.#argumentParam(head.name, fileId, srcId, head.elem);
        } else if (!head.elem) {
            // same-file qualified name first (this.x → Class#x uses the class qname)
            const q = this.#localType(head.name, srcId)
                ?? (this.t.byQname.get(head.name) ?? []).map(id => this.t.sym(id)).find(s => s.fileId === fileId && TYPE_KINDS.has(s.kind));
            const qt = q ? undefined : this.#qualifiedType(head.name, fileId) ?? this.#nestedType(head.name, fileId);
            cur = q ?? (qt !== undefined ? (qt === EXTERNAL && head.name.endsWith('<>') ? EXTERNAL_OPEN : qt) : this.#typeOf(head.name.split('.').pop(), fileId));
            if (!cur && !head.name.includes('.')) {
                // a capitalised root can be a value rather than a type: `export const NestFactory =
                // new NestFactoryStatic()` makes `NestFactory.create()` a member of NestFactoryStatic
                const r = this.#resolveName(head.name, 'value', fileId, srcId);
                const v = r?.id != null ? this.t.sym(r.id) : null;
                if (v && VALUE_TYPED_KINDS.has(v.kind) && v.type && v.type !== head.name) cur = this.#typeOf(v.type, v.fileId);
            }
            if (!cur && head.name.includes('.')) {
                // enclosing class that is not a symbol itself (e.g. JS prototype owner)
                cur = { id: null, name: head.name.split('.').pop(), fileId };
            }
        }
        let derefs = 0;
        for (let i = from; i < parts.length && cur && cur !== EXTERNAL; i++) {
            // a member of a generic type of another package: what it hands back is not read here
            if (cur === EXTERNAL_OPEN) { cur = null; break; }
            let { name, elem } = parts[i];
            if (!name) { cur = elem ? this.#elementOf(cur, elem) : cur; continue; } // `T#[]`: an element of T itself
            // `T#|a,b`: T as an object literal with the keys a and b has it (the alternative of a union)
            if (name.startsWith('|')) { if (cur.id != null) cur = this.#narrowUnion(cur, name.slice(1).split(',')) ?? cur; continue; }
            // `T#<A,B>`: T with the type arguments its value was declared with (`w: &Wrapper<Item>`)
            if (name.startsWith('<')) { if (cur.id != null && !elem) cur = { ...cur, targs: splitTopLevel(name.slice(1, -1)).map(a => (a === '_' ? NO_TYPE : lazy(() => this.#typeIn(a, fileId)))) }; continue; }
            // `T#()`: a value of a type declared as a function (`type Factory func(…) (Matcher, error)`), called
            if (name === '()') { cur = cur.id != null ? this.#funcValueResult(this.t.sym(cur.id), elem) : null; continue; }
            // `m()`: a step that is called (marked where the language tells a method from a field of
            // the same name: see `memberRef` in extract.mjs); no parentheses, a member read
            const called = name.endsWith('()');
            if (called) name = name.slice(0, -2);
            // `~m`: member m of the type if it has one, else the same value (`x.clone()`, `opt.unwrap()`)
            if (name.startsWith('~')) {
                const real = name.slice(1);
                const own = cur.arrayOf == null && cur.mapOf == null && cur.tupleOf == null ? this.membersOf(asType(cur), real) : [];
                if (!own.length) { cur = elem ? this.#elementOf(cur, elem) : cur; continue; }
                parts[i] = { name: real, elem };
                i--;
                continue;
            }
            if (cur.tupleOf != null) {
                const el = /^\d+$/.test(name) ? cur.tupleOf[Number(name)] : null;
                cur = el && el !== '?' ? this.#typeOf(el, cur.fileId, elem) : EXTERNAL;
                continue;
            }
            if (cur.arrayOf != null) {
                // `list.get(0)` / `xs.first()` reach the element; other members are the language's
                cur = spec?.elementMethods?.has(name) ? this.#typeOf(cur.arrayOf, cur.fileId, elem) : EXTERNAL;
                continue;
            }
            if (cur.mapOf != null) {
                // `m.get(k)` reaches a value, `m.values()` the collection of values
                cur = spec?.mapMethods?.has(name) ? this.#typeOf(cur.mapOf, cur.fileId, elem)
                    : spec?.mapValueMethods?.has(name) ? this.#typeOf(cur.mapOf + '[]', cur.fileId, elem) : EXTERNAL;
                continue;
            }
            let mem = this.membersOf(asType(cur), name);
            // Rust: `x.m()` calls a method, never a field `m` (a builder's field and its setter share a name)
            if (called && spec?.methodCallSteps) mem = mem.filter(id => CALLABLE_KINDS.has(this.t.sym(id)?.kind));
            // Java: a field and a method may share a name; the step says which one it reads
            else if (mem.length > 1 && spec?.distinctOverloads) {
                const same = mem.filter(id => CALLABLE_KINDS.has(this.t.sym(id)?.kind) === called);
                if (same.length) mem = same;
            }
            if (!mem.length && cur.id != null && spec?.valueTypeArguments && derefs < 4) {
                // Rust: a member the type has not is one of what it dereferences to (`impl Deref for Guard<'_, T> { type Target = T; }`)
                const target = this.#derefTarget(cur);
                if (target && target !== EXTERNAL && target !== EXTERNAL_OPEN && (target.id != null || target.allOf)) { cur = target; derefs++; i--; continue; }
            }
            if (!mem.length && cur.id != null && spec?.qualifiedTypes) {
                // Go: an embedded field is named after its type (`m.MatchRegexp` in a struct embedding MatchRegexp)
                const os = this.t.sym(cur.id);
                const emb = (os?.declaredBases ?? os?.bases ?? []).find(b => b === name || b.endsWith('.' + name));
                const et = emb ? this.resolveTypeName(emb, os.fileId) : null;
                if (et) { cur = elem ? this.#elementOf(et, elem) : et; continue; }
            }
            if (!mem.length && cur.id != null) {
                // a class that is a collection (`class Registry extends Map<string, Module>`): `get` & co.
                const ct = this.t.sym(cur.id)?.type;
                const c = ct && !ct.startsWith('|') ? this.#typeOf(ct, cur.fileId) : null;
                if (c && (c.arrayOf != null || c.mapOf != null)) { cur = c; i--; continue; }
            }
            if (resultAt(i + 1) >= 0 && !elem) {
                const m = mem.map(id => this.t.sym(id)).find(x => x && CALLABLE_KINDS.has(x.kind));
                cur = m ? this.#resultOf(m, resultAt(i + 1), parts[i + 1].elem) : !mem.length && this.#embedsOutside(cur) === true ? EXTERNAL : null;
                i++;
                continue;
            }
            let next = null;
            for (const id of mem) {
                const m = this.t.sym(id);
                // a nested type reached through its outer one (`Token.TokenType.valueOf(…)`)
                if (TYPE_KINDS.has(m.kind) && !elem) { next = { id: m.id, name: m.name, fileId: m.fileId }; break; }
                // typed by a type parameter of its class (`appOptions: TOptions`): what the receiver's class passes for it, else its bound
                if (m.type && cur.id != null) { next = this.#typeParameter(m.type, m, cur, elem); if (next) break; }
                // …or written with the parameters of its type, for a value whose type arguments are known (Rust: `inner: T`,
                // `fn lock(&self) -> Guard<'_, T>` on a `Mutex<Waitlist>`)
                // (a member declared in the type or in an `impl` of it: an `impl` names the parameters as the type does, by convention)
                const written = m.type && spec?.valueTypeArguments && cur.id != null && (m.parentId === cur.id || m.owner === cur.name) ? this.#declaredTypeText(m) : null;
                const scope = written ? this.#scopeOf(cur, m) : null;
                if (written && cur.targs && this.#namesArgument(written, scope)) { next = this.#typeIn(written, m.fileId, scope, elem); if (next) break; }
                if (m.type) {
                    next = this.#typeOf(m.type, m.fileId, elem);
                    // (the arguments its own type is written with go with it: `w: Wrapper<Item>`)
                    if (written && next?.id != null && !elem) next = this.#withArguments(next, written, m.fileId, scope);
                    // …and fields written in place beside it (`defaults: Omit<Defaults, 'headers'> & { headers: … }`): those
                    // first, and alone where the type named beside them is not one of the repository (`IncomingMessage &
                    // { cleanup(): void }`, `{ key: string } & T`). A callable's own are its parameters': not these.
                    if (!elem && !CALLABLE_KINDS.has(m.kind) && this.#holdsFields(m.id)) {
                        const own = { id: m.id, name: m.name, fileId: m.fileId };
                        next = next && next !== EXTERNAL && next !== EXTERNAL_OPEN && (next.id != null || next.allOf)
                            ? { id: null, name: m.type, fileId: m.fileId, allOf: next.allOf ?? [next], first: own } : own;
                    }
                    if (next) break;
                }
            }
            // a field that holds a function (`New func() Module`, Go): like a method, it stands for what calling it gives
            if (!next) for (const id of mem) { next = this.#funcValueResult(this.t.sym(id), elem); if (next) break; }
            if (!next && !elem) {
                // a member typed in place (`context: { settings: Settings }`): its fields are declared under it
                const inline = mem.map(id => this.t.sym(id)).find(m => m && !m.type && this.#holdsFields(m.id));
                if (inline) next = { id: inline.id, name: inline.name, fileId: inline.fileId };
            }
            if (!next) {
                // inferred field types (self.x = X() / this.x = new X() / this.x = param), also inherited
                let owner = cur;
                for (let d = 0; owner && !next && d < 5; d++) {
                    const ft = this.t.fieldTypes.get(owner.qname ?? owner.name)?.get(name);
                    if (ft) { next = this.#typeOf(ft, owner.fileId ?? fileId, elem); break; }
                    const os = owner.id != null ? this.t.sym(owner.id) : null;
                    const base = os?.bases?.[0];
                    owner = base ? this.resolveTypeName(base, os.fileId) : null;
                }
            }
            // no such member in the repository, on a type that embeds one from outside it: the member is
            // the embedded type's (`rw.Header()` on a struct embedding http.ResponseWriter)
            if (!next && !mem.length && this.#embedsOutside(cur) === true) next = EXTERNAL;
            cur = next;
        }
        // (Rust: the members of what the type dereferences to are its own too, after the ones it declares)
        if (cur && cur !== EXTERNAL && cur !== EXTERNAL_OPEN && cur.id != null && spec?.valueTypeArguments) cur = this.#derefView(cur);
        const res = cur === EXTERNAL_OPEN ? cur : cur === EXTERNAL || cur?.arrayOf != null || cur?.mapOf != null || cur?.tupleOf != null ? EXTERNAL : cur ? asType(cur) : null;
        if (cur?.arrayOf != null) this.memo.set('c|' + k, true); // a sequence: see #foreignMembers
        this.memo.set(k, res);
        return res;
    }

    /** The type a field or a function is declared with, as written in its signature (type arguments included). */
    #declaredTypeText(m) {
        const sig = this.sigOf?.(m.id);
        if (!sig) return null;
        if (CALLABLE_KINDS.has(m.kind)) return rustResultText(sig, m.name);
        const c = sig.indexOf(':');
        return c >= 0 ? sig.slice(c + 1).trim() : null;
    }

    /**
     * `type` with the arguments `text` writes for it (`Wrapper<Item>`: Item), each read when asked
     * for, in the file `fileId` where it is written and with the type parameters in `scope` there.
     */
    #withArguments(type, text, fileId, scope = null) {
        const args = type?.id != null && text ? typeArgumentsOf(text, type.name) : null;
        return args ? { ...type, targs: args.map(a => (a === '_' ? NO_TYPE : lazy(() => this.#typeIn(a, fileId, scope)))) } : type;
    }

    #rustParams(sym) {
        const k = 'rtp|' + sym.id;
        let params = this.memo.get(k);
        if (params === undefined) { params = rustTypeParams(this.sigOf?.(sym.id), sym.name); this.memo.set(k, params); }
        return params;
    }

    /**
     * The type parameters in scope in a member `m` of the type of `cur`: name → the argument the
     * value `cur` has for it, read when asked for (null where it has none). The parameters `m`
     * declares itself are in it with no argument: nothing here says what they are.
     */
    #scopeOf(cur, m = null) {
        const owner = cur?.id != null ? this.t.sym(cur.id) : null;
        const scope = new Map();
        // a member of an `impl` block: the block names the parameters itself (`impl<B, A> Pair<B, A>`), and where it is
        // written for some arguments only (`impl<T> Wrapper<Wrapper<T>>`) its own parameters are not the type's
        const written = owner && m?.implOf ? typeArgumentsOf(m.implOf, owner.name) : null;
        if (written) {
            written.forEach((a, i) => { if (/^[A-Za-z_]\w*$/.test(a)) scope.set(a, cur.targs?.[i] ?? NO_TYPE); });
            for (const a of written) if (!/^[A-Za-z_]\w*$/.test(a)) for (const w of a.match(/[A-Za-z_]\w*/g) ?? []) if (/^[A-Z]\w?$/.test(w) || !scope.has(w)) scope.set(w, NO_TYPE);
        } else if (owner && !m?.implOf) this.#rustParams(owner).forEach((p, i) => { if (p) scope.set(p, cur.targs?.[i] ?? NO_TYPE); });
        if (m && CALLABLE_KINDS.has(m.kind)) for (const p of ownTypeParams(this.sigOf?.(m.id), m.name)) scope.set(p, NO_TYPE);
        return scope;
    }

    /**
     * The type a text names in the file where it is written, type arguments included (Rust:
     * `Guard<'_, T>`, `Option<&T>`, `mio::Receiver`), with the type parameters in `scope` standing
     * for what the scope says. null when unknown.
     */
    #typeIn(text, fileId, scope = null, elem = 0) {
        const spec = this.specs[this.t.file(fileId)?.lang];
        // (lifetimes apart: `Guard<'_, T>` is a Guard of T)
        const written = String(text ?? '').replace(/'\w+\s*,\s*/g, '').replace(/'\w+\s*/g, '').trim();
        if (!written || written === '_') return null;
        const m = /^(?:&\s*(?:mut\s+)?|dyn\s+|impl\s+)*((?:\w+\s*::\s*)*)([A-Za-z_]\w*)\s*(?:<|$)/.exec(written);
        let named = null;
        if (m?.[1] && !elem) {
            // named by a path (`mio_pipe::Receiver`): the type that path leads to, one of another crate when it leads nowhere here
            const r = this.modules ? this.#rustPath(m[2], 'type', m[1].split('::').map(x => x.trim()).filter(Boolean).join('.'), fileId) : null;
            const sym = r?.id != null ? this.t.sym(r.id) : null;
            if (!sym || !TYPE_KINDS.has(sym.kind)) return EXTERNAL;
            named = { id: sym.id, name: sym.name, fileId: sym.fileId };
        } else if (m && !elem && !scope?.has(m[2]) && (spec?.transparentTypes?.has(m[2]) || spec?.elementTypes?.has(m[2]) || spec?.mapTypes?.has(m[2]))) {
            // a type of the repository named like a wrapper or a collection of the language (tokio's own `Mutex`,
            // `LinkedList`), where the file means that one: it declares it, or imports it from outside the standard library
            const t = this.#typeOf(m[2], fileId);
            const imp = t?.id != null && t.fileId !== fileId ? this.#importFor(fileId, m[2]) : null;
            if (t?.id != null && (t.fileId === fileId || (imp && !/^(?:std|core|alloc)(?:::|$)/.test(imp.source ?? '')))) named = t;
        }
        if (named) return this.#withArguments(named, written, fileId, scope);
        const n = normalizeType(written, spec);
        if (!n) return null;
        // a type parameter, maybe in a collection (`T`, `Vec<T>` as `T[]`): what the scope has for it
        const base = /^([A-Za-z_]\w*)((?:\[\])*)$/.exec(n);
        if (base && scope?.has(base[1])) {
            const t = scope.get(base[1])();
            if (!t || t === EXTERNAL || t === EXTERNAL_OPEN) return t ?? null;
            const depth = elem - base[2].length / 2;
            if (depth === 0) return t;
            if (depth > 0) return this.#elementOf(t, depth);
            return t.name && t.id != null ? { arrayOf: t.name + '[]'.repeat(-depth - 1), fileId: t.fileId } : null;
        }
        const type = this.#typeOf(n, fileId, elem);
        return type?.id != null && !elem ? this.#withArguments(type, written, fileId, scope) : type;
    }

    /** Whether a written type names one of the type parameters `scope` has an argument for. */
    #namesArgument(text, scope) {
        for (const w of text.match(/(?<![\w:$.'])[A-Za-z_]\w*(?![\w$]|\s*::)/g) ?? []) if (scope.has(w) && scope.get(w) !== NO_TYPE) return true;
        return false;
    }

    /**
     * Rust: the type whose members a value of `cur` has after its own: what it dereferences to
     * (`impl Deref for Guard<'_, T> { type Target = T; }`), or what it is another name of (`type
     * WaitList = LinkedList<Waiter>;`). null when there is none.
     */
    #derefTarget(cur) {
        if (cur?.id == null) return null;
        const sym = this.t.sym(cur.id);
        const alias = sym?.kind === 'type' && sym.parentId == null && !sym.owner ? sym : null;
        // (the `Target` of its `impl Deref`: the one written beside the `deref` method, not another trait's)
        const own = (x) => x && (x.parentId === cur.id || x.owner === cur.name);
        const derefs = alias ? [] : this.membersOf(asType(cur), 'deref').map(id => this.t.sym(id)).filter(x => own(x) && CALLABLE_KINDS.has(x.kind) && (x.bases ?? []).includes('Deref'));
        const target = alias ?? (derefs.length ? this.membersOf(asType(cur), 'Target').map(id => this.t.sym(id)).filter(x => own(x) && x.kind === 'type')
            .map(x => ({ x, d: Math.min(...derefs.filter(f => f.fileId === x.fileId).map(f => Math.abs(f.startLine - x.startLine))) }))
            .filter(c => c.d <= 12).sort((a, b) => a.d - b.d)[0]?.x : null);
        const text = target ? /=\s*([^;]+)/.exec(this.sigOf?.(target.id) ?? '')?.[1]?.trim() : null;
        if (!text) return null;
        const t = this.#typeIn(text, target.fileId, this.#scopeOf(cur, alias ? null : derefs.find(f => f.fileId === target.fileId) ?? null));
        return t && t.id === cur.id ? null : t;
    }

    /** `cur`, and after its own members those of what it dereferences to. */
    #derefView(cur) {
        const seen = new Set([cur.id]), targets = [];
        for (let t = this.#derefTarget(cur), g = 0; t && t !== EXTERNAL && t !== EXTERNAL_OPEN && g < 4; t = this.#derefTarget(t), g++) {
            if (t.allOf) { targets.push(...t.allOf); break; }
            if (t.id == null || seen.has(t.id)) break;
            seen.add(t.id);
            targets.push(asType(t));
        }
        return targets.length ? { id: null, name: cur.name, fileId: cur.fileId, allOf: targets, first: asType(cur) } : cur;
    }

    /** The type of value `idx` of those a call of `sym` yields, from its signature; null when unread. */
    #resultOf(sym, idx, elem = 0) {
        if (!CALLABLE_KINDS.has(sym.kind) || !this.sigOf) return null;
        const spec = this.specs[this.t.file(sym.fileId)?.lang];
        const text = spec?.resultTypes?.(this.sigOf(sym.id), sym.name)?.[idx];
        const type = text ? normalizeType(text, spec) : null;
        return type ? this.#typeOf(type, sym.fileId, elem) : null;
    }

    /** What calling a value gives, for a symbol whose signature is a function type (see spec.funcValueResults). */
    #funcValueResult(sym, elem = 0) {
        if (!sym || !this.sigOf || CALLABLE_KINDS.has(sym.kind)) return null;
        const spec = this.specs[this.t.file(sym.fileId)?.lang];
        const text = spec?.funcValueResults?.(this.sigOf(sym.id), sym.name)?.[0];
        const type = text ? normalizeType(text, spec) : null;
        return type ? this.#typeOf(type, sym.fileId, elem) : null;
    }

    /** Is `alias` (an import's local name in the file) a package generic over its caller's types? */
    #genericPackage(fileId, alias, srcId) {
        const re = this.specs[this.t.file(fileId)?.lang]?.genericPackages;
        const imp = re ? this.#importFor(fileId, alias.split('.')[0], srcId) : null;
        return !!imp && re.test(imp.source);
    }

    /**
     * Where types are closed (Go), does a repository type take members from outside the repository?
     * True when it embeds, directly or through the repository types it embeds, a type of a package
     * that is not in the repository (or is an alias of one, or declared over one); false when every
     * embedded type is the repository's; null when one of them cannot be placed, which proves nothing.
     */
    #embedsOutside(type, depth = 0, seen = new Set()) {
        const s = type?.id != null ? this.t.sym(type.id) : null;
        const spec = s ? this.specs[this.t.file(s.fileId)?.lang] : null;
        if (!spec?.closedTypes) return false;
        if (depth > 6) return null;
        if (seen.has(s.id)) return false;
        seen.add(s.id);
        let outside = false;
        if (s.kind === 'type' && s.type && !/(\[\]|\{\})$/.test(s.type) && !s.type.startsWith('|')) {
            const q = this.typeFromString(s.type, s.fileId);
            if (q === EXTERNAL) outside = !spec.isPrimitiveType?.(s.type);
            else if (q?.id != null && q.id !== s.id) { const r = this.#embedsOutside(q, depth + 1, seen); if (r === null) return null; outside ||= r; }
        }
        for (const b of s.declaredBases ?? s.bases ?? []) {
            if (s.structural?.has(b)) continue;
            if (this.#qualifiedType(b, s.fileId) === EXTERNAL || spec.isPrimitiveType?.(b)) { outside = true; continue; }
            const bt = this.resolveTypeName(b, s.fileId);
            if (!bt) return null;
            if (bt.id === s.id) continue;
            const r = this.#embedsOutside(bt, depth + 1, seen);
            if (r === null) return null;
            outside ||= r;
        }
        return outside;
    }

    /** Does a definition hold fields of its own (those of a type written in place)? */
    #holdsFields(id) {
        for (const ids of this.t.byParent.get(id)?.values() ?? []) for (const c of ids) { const k = this.t.sym(c)?.kind; if (k === 'field' || k === 'property') return true; }
        return false;
    }

    /** The callable a `cb:` / `arg:` type names (`name`, `@module.name`, `<type>::name`, see extract.mjs). */
    #calleeNamed(target, fileId, srcId) {
        let callee = null;
        const sep = target.lastIndexOf('::');
        if (sep > 0) {
            // a method of a typed receiver (`this`, a field, a local)
            const type = this.resolveRecvType(target.slice(0, sep).replace(/~/g, '#'), fileId, srcId);
            if (type && type !== EXTERNAL) callee = this.membersOf(type, target.slice(sep + 2)).map(id => this.t.sym(id)).find(s => s && CALLABLE_KINDS.has(s.kind)) ?? null;
        } else {
            // `@helpers.create`: a function reached through a module, namespace or class; else a name in scope
            const dot = target.lastIndexOf('.');
            const r = target.startsWith('@') && dot > 0 ? this.#resolveMember(target.slice(dot + 1), 'call', target.slice(1, dot), null, fileId, srcId)
                : this.#resolveName(target, 'call', fileId, srcId);
            callee = r?.id != null ? this.t.sym(r.id) : null;
        }
        return callee && CALLABLE_KINDS.has(callee.kind) ? callee : null;
    }

    /** Type of a callback parameter (`cb:i:j:callee`, see extract.mjs) from the callee's signature. */
    #callbackParam(desc, fileId, srcId, elem) {
        const m = /^cb:(\d+):(\d+):(.+)$/.exec(desc);
        if (!m || !this.sigOf) return null;
        const callee = this.#calleeNamed(m[3], fileId, srcId);
        if (!callee) return null;
        const text = callbackParamTypeText(this.sigOf(callee.id), callee.name, Number(m[1]), Number(m[2]));
        const spec = this.specs[this.t.file(callee.fileId)?.lang];
        const t = text && spec ? normalizeType(text, spec) : null;
        return t ? this.typeFromString(t, callee.fileId, elem) : null;
    }

    /**
     * A member's type written as a type parameter of the class that declares it (`class Context<TOptions
     * extends Base> { appOptions: TOptions }`), for a value of the type `recv`: the argument the
     * class of `recv` passes for it (`class App extends Context<AppOptions>`), or the parameter's
     * bound or default. null when the type is not such a parameter.
     */
    #typeParameter(text, member, recv, elem = 0) {
        const spec = this.specs[this.t.file(member.fileId)?.lang];
        if (!spec?.typeArguments || !this.sigOf || !/^[A-Z][\w$]*$/.test(text) || member.parentId == null) return null;
        // a member of a callable is its parameter: the class is the callable's
        let owner = this.t.sym(member.parentId);
        // (a callable that declares a parameter of that name itself means its own, and a static one sees none of the class's)
        const fn = CALLABLE_KINDS.has(member.kind) ? member : owner && CALLABLE_KINDS.has(owner.kind) ? owner : null;
        if (fn && (fn.isStatic || ownTypeParams(this.sigOf(fn.id), fn.name).includes(text))) return null;
        if (owner && CALLABLE_KINDS.has(owner.kind) && owner.parentId != null) owner = this.t.sym(owner.parentId);
        if (!owner || !TYPE_KINDS.has(owner.kind)) return null;
        const params = this.#typeParams(owner);
        const idx = params.findIndex(p => p.name === text);
        if (idx < 0) return null;
        const from = recv?.id != null && recv.id !== owner.id ? this.t.sym(recv.id) : null;
        const arg = from ? this.#typeArgument(from, owner, idx, 0) : null;
        if (arg) return elem ? this.#elementOf(arg, elem) : arg;
        const bound = params[idx].bound ? normalizeType(params[idx].bound, spec) : null;
        return bound && bound !== text ? this.#typeOf(bound, owner.fileId, elem) : null;
    }

    #typeParams(sym) {
        const k = 'tp|' + sym.id;
        let v = this.memo.get(k);
        if (v === undefined) { v = declaredTypeParams(this.sigOf(sym.id), sym.name); this.memo.set(k, v); }
        return v;
    }

    /** The type `from` (a class or interface) gives the `idx`-th type parameter of `owner`, up its bases; null when none is written. */
    #typeArgument(from, owner, idx, depth) {
        if (depth > 5 || !from) return null;
        const spec = this.specs[this.t.file(from.fileId)?.lang];
        const args = heritageArguments(this.sigOf(from.id), from.name);
        const own = this.#typeParams(from);
        for (const base of from.declaredBases ?? from.bases ?? []) {
            const name = String(base).split('.').pop();
            const b = this.resolveTypeName(name, from.fileId);
            if (!b || b.id == null || b.id === from.id) continue;
            // the position in this base's own parameters that reaches `owner`'s: itself, or what the base passes up
            let at = b.id === owner.id ? idx : -1;
            if (at < 0) {
                const up = this.#typeArgumentPath(this.t.sym(b.id), owner, idx, depth + 1);
                if (up?.type) return up.type;
                at = up?.param ?? -1;
            }
            const text = at >= 0 ? args.get(name)?.[at] : null;
            if (!text) continue;
            const n = normalizeType(text, spec);
            if (!n || own.some(p => new RegExp('(?:^|[^\\w$])' + escapeRegExp(p.name) + '(?![\\w$])').test(text))) continue; // made of a parameter of its own (`Base<T>`, `Base<T[]>`): not a type yet
            const t = this.#typeOf(n, from.fileId);
            if (t && t !== EXTERNAL && t !== EXTERNAL_OPEN) return t;
        }
        return null;
    }

    /** As #typeArgument, from a class that may only pass one of its own parameters up: `{ type }` or `{ param: index }`. */
    #typeArgumentPath(from, owner, idx, depth) {
        if (depth > 5 || !from) return null;
        const t = this.#typeArgument(from, owner, idx, depth);
        if (t) return { type: t };
        const args = heritageArguments(this.sigOf(from.id), from.name);
        const own = this.#typeParams(from);
        for (const base of from.declaredBases ?? from.bases ?? []) {
            const name = String(base).split('.').pop();
            const b = this.resolveTypeName(name, from.fileId);
            if (!b || b.id == null || b.id === from.id) continue;
            const at = b.id === owner.id ? idx : this.#typeArgumentPath(this.t.sym(b.id), owner, idx, depth + 1)?.param ?? -1;
            const text = at >= 0 ? args.get(name)?.[at] : null;
            const k = text ? own.findIndex(p => p.name === text.trim()) : -1;
            if (k >= 0) return { param: k };
        }
        return null;
    }

    /**
     * Type of a parameter (`arg:i:callee`, see extract.mjs) from the callee's signature: what an
     * object literal passed there is written against. An intersection is every type it names.
     */
    #argumentParam(desc, fileId, srcId, elem) {
        const m = /^arg:(\d+):(.+)$/.exec(desc);
        if (!m || !this.sigOf) return null;
        const callee = this.#calleeNamed(m[2], fileId, srcId);
        const spec = callee ? this.specs[this.t.file(callee.fileId)?.lang] : null;
        const p = spec ? paramTypeTexts(this.sigOf(callee.id), callee.name, Number(m[1])) : null;
        if (!p) return null;
        // a type written in place (`({ a, b }: { a: A; b: B }) => …`, `options: { strict: boolean }`): its
        // fields are declared under the callable, or under the parameter where it has a name
        if (p.types.length === 1 && p.types[0].startsWith('{') && !p.rest && !elem) {
            const named = p.name ? this.t.childrenNamed(callee.id, p.name).map(id => this.t.sym(id)).find(s => s && this.#holdsFields(s.id)) : null;
            const holder = named ?? (this.#holdsFields(callee.id) ? callee : null);
            return holder ? { id: holder.id, name: holder.name, fileId: holder.fileId } : null;
        }
        const types = [];
        // `new FileValidator({…})`: the class named, for a parameter typed by a type parameter of the class that declares the callee
        const named = /^(.+)::[\w$]+$/.exec(m[2])?.[1];
        const recv = named && spec.typeArguments ? this.resolveTypeName(named.split('.').pop(), fileId) : null;
        for (const text of p.types) {
            const n = normalizeType(text, spec);
            const tp = n && spec.typeArguments ? this.#typeParameter(n, callee, recv, elem + (p.rest ? 1 : 0)) : null;
            const t = tp ?? (n ? this.typeFromString(n, callee.fileId, elem + (p.rest ? 1 : 0)) : null);
            if (t && t !== EXTERNAL && t.allOf) types.push(...t.allOf); // an intersection: each of its types
            else if (t && t !== EXTERNAL && t.id != null) types.push(t);
        }
        return types.length > 1 ? { id: null, name: p.types.join('&'), fileId: callee.fileId, allOf: types } : types[0] ?? null;
    }

    // ── import helpers ───────────────────────────────────────────────────────────

    #importFor(fileId, local, srcId) {
        for (const imp of this.t.imports.get(fileId) ?? []) if (imp.local === local && this.#importVisible(fileId, imp, srcId)) return imp;
        return null;
    }

    /**
     * Python: an import statement inside a function binds its names in that function only (a test
     * that does `from blueprintapp import app` leaves the `app` fixture of the others alone).
     * `srcId` is the definition that holds the use; without one every import is visible.
     */
    #importVisible(fileId, imp, srcId) {
        if (srcId === undefined || imp.line == null || this.t.file(fileId)?.lang !== 'python') return true;
        const k = 'iv|' + fileId + '|' + imp.line;
        let scope = this.memo.get(k);
        if (scope === undefined) {
            scope = null;
            for (const id of this.t.fileSyms.get(fileId) ?? []) {
                const s = this.t.sym(id);
                if (s && CALLABLE_KINDS.has(s.kind) && s.startLine < imp.line && imp.line <= s.endLine && (scope == null || s.startLine >= this.t.sym(scope).startLine)) scope = id;
            }
            this.memo.set(k, scope);
        }
        if (scope == null) return true;
        for (let s = srcId != null ? this.t.sym(srcId) : null, g = 0; s && g < 32; s = s.parentId != null ? this.t.sym(s.parentId) : null, g++) if (s.id === scope) return true;
        return false;
    }

    /**
     * The module file an imported Python name stands for, when that name is a module: `import a.b as x`,
     * `from pkg import sub` (a submodule), or a name the imported module itself imports as a module —
     * `from sqlglot import exp`, where sqlglot/__init__.py does `from sqlglot import expressions as exp`.
     */
    #moduleFileOf(fileId, local, depth = 0) {
        if (depth > 4 || local == null) return null;
        const imp = this.#importFor(fileId, local);
        if (!imp) return null;
        if (imp.imported === '*' && !imp.wildcard) return imp.targetFileId ?? null;
        const n = imp.imported && imp.imported !== '*' && imp.imported !== 'default' ? imp.imported : null;
        if (!n) return null;
        if (imp.targetDir) {
            const sub = `${imp.targetDir}/${n.replace(/\./g, '/')}`;
            const f = this.t.fileByPath.get(sub + '.py') ?? this.t.fileByPath.get(sub + '/__init__.py');
            if (f) return f.id;
        }
        if (imp.targetFileId != null && imp.targetFileId !== fileId) return this.#moduleFileOf(imp.targetFileId, n, depth + 1);
        return null;
    }

    /** Top-level symbols named `name` exported by a module file, following re-exports. */
    exportedFrom(targetFileId, name, depth = 0, seen = new Set()) {
        if (targetFileId == null || depth > 6 || seen.has(targetFileId)) return [];
        seen.add(targetFileId);
        const out = [];
        // a Rust or Go method (declared in an `impl` block or with a receiver) is no item of its module
        const lang = this.t.file(targetFileId)?.lang, typedOwners = lang === 'rust' || lang === 'go';
        for (const id of this.t.symsNamed(targetFileId, name)) {
            const s = this.t.sym(id);
            if (s.parentId == null && !(typedOwners && s.owner && (MEMBER_KINDS.has(s.kind) || s.kind === 'type'))) out.push(id);
        }
        if (out.length) return out;
        // in Python a later import rebinds the name (`from a import *` then `from b import *`)
        const imports = this.t.imports.get(targetFileId) ?? [];
        for (const imp of this.t.file(targetFileId)?.lang === 'python' ? [...imports].reverse() : imports) {
            // `export { X } from './x'`, `export * from './x'`, Python `from .x import X` in __init__
            const passes = imp.reexport === name || imp.reexport === '*' || imp.local === name || (imp.wildcard && imp.imported === '*');
            if (!passes || imp.targetFileId == null) continue;
            const inner = imp.reexport === name && imp.imported && imp.imported !== '*' ? imp.imported : (imp.local === name && imp.imported && imp.imported !== '*' ? imp.imported : name);
            // `export { default as X } from './x'`: x's default export, whatever it is called there
            const r = inner === 'default' && name !== 'default' ? this.#defaultExport(imp.targetFileId, name) : this.exportedFrom(imp.targetFileId, inner, depth + 1, seen);
            if (r.length) return r;
        }
        return out;
    }

    /** The module a Python package or module file exposes as `seg`: a submodule file, or a module it imports. */
    #submodule(fileId, seg, fromFileId, path) {
        const f = this.t.file(fileId);
        if (f?.path.endsWith('/__init__.py')) {
            const dir = f.path.slice(0, -'/__init__.py'.length);
            const sub = this.t.fileByPath.get(`${dir}/${seg}.py`) ?? this.t.fileByPath.get(`${dir}/${seg}/__init__.py`);
            // `pkg.sub` is an attribute of the package once something has imported `pkg.sub`: the
            // package itself (`from .sub import x`, `from . import sub`), the file that names it
            // (`import pkg.sub`), or any other module (`requests.adapters` after `import requests`,
            // because `requests.sessions` imports it: a type checker rejects that, Python runs it).
            // A submodule nobody imports is an AttributeError.
            if (sub && (fromFileId == null || this.t.importersOf(sub.id).size
                || (this.t.imports.get(fromFileId) ?? []).some(i => i.imported === '*' && !i.wildcard && (i.local === path || i.local?.startsWith(path + '.'))))) return sub.id;
        }
        return this.#moduleFileOf(fileId, seg);
    }

    /** Whether a module binds `name` through an import of a module outside the repository, following re-exports. */
    // `seen`: the smallest depth each (file, name) was asked at in this question. Asked again only from
    // nearer (where the depth limit cuts less), so files that `export *` from each other many times
    // over cost at most seven visits each instead of an exponential walk
    #reexportsExternal(targetFileId, name, depth = 0, seen = new Map()) {
        if (targetFileId == null || depth > 6) return false;
        const key = `${targetFileId}\0${name}`;
        if (seen.has(key) && seen.get(key) <= depth) return false;
        seen.set(key, depth);
        for (const imp of this.t.imports.get(targetFileId) ?? []) {
            // `export * from './icons'` where ./icons re-exports `name` from a package
            if (imp.reexport === '*' && imp.targetFileId != null && imp.local == null) {
                if (this.#reexportsExternal(imp.targetFileId, name, depth + 1, seen)) return true;
                continue;
            }
            if (imp.wildcard || !(imp.local === name || imp.reexport === name)) continue;
            if (imp.targetFileId == null && !imp.targetDir) return true;
            const inner = imp.imported && imp.imported !== '*' && imp.imported !== 'default' ? imp.imported : name;
            if (imp.targetFileId != null && !this.exportedFrom(imp.targetFileId, inner).length) return this.#reexportsExternal(imp.targetFileId, inner, depth + 1, seen);
        }
        return false;
    }

    #symbolsInDir(dir, name, fileId) {
        const out = [];
        // a file joining or leaving the directory changes the answer only through a definition of that
        // name: that is the question recorded, also when the directory holds no file yet
        this.t.note('N', name);
        for (const fid of this.t.dirFiles.get(dir) ?? []) {
            for (const id of this.t.symsNamed(fid, name)) {
                const s = this.t.sym(id);
                if ((s.parentId == null) && !(s.kind === 'method' && s.owner)) out.push(id);
            }
        }
        return out;
    }

    /**
     * `import java.io.UncheckedIOException;`: a single-type import (Java, Kotlin, Scala) from a
     * package no file of the repository is in, nor an enclosing one — the type is the library's,
     * not a same-name class of the repository.
     */
    #importsLibraryType(file, imp) {
        if (!SINGLE_TYPE_IMPORTS.has(file.lang) || imp.wildcard || !imp.imported || imp.imported === '*' || !imp.source) return false;
        const segs = imp.source.split('.');
        this.t.note('G', 'packages'); // the answer depends on which packages the repository has
        for (let n = segs.length; n > 0; n--) if (this.t.packageFiles.has(segs.slice(0, n).join('.'))) return false;
        // nor a package that encloses some of the repository's (`import org.acme.X` with `org.acme.core` here)
        if (this.pkgPrefixes?.epoch !== this.t.pkgEpoch) {
            const set = new Set();
            for (const p of this.t.packageFiles.keys()) { const s = p.split('.'); for (let n = 1; n < s.length; n++) set.add(s.slice(0, n).join('.')); }
            this.pkgPrefixes = { epoch: this.t.pkgEpoch, set };
        }
        return !this.pkgPrefixes.set.has(imp.source);
    }

    /**
     * `import static pkg.Type.name;` and `import static pkg.Type.*;` (JLS 7.5.3/7.5.4): the static
     * members called `name` of the repository's type `pkg.Type`, inherited ones included. `source`
     * is `pkg.Type`; an import of a plain type has a package there, which holds no such type.
     */
    #staticImported(source, name) {
        const dot = source.lastIndexOf('.');
        if (dot < 0) return [];
        const out = [];
        for (const tid of this.#symbolsInPackage(source.slice(0, dot), source.slice(dot + 1))) {
            const ts = this.t.sym(tid);
            if (!ts || !TYPE_KINDS.has(ts.kind)) continue;
            for (const id of this.membersOf({ id: ts.id, name: ts.name, fileId: ts.fileId }, name)) {
                const m = this.t.sym(id);
                if (m && (m.isStatic || TYPE_KINDS.has(m.kind))) out.push(id);
            }
        }
        return out;
    }

    #symbolsInPackage(pkg, name) {
        const out = [];
        this.t.note('N', name);
        for (const fid of this.t.packageFiles.get(pkg) ?? []) {
            for (const id of this.t.symsNamed(fid, name)) if (this.t.sym(id).parentId == null) out.push(id);
        }
        return out;
    }

    // ── main entry ───────────────────────────────────────────────────────────────

    /**
     * Resolve one reference.
     * @param {{ name, kind, recv, recv_type, file_id, src_id }} ref
     * @returns {{ id: number|null, conf: number, ncand: number }}
     */
    resolve(ref) {
        this.argc = ref.argc ?? null;
        try { this.argTypes = ref.arg_types ? JSON.parse(ref.arg_types) : (ref.argTypes ?? null); } catch { this.argTypes = null; }
        // a Rust trait-path call (`Trait::m(x)`) carries the type the trait is implemented for, marked `=`, before its arguments
        this.selfArg = null;
        if (this.argTypes?.[0]?.startsWith?.('=')) { this.selfArg = this.argTypes[0].slice(1); this.argTypes = this.argTypes.slice(1); }
        const fileId = ref.file_id;
        const srcId = ref.src_id ?? null;
        const recv = ref.recv || '';
        const kind = ref.kind;
        const name = ref.name;
        if (recv) {
            const r = this.#resolveMember(name, kind, recv, ref.recv_type, fileId, srcId);
            // `f32::to_bits(self)` inside the `to_bits` of `impl Float for f32` is the primitive's own
            // method (inherent methods come first), never a call of itself
            if (r?.id != null && r.id === srcId && /^[a-z]\w*$/.test(recv) && this.specs[this.t.file(fileId)?.lang]?.isPrimitiveType?.(recv)) return { id: null, conf: 0, ncand: 0, external: true };
            return r;
        }
        return this.#resolveName(name, kind, fileId, srcId) ?? { id: null, conf: 0, ncand: 0 };
    }

    /**
     * Where overloads are methods of their own, a call none of a type's own overloads can take
     * reaches an inherited one (`element.attr("x")` runs Node.attr(key) when Element declares only
     * attr(key, value)): the nearest supertype declaring an overload the arguments fit.
     */
    #overloadsReached(type, ids, name) {
        if (this.argc == null || !ids.length || type?.id == null || ids.some(id => this.#reaches(this.t.sym(id)))) return ids;
        if (!ids.every(id => CALLABLE_KINDS.has(this.t.sym(id)?.kind))) return ids;
        for (const tid of this.mro(type.id).slice(1)) {
            const ts = this.t.sym(tid);
            const own = ts ? this.membersOf({ id: ts.id, name: ts.name, fileId: ts.fileId }, name).filter(id => this.#reaches(this.t.sym(id))) : [];
            if (own.length) return own;
        }
        return ids;
    }

    /** Can the call being resolved reach this callable (its arguments fit, where overloads are methods of their own)? */
    #reaches(s) {
        if (this.argc == null || !this.sigOf || !this.specs[this.t.file(s.fileId)?.lang]?.distinctOverloads) return true;
        return fits({ n: Math.max(0, this.argc), open: this.argc < 0 }, sigArity(this.sigOf(s.id), s.name));
    }

    /**
     * Overloads whose parameter types the call's argument types fit, best fits first kept: an
     * exact type beats a widening (`int` → `long`), boxing or a type parameter; a primitive or
     * String argument never fits a different primitive or String parameter (`'-'` is no String).
     */
    #byArgTypes(cands) {
        const scored = [];
        for (const s of cands) {
            const params = sigParamTypes(this.sigOf(s.id), s.name);
            if (!params) return cands;
            let score = 0, ok = true;
            this.argTypes.forEach((a, i) => {
                if (!ok || a === '?') return;
                let p = params[Math.min(i, params.length - 1)];
                if (p == null) { ok = false; return; }
                if (/\.\.\.$/.test(p)) p = i >= params.length - 1 && !(this.argTypes.length === params.length && a.endsWith('[]')) ? p.slice(0, -3) : p.slice(0, -3) + '[]';
                const fit = argFits(a, simpleParamType(p));
                if (fit < 0) ok = false; else score += fit;
            });
            if (ok) scored.push({ s, score });
        }
        if (!scored.length) return cands;
        const best = Math.max(...scored.map(x => x.score));
        return scored.filter(x => x.score === best).map(x => x.s);
    }

    #compatible(s, kind) {
        if (kind === 'value' && CALLABLE_KINDS.has(s.kind) && this.specs[this.t.file(s.fileId)?.lang]?.localValues) return false; // Java: methods are no values
        if (kind === 'type' || kind === 'inherit') return TYPE_KINDS.has(s.kind);
        if (kind === 'new') return TYPE_KINDS.has(s.kind) || s.kind === 'function' || s.kind === 'constructor';
        if (kind === 'call') return CALLABLE_KINDS.has(s.kind) || TYPE_KINDS.has(s.kind) || s.kind === 'variable' || s.kind === 'field' || s.kind === 'property' || s.kind === 'constant';
        if (kind === 'decorator') return CALLABLE_KINDS.has(s.kind) || TYPE_KINDS.has(s.kind) || s.kind === 'variable';
        // a module's function named as a value (`requests.get` in a tuple, `runner.invoke(httpx.main)`) is Python's to read
        if (kind === 'read' && s.kind === 'function' && this.specs[this.t.file(s.fileId)?.lang]?.functionReads) return true;
        if (kind === 'read') return s.kind === 'field' || s.kind === 'property' || s.kind === 'method' || s.kind === 'constant' || s.kind === 'variable' || TYPE_KINDS.has(s.kind);
        return true;
    }

    #pick(ids, kind, conf, fileId) {
        let cands = ids.map(id => this.t.sym(id)).filter(s => s && this.#compatible(s, kind));
        if (!cands.length) return null;
        // Rust: a method of a trait implemented for the type and for references to it (`impl
        // IntoIterator for Map` and `for &'a Map`): a call on the value reaches the value's impl
        if (cands.length > 1 && cands.some(s => s.byRef) && cands.some(s => !s.byRef) && cands.every(s => s.qname === cands[0].qname)) cands = cands.filter(s => !s.byRef);
        // declared once per build constraint (Go `//go:build go_json` next to the default file): the one a plain build compiles
        if (cands.length > 1 && cands.some(s => this.t.file(s.fileId)?.buildOff)) {
            const on = cands.filter(s => !this.t.file(s.fileId)?.buildOff);
            if (on.length) cands = on;
        }
        if (cands.length === 1) return { id: cands[0].id, conf, ncand: 1 };
        // overloads / redeclarations in one type or file: prefer the definition with a body (larger span)
        const sameQ = cands.every(s => s.qname === cands[0].qname);
        // …and a reference that shows no arguments (`this::fmt`, a method reference) does not say which one it is
        if (sameQ && this.argc == null && kind === 'call' && this.sigOf && this.specs[this.t.file(cands[0].fileId)?.lang]?.distinctOverloads
            && new Set(cands.map(s => JSON.stringify(sigArity(this.sigOf(s.id), s.name)))).size > 1) return { id: null, conf: 0, ncand: cands.length };
        // where overloads are methods of their own, the call reaches the one its arguments fit
        if (sameQ && this.argc != null && this.sigOf && this.specs[this.t.file(cands[0].fileId)?.lang]?.distinctOverloads) {
            const a = { n: Math.max(0, this.argc), open: this.argc < 0 };
            let fit = cands.filter(s => fits(a, sigArity(this.sigOf(s.id), s.name)));
            // an overload that takes the arguments as they are wins over a variadic one (javac's phases)
            // … unless the last argument is itself an array (`checkNotNull(iterables)` with `Iterable<E>... iterables`):
            // a variadic method takes it as it is, and it is the fixed one that cannot
            const fixed = fit.filter(s => sigArity(this.sigOf(s.id), s.name)?.max !== Infinity);
            const arrayLast = this.argTypes?.length === this.argc && this.argTypes[this.argc - 1]?.endsWith('[]');
            if (fixed.length && fixed.length < fit.length && !arrayLast) fit = fixed;
            if (fit.length === 1) return { id: fit[0].id, conf, ncand: 1 };
            // several of that count: the one the arguments' types fit (`append('-')` is append(char))
            if (fit.length > 1 && this.argTypes) {
                const typed = this.#byArgTypes(fit);
                if (typed.length === 1) return { id: typed[0].id, conf, ncand: 1 };
                if (typed.length && typed.length < fit.length) fit = typed;
            }
            if (fit.length > 1 && fit.length < cands.length) return this.#pick(fit.map(s => s.id), kind, conf, fileId);
        }
        // Rust: `impl From<f32> for Value` and `impl From<f64> for Value` declare `from` twice with
        // different parameters: the impl is selected by the trait's type argument, the type of the
        // call's argument. Where the source shows the argument types and exactly one impl takes them,
        // that one; otherwise the call stays unbound rather than reaching the first
        if (sameQ && kind === 'call' && this.sigOf && cands.length > 1 && this.t.file(cands[0].fileId)?.lang === 'rust'
            && cands[0].bases?.length && cands.every(s => s.bases?.[0] === cands[0].bases[0])
            && new Set(cands.map(s => this.sigOf(s.id))).size > 1) {
            const spec = this.specs.rust;
            const at = this.argTypes && spec?.pickByArgs ? spec.pickByArgs(cands.map(s => this.sigOf(s.id)), cands[0].name, cands[0].qname.split('.').slice(-2, -1)[0] ?? null, this.argTypes) : -1;
            if (at >= 0) return { id: cands[at].id, conf, ncand: 1 };
            return { id: null, conf: 0, ncand: cands.length };
        }
        // the length of a candidate decides between otherwise equal ones: a body edit elsewhere can change this answer
        for (const s of cands) this.t.note('L', s.name);
        const scored = cands.map(s => ({ s, score: this.#proximity(s, fileId) + (s.endLine - s.startLine) / 1e4 }));
        scored.sort((a, b) => b.score - a.score || this.t.cmp(a.s, b.s));
        return { id: scored[0].s.id, conf: sameQ ? conf : conf * 0.75, ncand: cands.length };
    }

    #proximity(s, fileId) {
        const a = this.t.file(s.fileId), b = this.t.file(fileId);
        if (!a || !b) return 0;
        let score = 0;
        if (s.fileId === fileId) score += 4;
        if (a.dir === b.dir) score += 2;
        if (a.package && a.package === b.package) score += 1.5;
        if (this.t.importedBy.get(s.fileId)?.has(fileId)) score += 3;
        const pa = a.dir.split('/'), pb = b.dir.split('/');
        let common = 0;
        while (common < pa.length && common < pb.length && pa[common] === pb[common]) common++;
        score += common * 0.15;
        if (a.isTest && !b.isTest) score -= 3;
        if (a.lang !== b.lang) score -= 2;
        if (s.exported) score += 0.3;
        return score;
    }

    #resolveName(name, kind, fileId, srcId) {
        const file = this.t.file(fileId);
        if (!file) return null;
        const spec = this.specs[file.lang];
        // 1. lexical scope: symbols nested in enclosing definitions (closures, inner functions)
        for (let s = srcId != null ? this.t.sym(srcId) : null, g = 0; s && g < 32; s = s.parentId != null ? this.t.sym(s.parentId) : null, g++) {
            // members of an object literal or a type literal are not names in scope
            const ids = this.t.childrenNamed(s.id, name).filter(id => !MEMBER_KINDS.has(this.t.sym(id)?.kind));
            // (the items of a Rust module written in place, `mod tests { fn check() … }`, are: they stand before the file's own)
            if (ids?.length && (!MEMBER_HOLDERS.has(s.kind) || (s.kind === 'module' && file.lang === 'rust'))) {
                const r = this.#pick(ids, kind, 0.95, fileId);
                if (r) return r;
            }
            // recursion; a method calls itself by a bare name only where members are in scope (implicit this)
            // (where overloads are methods of their own and the type has others, the arguments pick one, below: `f(x)` in `f(T... xs)` may be `f(T x)`)
            if (s.name === name && kind === 'call' && CALLABLE_KINDS.has(s.kind) && (s.kind !== 'method' || spec?.implicitThis) && this.#reaches(s)
                && !(spec?.distinctOverloads && s.kind === 'method' && s.parentId != null && this.t.childrenNamed(s.parentId, name).length > 1)) return { id: s.id, conf: 0.9, ncand: 1 };
        }
        // 2. implicit this: members of the enclosing type (Java/Kotlin/C#/Scala/C++/Ruby)
        // (`new AVLNode<>(…)` inside AVLNode names the class, not one of its constructors)
        if (spec?.implicitThis && srcId != null && kind !== 'type' && kind !== 'inherit' && kind !== 'new') {
            let type = this.enclosingType(srcId);
            // Java (JLS 6.4.1, 15.12.1): a name no member of the class nor of its supertypes has is looked up in the
            // lexically enclosing class, and so on outwards (an inner class calls its outer class's method)
            for (let depth = 0; type && depth < 8; depth++) {
                const own = this.membersOf(type, name);
                const r = this.#pick(this.#overloadsReached(type, own, name), kind, 0.9, fileId);
                if (r) return r;
                const outer = spec.nestedTypes && !own.length && type.id != null ? this.t.sym(type.id)?.parentId : null;
                type = outer != null ? this.enclosingType(outer) : null;
            }
        }
        // 3. same file, top-level
        // a member declared outside its type's body (a Rust `impl` block, a Go receiver, a C++
        // `T::m`) is reached through a receiver or `self`, never by its bare name
        const local = this.t.symsNamed(fileId, name).filter(id => this.#fileLevel(this.t.sym(id)));
        if (local.length) {
            const r = this.#pick(local, kind, 0.9, fileId);
            if (r) return r;
        }
        // 4. explicit import binding
        const imp = this.#importFor(fileId, name, srcId);
        if (imp) {
            const target = imp.imported && imp.imported !== '*' && imp.imported !== 'default' ? imp.imported : name;
            let ids = [];
            if (imp.targetFileId != null) {
                if (imp.imported === 'default') {
                    // a default import names the module's default export, whatever the importer calls it:
                    // a definition of that name in the module itself, else its default export; only then
                    // what the module imports under that name (it may import another `name` of its own)
                    ids = this.t.symsNamed(imp.targetFileId, name).filter(id => this.t.sym(id).parentId == null);
                    if (!ids.length) ids = this.#defaultExport(imp.targetFileId, name);
                    if (!ids.length) ids = this.exportedFrom(imp.targetFileId, target);
                } else ids = this.exportedFrom(imp.targetFileId, target);
            }
            if (!ids.length && imp.targetDir) ids = this.#symbolsInDir(imp.targetDir, target, fileId);
            if (!ids.length && imp.source && PACKAGE_LANGS.has(file.lang)) ids = this.#symbolsInPackage(imp.source, target);
            if (!ids.length && imp.source && SINGLE_TYPE_IMPORTS.has(file.lang) && kind !== 'type') ids = this.#staticImported(imp.source, target);
            if (ids.length) {
                const r = this.#pick(ids, kind, 0.95, fileId);
                if (r) return r;
            }
            if (imp.targetFileId == null && !imp.targetDir && (!PACKAGE_LANGS.has(file.lang) || this.#importsLibraryType(file, imp))) return { id: null, conf: 0, ncand: 0, external: true };
            // the module re-exports the name from a package outside the repository (`fastapi/__init__.py`:
            // `from starlette.responses import Response`): not a same-name definition found globally
            if (!ids.length && imp.targetFileId != null && this.#reexportsExternal(imp.targetFileId, target)) return { id: null, conf: 0, ncand: 0, external: true };
        }
        // 5. same package / directory
        if (PACKAGE_LANGS.has(file.lang) && file.package) {
            const r = this.#pick(this.#symbolsInPackage(file.package, name), kind, 0.85, fileId);
            if (r) return r;
        }
        if (DIR_PACKAGE_LANGS.has(file.lang)) {
            const r = this.#pick(this.#symbolsInDir(file.dir, name, fileId), kind, 0.85, fileId);
            if (r) return r;
        }
        // 6. wildcard imports (import pkg.*, from x import *, using Ns;, use x::*)
        for (const w of this.t.imports.get(fileId) ?? []) {
            if (!w.wildcard) continue;
            let ids = [];
            if (w.targetFileId != null) ids = this.exportedFrom(w.targetFileId, name);
            else if (w.targetDir) ids = this.#symbolsInDir(w.targetDir, name, fileId);
            else if (w.source && PACKAGE_LANGS.has(file.lang)) ids = this.#symbolsInPackage(w.source, name);
            if (!ids.length && w.source && SINGLE_TYPE_IMPORTS.has(file.lang) && kind !== 'type') ids = this.#staticImported(w.source, name);
            const r = ids.length ? this.#pick(ids, kind, 0.85, fileId) : null;
            if (r) return r;
        }
        // 7. C/C++: included headers and their implementation files
        if (file.lang === 'c' || file.lang === 'cpp') {
            const ids = [];
            for (const inc of this.t.imports.get(fileId) ?? []) {
                if (inc.targetFileId == null) continue;
                const hdr = this.t.file(inc.targetFileId);
                ids.push(...this.exportedFrom(inc.targetFileId, name));
                const stem = hdr.path.replace(/\.(h|hh|hpp|hxx)$/, '');
                for (const ext of ['.c', '.cc', '.cpp', '.cxx']) {
                    const impl = this.t.fileByPath.get(stem + ext);
                    if (impl) ids.push(...this.exportedFrom(impl.id, name));
                }
            }
            const r = ids.length ? this.#pick(ids, kind, 0.8, fileId) : null;
            if (r) return r;
        }
        // 8. global by name — not for a name Python code evaluates (a call, a value): one its module
        // neither defines nor imports is a NameError, unless a star import of a module outside the
        // index brought it. Types are still looked up (an annotation's name may be imported only
        // under TYPE_CHECKING, and a type recorded for a receiver has lost its module: `routing.APIRouter`)
        if (file.lang === 'python' && kind !== 'type' && kind !== 'inherit' && !(this.t.imports.get(fileId) ?? []).some(w => w.wildcard && w.targetFileId == null)) return null;
        // nor for a bare name in a language where one is the file's package's or nothing (Go: another
        // package's names are always written `pkg.Name`), unless a dot import may have brought it
        if (this.specs[file.lang]?.packageValues && !(this.t.imports.get(fileId) ?? []).some(w => w.wildcard)) return null;
        return this.#global(name, kind, fileId);
    }

    /**
     * A definition its file's other code names directly: a top-level one, or a type nested in a type
     * (Java's inner classes). Not a member declared outside its type's body (a Rust `impl` block, a Go
     * receiver, a C++ `T::m`: reached through a receiver or `self`), not a type local to a function
     * (seen from inside it, step 1), and not an associated type (`impl Visitor for V { type Value = …; }`).
     */
    #fileLevel(s) {
        if (s.owner && (MEMBER_KINDS.has(s.kind) || (s.kind === 'type' && s.parentId == null))) return false;
        if (s.parentId == null) return true;
        if (!TYPE_KINDS.has(s.kind)) return false;
        for (let p = this.t.sym(s.parentId), g = 0; p && g < 16; p = p.parentId != null ? this.t.sym(p.parentId) : null, g++) if (CALLABLE_KINDS.has(p.kind)) return false;
        return true;
    }

    #defaultExport(targetFileId, localName) {
        // `export default class Foo` / `module.exports = Foo` → the file's main exported symbol
        this.t.note('X', targetFileId);
        const ids = (this.t.fileSyms.get(targetFileId) ?? []).filter(id => { const s = this.t.sym(id); return s.parentId == null && s.exported; });
        const same = ids.filter(id => this.t.sym(id).name.toLowerCase() === localName.toLowerCase());
        if (same.length) return same;
        // a Vue or Svelte file's default export is the component, named after the file whatever the importer calls it
        const file = this.t.file(targetFileId);
        if (file && (file.lang === 'vue' || file.lang === 'svelte')) {
            const base = file.path.split('/').pop().replace(/\.[^.]+$/, '');
            const stem = (base === 'index' ? file.path.split('/').slice(-2, -1)[0] ?? base : base).replace(/(^|[-_.])(\w)/g, (_, __, c) => c.toUpperCase());
            const comp = ids.filter(id => this.t.sym(id).name === stem || this.t.sym(id).name === `${stem}Component`);
            if (comp.length) return comp;
        }
        return ids.length === 1 ? ids : [];
    }

    /**
     * The definitions of a name a reference of this kind can reach from any file. It reads only the
     * definitions of that name, so while the table does not change (`sharedGlobal` is set) every
     * file that asks gets the one answer; the question is still recorded for each.
     */
    #globalCandidates(name, kind) {
        const memo = this.sharedGlobal, key = kind + '\0' + name;
        if (memo?.has(key)) { this.t.byName.get(name); return memo.get(key); }
        const all = (this.t.byName.get(name) ?? []).filter(id => {
            const s = this.t.sym(id);
            if (!s || !this.#compatible(s, kind) || !(this.#fileLevel(s) || kind === 'call')) return false;
            // a function nested in a function is visible only inside it (found in step 1 there)
            const parent = s.parentId != null ? this.t.sym(s.parentId) : null;
            return !(parent && CALLABLE_KINDS.has(parent.kind) && CALLABLE_KINDS.has(s.kind));
        });
        memo?.set(key, all);
        return all;
    }

    #global(name, kind, fileId) {
        const all = this.#globalCandidates(name, kind);
        const file = this.t.file(fileId);
        // never bind across unrelated languages (a TS call never resolves to a Python def)
        const sameFamily = all.filter(id => {
            const f = this.t.file(this.t.sym(id).fileId);
            return f && (f.lang === file.lang || familyOf(f.lang) === familyOf(file.lang));
        });
        // an ES module sees another module's top-level names only through an import (resolved
        // above): a value read that reached here is a local the extractor did not scope (a lambda
        // parameter, a block-scoped const), not that name. Calls are left alone (CommonJS patterns).
        const isolated = (kind === 'value' || kind === 'read') && familyOf(file.lang) === 'ecma' && this.#isModule(fileId);
        // unqualified calls cannot target methods of unrelated classes in most languages
        const cands = sameFamily.filter(id => {
            const s = this.t.sym(id);
            if (s.kind === 'method' || s.kind === 'field' || s.kind === 'property') return false;
            if (isolated && s.fileId !== fileId && s.parentId == null && this.#isModule(s.fileId)) return false;
            return true;
        });
        if (!cands.length) return null;
        if (cands.length > MAX_GLOBAL_CANDIDATES) return { id: null, conf: 0, ncand: cands.length };
        const base = cands.length === 1 ? 0.6 : 0.35;
        return this.#pick(cands, kind, base, fileId);
    }

    /** A JS/TS file that imports or exports something: its top-level names are its own. */
    #isModule(fileId) {
        this.t.note('X', fileId);
        if ((this.t.imports.get(fileId) ?? []).length) return true;
        return (this.t.fileSyms.get(fileId) ?? []).some(id => { const s = this.t.sym(id); return s?.parentId == null && s?.exported; });
    }

    #resolveMember(name, kind, recv, recvType, fileId, srcId) {
        const file = this.t.file(fileId);
        const root = recv.split('.')[0];
        // Rust: `super::check(…)` in a module written in place (`mod tests { … }`) names an item of what is around
        // it in the same file: the module it is nested in, or the top of the file
        if (root === 'super' && file.lang === 'rust' && srcId != null) {
            const mods = [];
            for (let m = this.t.sym(srcId), g = 0; m && g < 32; m = m.parentId != null ? this.t.sym(m.parentId) : null, g++) if (m.kind === 'module') mods.push(m);
            const segs = recv.split('.');
            let k = 0;
            while (segs[k] === 'super') k++;
            const rest = segs.slice(k);
            if (mods.length && k <= mods.length && rest.length <= 1) {
                const scope = mods[k] ?? null;
                const inScope = (n) => scope ? this.t.childrenNamed(scope.id, n) : this.#topLevel(fileId, n);
                const ids = [];
                if (!rest.length) ids.push(...inScope(name));
                // (what the file brings in with `use` is there too: `use crate::util::parse;` then `super::parse()` in its `mod tests`)
                if (!rest.length && !ids.length && !scope && this.#importFor(fileId, name)) { const r = this.#resolveName(name, kind, fileId, null); if (r?.id != null) return r; }
                else if (rest.length) for (const tid of inScope(rest[0])) { const ts = this.t.sym(tid); if (ts && TYPE_KINDS.has(ts.kind)) ids.push(...this.membersOf({ id: ts.id, name: ts.name, fileId: ts.fileId }, name)); }
                const r = this.#pick(ids, kind, 0.95, fileId);
                if (r) return r;
            }
        }
        // this / self / super (Rust's `super` is the module above, below)
        if (root === 'this' || (recv === 'super' && file.lang !== 'rust')) {
            const type = srcId != null ? this.enclosingType(srcId) : null;
            if (type) {
                if (recv === 'this' || recv === 'super') {
                    let ids;
                    if (recv === 'super') {
                        const ts = type.id != null ? this.t.sym(type.id) : null;
                        ids = [];
                        for (const b of ts?.bases ?? []) { const bt = this.resolveTypeName(b, ts.fileId); if (bt) ids.push(...this.membersOf({ id: bt.id, name: bt.name, fileId: bt.fileId }, name)); }
                    } else ids = this.#sameImpl(this.membersOf(type, name), srcId, fileId);
                    const r = this.#pick(this.#byStatic(ids, false), kind, 0.95, fileId);
                    if (r) return r;
                    // Rust: `self.len()` in `impl Buf for &[u8]`: the slice's own method
                    if (type.id == null && (type.name === 'slice' || type.name === 'array') && file.lang === 'rust') return { id: null, conf: 0, ncand: 0, external: true };
                    return { id: null, conf: 0, ncand: 0 };
                }
            }
        }
        // a Rust trait-path call: `SerializeSeq::serialize_element(self, v)`, `Debug::fmt(n, f)`
        if (file.lang === 'rust' && kind === 'call' && this.selfArg) {
            const r = this.#traitPathCall(name, recv, fileId);
            if (r) return r;
        }
        // a Rust path: `crate::a::f`, `super::B::new`, `other_crate::m::T`, `alias::sub::f`
        if (file.lang === 'rust' && this.modules) {
            const r = this.#rustPath(name, kind, recv, fileId);
            if (r) return r;
            // (`super::name` that the module above does not declare is not some member of that name elsewhere)
            if (recv === 'super') return { id: null, conf: 0, ncand: 0 };
        }
        // `self.x = …` in a class that declares no `x`: a use only of a property a base class declares
        // (the assignment runs its setter); a new attribute is no use of anything
        if (recvType === '~base') {
            const ts = srcId != null ? this.enclosingType(srcId) : null;
            const cls = ts?.id != null ? this.t.sym(ts.id) : null;
            const ids = [];
            for (const b of cls?.bases ?? []) {
                const bt = this.resolveTypeName(b, cls.fileId);
                if (bt) ids.push(...this.membersOf({ id: bt.id, name: bt.name, fileId: bt.fileId }, name).filter(id => this.t.sym(id)?.kind === 'method'));
            }
            return this.#pick(ids, kind, 0.9, fileId) ?? { id: null, conf: 0, ncand: 0 };
        }
        // an untyped parameter's members: a guess by name only outside test code (where pytest fills it)
        const paramRecv = recvType === '~param';
        if (paramRecv) recvType = null;
        // a local of no known type: neither an import alias nor a type or package-level value of its name
        const localRecv = recvType === '~local';
        if (localRecv) recvType = null;
        // a bare name the file imports a package under is that package, whatever package-level value
        // of that name another package declares (Go: `queries.NewClient()` after `import ".../queries"`)
        if (recvType && recvType === recv && this.specs[file.lang]?.packageValues && this.#importFor(fileId, recv, srcId)) recvType = null;
        // inferred receiver type (locals, params, fields, factories; chains across files)
        if (recvType) {
            const type = this.resolveRecvType(recvType, fileId, srcId);
            if (!type || type === EXTERNAL) {
                // a trait of the repository implemented for a type of outside it (`impl BufMut for Vec<u8>`)
                const ids = kind === 'call' ? this.#foreignMembers(recvType, name, fileId, srcId) : [];
                if (ids === AMBIGUOUS) return { id: null, conf: 0, ncand: 2 }; // one of the repository's, which one is not read
                const r = this.#pick(ids, kind, 0.8, fileId);
                if (r) return r;
                // a sequence has no other member declared here
                if (!type && this.specs[file.lang]?.stdMethods && /^[A-Za-z_?]\w*(\[\]|\{\})+$/.test(recvType)) return { id: null, conf: 0, ncand: 0, external: true };
            }
            if (type === EXTERNAL) return { id: null, conf: 0, ncand: 0, external: true };
            if (type) {
                const ids = this.#byStatic(this.#overloadsReached(type, this.membersOf(type, name), name), false);
                const r = this.#pick(ids, kind, 0.9, fileId);
                if (r) return r;
                // a member the repository does not declare for a type that embeds one from outside it
                // (`ctx.Done()` on `struct { context.Context }`) is the embedded type's
                if (!ids.length && this.#embedsOutside(type) === true) return { id: null, conf: 0, ncand: 0, external: true };
                // interface / abstract receiver: the member may be declared only on implementations
                return { id: null, conf: 0, ncand: 0 };
            }
            if (this.#unknownDeclaredType(recvType, fileId)) {
                // the receiver is declared as a type the index does not hold (a library type, or a
                // declaration the parser could not read): another type's member of that name is not
                // a guess, so the call stays unbound and is counted with the same-name candidates
                const guess = kind === 'read' ? null : this.#anyMember(name, kind, fileId);
                return { id: null, conf: 0, ncand: guess ? Math.max(1, guess.ncand) : 0 };
            }
        }
        // receiver is an imported module / namespace / package alias
        const imp = localRecv ? null : this.#importFor(fileId, root, srcId) ?? this.#importFor(fileId, recv, srcId);
        if (imp) {
            const rest = recv === imp.local ? [] : recv.slice(imp.local.length + 1).split('.').filter(Boolean);
            let ids = [];
            const importedName = imp.imported && imp.imported !== '*' && imp.imported !== 'default' ? imp.imported : null;
            if (importedName && rest.length === 0) {
                // `import { Foo } from './foo'; Foo.bar()` → static member of Foo, or module object's member
                let owners = imp.targetFileId != null ? this.exportedFrom(imp.targetFileId, importedName) : [];
                if (!owners.length && PACKAGE_LANGS.has(file.lang)) owners = this.#symbolsInPackage(imp.source, importedName);
                for (const oid of owners) ids.push(...this.#membersVia(this.t.sym(oid), name, true));
                if (!ids.length && imp.targetFileId != null && owners.length === 0) {
                    // `from pkg import submodule` then submodule.fn(): the submodule's own name first —
                    // pkg/__init__.py may re-export something else under it (`from fastapi import
                    // params; params.File` is the class in params.py, not the File function __init__ exports)
                    const mod = file.lang === 'python' ? this.#moduleFileOf(fileId, imp.local) : null;
                    ids = this.exportedFrom(mod ?? imp.targetFileId, name);
                }
            } else if (rest.length === 0) {
                if (imp.targetFileId != null) ids = this.exportedFrom(imp.targetFileId, name);
                if (!ids.length && imp.targetDir) ids = this.#symbolsInDir(imp.targetDir, name, fileId);
            } else if (imp.targetFileId != null || imp.targetDir) {
                // ns.Class.method / pkg.sub.fn / pkg.DefaultClient.Do
                let owners = imp.targetFileId != null ? this.exportedFrom(imp.targetFileId, rest[0]) : this.#symbolsInDir(imp.targetDir, rest[0], fileId);
                if (rest.length === 1) for (const oid of owners) ids.push(...this.#membersVia(this.t.sym(oid), name));
            }
            if (!ids.length && file.lang === 'python') {
                // the receiver is a module reached through a package (`exp.Column`, `exp.Literal.string`)
                const mod = this.#moduleFileOf(fileId, imp.local);
                if (mod != null && rest.length === 0) ids = this.exportedFrom(mod, name);
                else if (mod != null && rest.length === 1) for (const oid of this.exportedFrom(mod, rest[0])) ids.push(...this.#membersVia(this.t.sym(oid), name));
                // `import flask; flask.json.dumps(…)`: the rest of the receiver names submodules
                if (!ids.length && mod != null && rest.length) {
                    let cur = mod;
                    let path = imp.local;
                    for (const seg of rest) { path += '.' + seg; cur = cur != null ? this.#submodule(cur, seg, fileId, path) : null; }
                    if (cur != null) ids = this.exportedFrom(cur, name);
                }
            }
            if (ids.length) {
                const r = this.#pick(ids, kind, 0.95, fileId);
                if (r) return r;
            }
            if (imp.targetFileId == null && !imp.targetDir && !PACKAGE_LANGS.has(file.lang)) return { id: null, conf: 0, ncand: 0, external: true };
        }
        // receiver is a type name (static call / namespace-like object)
        if (!localRecv && /^[A-Za-z_$][\w$]*$/.test(root) && !recv.includes('.')) {
            const r0 = this.#resolveName(root, 'type', fileId, srcId);
            let typeSym = r0?.id != null ? this.t.sym(r0.id) : null;
            if (!typeSym) {
                // a typed package-level value (`DefaultClient.Do()`, a module singleton in the same package)
                const rv = this.#resolveName(root, 'read', fileId, srcId);
                const v = rv?.id != null ? this.t.sym(rv.id) : null;
                if (v && v.type && (v.kind === 'variable' || v.kind === 'constant')) {
                    const r = this.#pick(this.#membersVia(v, name), kind, Math.min(0.9, rv.conf), fileId);
                    if (r) return r;
                }
                // JS object namespaces (`proto.handle`, `utils.merge`): same-file owner
                // (Rust's `slice` and `array` own the methods of impls for `[T]` and `[T; N]`: no name a path can say)
                const owned = file.lang === 'rust' && (root === 'slice' || root === 'array') ? [] : (this.t.byOwner.get(root) ?? []).filter(id => this.t.sym(id).name === name);
                const r = this.#pick(owned, kind, owned.some(id => this.t.sym(id).fileId === fileId) ? 0.8 : 0.6, fileId);
                if (r) return r;
                // Rust: `Vec::with_capacity(8)`, `Regex::new(p)`: a type the repository does not declare has the
                // members its impls here give it and no other type's (`T::new()` on a type parameter is not such a type)
                if (file.lang === 'rust' && root !== 'Self' && /^[A-Z]\w*[a-z]\w*$/.test(root) && root.length > 2) return { id: null, conf: 0, ncand: 0, external: true };
            } else {
                // an enum constant with a body (`InBody { boolean process(…) {…} }`) is a value of the enum: `InBody.process(…)`
                // names the enum's member, the body being an anonymous class (JLS 8.9.1)
                const enumOf = typeSym.kind === 'class' && typeSym.parentId != null ? this.t.sym(typeSym.parentId) : null;
                const owner = enumOf?.kind === 'enum' && typeSym.bases?.[0] === enumOf.name ? enumOf : typeSym;
                let ids = this.#byStatic(this.membersOf({ id: owner.id, name: owner.name, fileId: owner.fileId }, name), true);
                if (root === owner.name) ids = this.#ofTheClass(owner, ids); // (under another name it may be a value of the class: a default export)
                const r = this.#pick(ids, kind, Math.min(0.9, r0.conf), fileId);
                if (r) return r;
            }
        }
        // unknown receiver: any member with that name (dynamic dispatch by name). Property reads are
        // too common to guess (`x.length`, `opts.name`), so they stay unbound without type evidence.
        if (kind === 'read') return { id: null, conf: 0, ncand: 0 };
        const guess = this.#anyMember(name, kind, fileId);
        // Python: a test function's parameters are filled in by the test runner (a pytest fixture, a
        // parametrized value) by their name; nothing in the repository's calls says what they are,
        // so a member called on one is not given to the one class that happens to declare a member
        // of that name. The call stays unbound, and counted among the ones an answer could not bind.
        if (guess && this.specs[file.lang]?.noNameGuess && (!this.specs[file.lang].paramReceivers || (paramRecv && file.isTest))) return { id: null, conf: 0, ncand: guess.ncand };
        return guess ?? { id: null, conf: 0, ncand: 0 };
    }

    /**
     * `self.m()` in a Rust impl where several impls of the type declare `m` (tokio's `impl AsyncWrite`
     * for `Cursor<&mut [u8]>`, `Cursor<Vec<u8>>`…): the one in the caller's own impl block, the
     * nearest in the file among those implementing the caller's trait.
     */
    #sameImpl(ids, srcId, fileId) {
        if (ids.length < 2 || srcId == null || this.t.file(fileId)?.lang !== 'rust') return ids;
        let src = this.t.sym(srcId);
        while (src && !CALLABLE_KINDS.has(src.kind) && src.parentId != null) src = this.t.sym(src.parentId);
        if (!src) return ids;
        const key = (s) => JSON.stringify(s.bases ?? []);
        const same = ids.map(id => this.t.sym(id)).filter(s => s && s.fileId === fileId && key(s) === key(src));
        if (same.length < 2 || same.length < ids.length) return ids;
        same.sort((a, b) => Math.abs(a.startLine - src.startLine) - Math.abs(b.startLine - src.startLine));
        return [same[0].id];
    }

    /**
     * `Trait::m(x)` / `<T as Trait>::m(x)` (Rust): the method `m` of the impl of `Trait` for the
     * type of `x` (or `T`), so a type with several traits declaring `m` (`Debug::fmt` and
     * `Display::fmt` on one type) is told apart. Null when that type has no such impl in the
     * repository: the path names a type, or the trait's own declaration is what is called.
     */
    #traitPathCall(name, recv, fileId) {
        const trait = recv.split('.').pop();
        if (!/^[A-Z]/.test(trait ?? '')) return null;
        const self = this.typeFromString(this.selfArg, fileId);
        if (!self || self === EXTERNAL || (self.id == null && !self.allOf)) return null;
        const ids = this.membersOf(self, name).filter(id => { const m = this.t.sym(id); return m && CALLABLE_KINDS.has(m.kind) && m.bases?.includes(trait); });
        return ids.length ? this.#pick(ids, 'call', 0.9, fileId) : null;
    }

    /**
     * A Rust path receiver, walked module by module from where it starts — `crate`, `self`,
     * `super`, a crate of the repository, or an imported module — to the module (and at most one
     * type in it) that declares `name`. Null when the path does not start at a module the index
     * knows; then the other rules apply.
     */
    #rustPath(name, kind, recv, fileId) {
        const segs = recv.split('.');
        const from = this.t.file(fileId)?.path;
        this.t.note('G', 'modules'); // module paths are read from the file list and the manifests
        const isModule = (p, seg) => p && (seg === 'crate' || seg === 'self' || seg === 'super' || this.modules.rustCrates?.get(seg) === p || new RegExp(`(^|/)${seg}(\\.rs|/mod\\.rs)$`).test(p));
        let cur = null, rest = segs;
        if (segs[0] === 'crate' || segs[0] === 'self' || segs[0] === 'super' || this.modules.rustCrates?.has(segs[0])) {
            let k = 1;
            while (segs[k] === 'super') k++;
            const t = this.modules.resolve('rust', from, segs.slice(0, k).join('::'));
            if (!t?.file || !isModule(t.file, segs[k - 1])) return null;
            cur = t.file; rest = segs.slice(k);
        } else {
            const imp = this.#importFor(fileId, segs[0]);
            const mod = imp?.imported === 'self' ? imp.source?.split('::').pop() : imp?.imported;
            let target = imp && (imp.targetPath ?? this.t.file(imp.targetFileId)?.path);
            if (!imp) {
                // a child module of this one (`mod chan;` then `chan::channel()`)
                target = this.modules.resolve('rust', from, `self::${segs[0]}`)?.file;
                if (target === from) target = null;
                // a module brought in by a glob (`use tokio_util::codec::*;` then `length_delimited::Builder::new()`)
                if (!target) for (const w of this.t.imports.get(fileId) ?? []) {
                    if (!w.wildcard || w.targetFileId == null) continue;
                    const wp = this.t.file(w.targetFileId)?.path;
                    const sub = wp && this.modules.resolve('rust', wp, `self::${segs[0]}`)?.file;
                    if (sub && sub !== wp) { target = sub; break; }
                }
            }
            else if (!isModule(target, mod)) return null;
            if (!target || !isModule(target, imp ? mod : segs[0])) return null;
            cur = target; rest = segs.slice(1);
        }
        // submodules, while a segment names one
        while (rest.length) {
            const t = this.modules.resolve('rust', cur, `self::${rest[0]}`);
            if (!t?.file || t.file === cur || !isModule(t.file, rest[0])) break;
            cur = t.file; rest = rest.slice(1);
        }
        const fid = this.t.fileByPath.get(cur)?.id;
        if (fid == null || rest.length > 1) return null;
        let ids = [];
        // (a module above this one shows its private items too: `super::panic_advance(…)`)
        const above = segs[0] === 'super' && segs.slice(0, segs.length - rest.length).every(x => x === 'super');
        const inModule = (n) => {
            const out = this.exportedFrom(fid, n);
            return out.length || !above ? out : this.#topLevel(fid, n);
        };
        if (!rest.length) ids = inModule(name);
        else for (const oid of inModule(rest[0])) ids.push(...this.#membersVia(this.t.sym(oid), name));
        return this.#pick(ids, kind, 0.95, fileId);
    }

    /** The items a file declares at its top under a name (the methods of its `impl` blocks are not: they are their type's). */
    #topLevel(fileId, name) {
        return (this.t.fileSyms.get(fileId) ?? []).filter(id => { const x = this.t.sym(id); return x && x.parentId == null && !x.owner && !MEMBER_KINDS.has(x.kind) && x.name === name; });
    }

    /**
     * Members named `name` reached through an imported/package symbol: a type's static members, a
     * typed value's instance members (`export const api = new Api()`), or members declared on the
     * symbol itself (JS object namespaces).
     */
    #membersVia(o, name, named = false) {
        if (!o) return [];
        if (!TYPE_KINDS.has(o.kind) && o.type) {
            const t = this.typeFromString(o.type, o.fileId);
            if (t && t !== EXTERNAL && t.arrayOf == null && t.mapOf == null && t.tupleOf == null) return this.#byStatic(this.membersOf(t, name), false);
            if (t) return [];
        }
        const ids = this.membersOf({ id: o.id, name: o.name, fileId: o.fileId }, name);
        // (`named`: the receiver is the class's own name, imported as such; a default export may be a value of it)
        return !TYPE_KINDS.has(o.kind) ? ids : named ? this.#ofTheClass(o, this.#byStatic(ids, true)) : this.#byStatic(ids, true);
    }

    /** TypeScript: a class named as a value has its static members only (`Logger['localInstanceRef']` is not the field of its instances). */
    #ofTheClass(owner, ids) {
        const lang = this.t.file(owner.fileId)?.lang;
        if (owner.kind !== 'class' || (lang !== 'typescript' && lang !== 'tsx')) return ids;
        return ids.filter(id => { const m = this.t.sym(id); return m.isStatic || m.parentId !== owner.id || (m.kind !== 'field' && m.kind !== 'property' && m.kind !== 'method'); });
    }

    /** Keep members of the wanted staticness when both kinds share the name (`Logger.error` vs `logger.error`). */
    #byStatic(ids, wantStatic) {
        if (ids.length < 2) return ids;
        const same = ids.filter(id => !!this.t.sym(id)?.isStatic === wantStatic);
        return same.length ? same : ids;
    }

    /**
     * A receiver type written as a plain type name that no type in the index has. Short names and
     * `TName` are left out: they are usually type parameters (`T`, `K`, `TItem`), whose calls reach
     * the members of their bound.
     */
    #unknownDeclaredType(desc, fileId) {
        if (!/^[A-Z][\w$]*$/.test(desc) || /^[A-Z][A-Z0-9]?$|^T[A-Z]\w*$/.test(desc) || TYPE_WRAPPERS.has(desc)) return false;
        // Rust: a name a `use` brings in from a crate that is not in the repository (`use bytes::Buf;`) is
        // that crate's, whatever the repository's own types are called
        if (this.t.file(fileId)?.lang === 'rust') {
            const imp = this.#importFor(fileId, desc);
            if (imp && imp.targetFileId == null && imp.targetPath == null && !imp.wildcard) return true;
        }
        // a descriptor may name a value rather than a type (Go `s := ByCid`, a package-level constant)
        return !(this.t.byName.get(desc) ?? []).some(id => { const k = this.t.sym(id)?.kind; return TYPE_KINDS.has(k) || VALUE_TYPED_KINDS.has(k); });
    }

    /**
     * Unknown receiver: bind by name only when the repository has exactly one member with that name
     * and the name is not also a standard-library method of the language (`get`, `set`, `apply`…).
     * Everything else stays unbound with its candidate count — a guessed edge that is wrong most of
     * the time costs an agent more than an honest "unknown".
     */
    #anyMember(name, kind, fileId) {
        const file = this.t.file(fileId);
        const fam = familyOf(file.lang);
        const ids = (this.t.byName.get(name) ?? []).filter(id => {
            const s = this.t.sym(id);
            if (!s || !(s.kind === 'method' || s.kind === 'field' || s.kind === 'property' || s.kind === 'function' && s.owner)) return false;
            // a field declared as a number or a string is nothing a call runs (`expect(x).to.have.length(2)`
            // is not the `length?: number` of the one options type that has one)
            if (kind === 'call' && s.kind !== 'method' && s.kind !== 'function' && s.type && SCALAR_TYPE.test(s.type)) return false;
            const f = this.t.file(s.fileId);
            return f && familyOf(f.lang) === fam;
        });
        if (!ids.length) return null;
        // (Rust: a method the standard library's own types have, called on a value of no known type, is theirs more often than not)
        if (ids.length > 1 || COMMON_BY_FAMILY[fam]?.has(name) || this.specs[file.lang]?.stdMethods?.has(name)) return { id: null, conf: 0, ncand: ids.length };
        return this.#pick(ids, kind, 0.5, fileId);
    }
}

const SCALAR_TYPE = /^(?:!|number|string|boolean|bigint|bool|str|int|float|double|long|short|byte|char|u?int(?:8|16|32|64)?|f(?:32|64)|[iu](?:8|16|32|64|size))$/;
const WIDENING = { byte: ['short', 'int', 'long', 'float', 'double'], short: ['int', 'long', 'float', 'double'], char: ['int', 'long', 'float', 'double'],
    int: ['long', 'float', 'double'], long: ['float', 'double'], float: ['double'] };
const BOXED = { int: 'Integer', char: 'Character', long: 'Long', double: 'Double', float: 'Float', boolean: 'Boolean', byte: 'Byte', short: 'Short' };
const CLOSED = new Set([...Object.keys(BOXED), 'String']);

/** How well an argument type fits a parameter type: 3 exact, 2 widening/boxing, 1 maybe (a class, a type parameter), -1 never. */
function argFits(a, p) {
    if (!p) return 1;
    if (a === p) return 3;
    if (a === '*') return CLOSED.has(p) && p !== 'String' ? -1 : 1; // null: any reference type
    if (WIDENING[a]?.includes(p) || BOXED[a] === p || BOXED[p] === a) return 2;
    if (p === 'Object' || /^[A-Z]\w?$/.test(p)) return 1; // anything, or a type parameter
    if (CLOSED.has(a) && CLOSED.has(p)) return -1;
    if (BOXED[a]) return ['Number', 'Comparable', 'Serializable'].includes(p) ? 1 : -1;           // a primitive
    if (BOXED[p]) return -1;                                                                   // a primitive parameter, an object argument
    if (a.endsWith('[]') !== p.endsWith('[]')) return -1;
    return 1;
}

export function familyOf(lang) {
    if (lang === 'javascript' || lang === 'typescript' || lang === 'tsx' || lang === 'vue' || lang === 'svelte') return 'ecma';
    if (lang === 'c' || lang === 'cpp') return 'c';
    if (lang === 'java' || lang === 'kotlin' || lang === 'scala') return 'jvm';
    return lang;
}

export function confidenceLabel(conf) {
    if (conf >= 0.9) return 'exact';
    if (conf >= 0.7) return 'high';
    if (conf >= 0.4) return 'likely';
    return 'possible';
}

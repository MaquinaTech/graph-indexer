/**
 * Rename a definition everywhere it is used, on the references the index binds to it.
 *
 * An agent renames by search and replace: every `.send(` in the repository, whatever it is called
 * on, or line by line with `sed`. This does what an IDE does instead. The edits are:
 *
 *   - the definition's own name, with its overloads;
 *   - for a method or property, its family: the declarations it overrides or implements and the
 *     ones that override it, through every type in between (renaming one and not the others
 *     breaks the override), and nothing else of that name;
 *   - every reference bound to any of them with confidence at or above `minConf` (0.9: bound through
 *     a scope, an import or a receiver type);
 *   - the import and re-export statements that name it.
 *
 * What is not edited is listed with the reason: references bound with less confidence, same-name
 * calls whose receiver type is unknown in files that use the type, string literals that name the
 * member (`spyOn(x, 'name')`, `getattr(o, "name")`), and code the parser could not read. Each
 * edit is checked against the file as it is now (the old name must stand at that position).
 *
 * Nothing is written unless `apply` is set; the default is the list of edits.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { escapeRegExp } from '../util/regex.mjs';
import { confidenceLabel, familyOf } from '../index/resolver.mjs';
import { isConstructor, codeSpecForPath } from '../parse/languages.mjs';
import { prepareLanguage, parseSource } from '../parse/extract.mjs';
import { withinRoot } from '../util/paths.mjs';

const MEMBER = new Set(['method', 'property', 'field']);
const PACKAGE_SCOPED = new Set(['go', 'java', 'kotlin', 'scala', 'csharp']);
const TYPE_KINDS = new Set(['class', 'interface', 'enum', 'record', 'struct', 'trait', 'object', 'annotation']);
/** The files that see a top-level definition without importing it: its package's, in the languages that scope a name by package (in Go the directory). */
function packageFiles(intel, s) {
    if (!PACKAGE_SCOPED.has(s.lang)) return [];
    const pkg = intel.store.get('SELECT package FROM files WHERE id = ?', s.file_id)?.package ?? null, dir = path.posix.dirname(s.path);
    return intel.store.all('SELECT path, package FROM files WHERE lang = ?', s.lang)
        .filter(f => (s.lang === 'go' || pkg == null ? path.posix.dirname(f.path) === dir : f.package === pkg)).map(f => f.path);
}
// a definition of the file's (or package's) own scope: a Go method has no parent and is still a member of its receiver's type
const isTopLevel = (s) => s.parent_id == null && !MEMBER.has(s.kind) && s.kind !== 'constructor';
const ECMA = new Set(['javascript', 'typescript', 'tsx']);
const words = (s) => new Set(s.split(/\s+/));

// Reserved words per language family (a definition cannot be called one of them). Compact on purpose:
// the words a grammar reserves, not the contextual ones (`type`, `get`, `async` in JS are fine as names).
const JS_WORDS = words('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static await implements interface package private protected public arguments eval');
const C_WORDS = words('auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while');
const RESERVED = {
    javascript: JS_WORDS, typescript: JS_WORDS, tsx: JS_WORDS, vue: JS_WORDS, svelte: JS_WORDS,
    python: words('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'),
    go: words('break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var _'),
    java: words('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null _'),
    rust: words('as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn abstract become box do final macro override priv typeof unsized virtual yield try _'),
    csharp: words('abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while'),
    kotlin: words('as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while'),
    scala: words('abstract case catch class def do else extends false final finally for forSome if implicit import lazy match new null object override package private protected return sealed super this throw trait true try type val var while with yield'),
    php: words('abstract and array as break callable case catch class clone const continue declare default die do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield'),
    ruby: words('BEGIN END alias and begin break case class def defined? do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield'),
    c: C_WORDS,
    cpp: new Set([...C_WORDS, ...words('alignas alignof and and_eq asm bitand bitor bool catch class compl concept consteval constexpr constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export false friend mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public reinterpret_cast requires static_assert static_cast template this thread_local throw true try typeid typename using virtual wchar_t xor xor_eq')]),
};

// Names a file can use without defining them (builtins, globals, the prelude): a definition given one of these would take over
// those uses. Compact on purpose, the names code actually calls.
const PY_BUILTINS = words('abs all any bin bool breakpoint bytearray bytes callable chr classmethod compile complex delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip Exception BaseException ValueError TypeError KeyError IndexError AttributeError RuntimeError StopIteration NotImplementedError OSError IOError');
const JS_GLOBALS = words('console Promise Object Array String Number Boolean Symbol BigInt Map Set WeakMap WeakSet JSON Math Date Error TypeError RangeError RegExp Reflect Proxy parseInt parseFloat isNaN isFinite setTimeout setInterval clearTimeout clearInterval queueMicrotask structuredClone fetch URL URLSearchParams TextEncoder TextDecoder Buffer window document globalThis process require module exports undefined NaN Infinity');
const BUILTINS = {
    python: PY_BUILTINS, javascript: JS_GLOBALS, typescript: JS_GLOBALS, tsx: JS_GLOBALS, vue: JS_GLOBALS, svelte: JS_GLOBALS,
    go: words('append cap clear close complex copy delete imag len make max min new panic print println real recover nil true false iota error any bool byte rune string int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 complex64 complex128'),
    rust: words('Some None Ok Err Vec String Box Option Result Default Clone Copy Drop Fn FnMut FnOnce Iterator IntoIterator Into From ToString ToOwned Send Sync Sized drop'),
    java: words('String Object Integer Long Double Float Boolean Character Byte Short Math System Thread Exception RuntimeException Override Deprecated'),
};

/** Why `name` cannot name a definition in this language, or null. A trailing `?`/`!` only exists in Ruby; `$` in a name only in the languages that allow it; `#n` for a member that is private already. */
function nameProblem(lang, name, isPrivate) {
    if (isPrivate && name.startsWith('#')) name = name.slice(1);
    const dollar = ['javascript', 'typescript', 'tsx', 'vue', 'svelte', 'java', 'scala'].includes(lang) ? '$' : '';
    const re = new RegExp(`^[A-Za-z_${dollar}][\\w${dollar}]*${lang === 'ruby' ? '[?!]?' : ''}$`);
    if (!re.test(name)) return `Not a name in ${lang ?? 'this language'}: ${name}`;
    const set = RESERVED[lang];
    if (set && (lang === 'php' ? [...set].includes(name.toLowerCase()) : set.has(name))) return `${name} is a reserved word in ${lang}; it cannot name a definition.`;
    return null;
}

/** Bring the index up to date with the working tree before anything is read from it (a full reconcile, like ensureFresh's sweep). */
async function reconcile(intel) {
    if (intel.indexing) await intel.indexing;
    intel.dirty.clear();
    const p = intel.ix.sync();
    intel.indexing = p;
    try { await p; } finally { if (intel.indexing === p) intel.indexing = null; }
    intel.lastSweep = Date.now();
}

/**
 * Write `bytes` to `abs` through a temporary file in the same directory (the mode is kept). The temporary name is random and
 * created exclusively, never through a link (a repository could plant one at a name it can guess), and the target is checked
 * to still be a regular file just before the temporary takes its place.
 */
function writeAtomic(abs, bytes, mode) {
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0 } = fs.constants;
    let tmp = null, fd = null;
    for (let k = 0; fd == null; k++) {
        tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.gi-rename-${crypto.randomBytes(8).toString('hex')}.tmp`);
        try { fd = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600); }
        catch (e) { if (e.code !== 'EEXIST' || k >= 8) throw e; }
    }
    try {
        fs.writeSync(fd, bytes);
        fs.fchmodSync(fd, mode);
        fs.closeSync(fd); fd = null;
        if (!fs.lstatSync(abs).isFile()) throw Object.assign(new Error(`${path.basename(abs)} stopped being a regular file`), { code: 'ENOTFILE' });
        fs.renameSync(tmp, abs);
    } catch (e) {
        if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ }
        try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ }
        throw e;
    }
}

/** The definitions that have to change name together: overloads, and for a member its whole family. */
function family(intel, sym) {
    const ids = new Map([[sym.id, { sym, how: 'the definition' }]]);
    const queue = [sym];
    while (queue.length) {
        const s = queue.shift();
        for (const id of intel.overloads(s)) if (!ids.has(id)) { const o = intel.sym(id); if (o) { ids.set(id, { sym: o, how: 'overload' }); queue.push(o); } }
        // Rust: a trait's method and its `fn` in each `impl Trait for X` are one name
        for (const m of intel.traitFamily?.(s) ?? []) if (!ids.has(m.id)) { ids.set(m.id, { sym: m, how: m.parent_id != null && intel.sym(m.parent_id)?.kind === 'trait' ? 'the trait method it implements' : 'implements the same trait method' }); queue.push(m); }
        for (const m of merged(intel, s)) if (!ids.has(m.id)) { ids.set(m.id, { sym: m, how: 'declared under the same name' }); queue.push(m); }
        for (const m of twins(intel, s)) if (!ids.has(m.id)) { ids.set(m.id, { sym: m, how: s.lang === 'go' ? 'the same function, for another platform' : 'its declaration or definition in another file' }); queue.push(m); }
        if (!MEMBER.has(s.kind) || s.is_static) continue;
        const { up, down } = intel.methodFamily(s);
        // (PHP: `$go` and `go()` are two names)
        const other = (m) => s.lang === 'php' && (m.kind === 'method') !== (s.kind === 'method');
        for (const list of [up, down]) for (let k = list.length - 1; k >= 0; k--) if (other(list[k])) list.splice(k, 1);
        for (const m of up) if (!ids.has(m.id)) { ids.set(m.id, { sym: m, how: 'declared in a supertype' }); queue.push(m); }
        for (const m of down) if (!ids.has(m.id)) { ids.set(m.id, { sym: m, how: 'overrides it' }); queue.push(m); }
        for (const { sym: m, by } of joined(intel, s)) if (!ids.has(m.id) && !other(m)) { ids.set(m.id, { sym: m, how: `one method in ${by}` }); queue.push(m); }
    }
    return ids;
}

/** TypeScript: what a file declares under one name is one name: a type and a value (`const User = …; type User = …`), a function and its namespace. */
function merged(intel, s) {
    if (!ECMA.has(s.lang) || !isTopLevel(s)) return [];
    return intel.store.all('SELECT id FROM symbols WHERE file_id = ? AND name = ? AND parent_id IS NULL AND id != ?', s.file_id, s.name, s.id).map(r => intel.sym(r.id));
}

/** The members a subtype makes one of: `class Impl extends Mem implements Store {}` has `Store.get` satisfied by `Mem.get`, which knows nothing of `Store`. */
function joined(intel, s) {
    const type = intel.ix.resolver.enclosingType(s.id);
    if (type?.id == null) return [];
    const out = [], seen = new Set([type.id]), queue = [type.id];
    while (queue.length && seen.size < 400) for (const { src_id: t } of intel.subtypes(queue.shift())) {
        if (seen.has(t)) continue;
        seen.add(t); queue.push(t);
        for (const id of intel.ix.resolver.mro(t)) if (id !== t && id !== type.id) for (const m of intel.store.all('SELECT id FROM symbols WHERE parent_id = ? AND name = ? AND kind = ? AND is_static = 0', id, s.name, s.kind)) out.push({ sym: intel.sym(m.id), by: intel.sym(t).name });
    }
    return out;
}

/** The same definition written in another file: a C or C++ prototype in a header the source file includes, a Go function declared once per platform. */
function twins(intel, s) {
    if (!['c', 'cpp', 'go'].includes(s.lang)) return [];
    const same = intel.store.all('SELECT s.id, s.file_id, f.path, f.package FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qname = ? AND s.kind = ? AND s.file_id != ? AND f.lang IN (?, ?)', s.qname, s.kind, s.file_id, ...(s.lang === 'go' ? ['go', 'go'] : ['c', 'cpp']));
    const pkg = intel.store.get('SELECT package FROM files WHERE id = ?', s.file_id)?.package ?? null;
    const includes = (a, b) => intel.store.get('SELECT 1 FROM imports WHERE file_id = ? AND target_file_id = ?', a, b);
    return same.filter(o => (s.lang === 'go' ? path.posix.dirname(o.path) === path.posix.dirname(s.path) && (o.package ?? null) === pkg : includes(s.file_id, o.file_id) || includes(o.file_id, s.file_id))).map(o => intel.sym(o.id));
}

// the languages that name a constructor after its class
const NAMED_CONSTRUCTORS = new Set(['java', 'csharp', 'cpp']);
/** The constructors (and the C++ destructor) of a class, and what C++ writes `Class::member`: each holds the class's name. */
function namesakes(intel, s) {
    if (!NAMED_CONSTRUCTORS.has(s.lang) || !TYPE_KINDS.has(s.kind)) return [];
    return intel.store.all('SELECT s.id, s.name, s.name_line, s.name_col, s.parent_id, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.owner = ? OR s.owner LIKE ? OR s.parent_id = ?', s.name, `%.${s.name}`, s.id)
        .filter(m => m.parent_id === s.id || (m.parent_id == null && intel.ix.resolver.enclosingType(m.id)?.id === s.id));
}

// methods Go's standard library calls through its own interfaces: nothing in the code says that a type is meant for one
const GO_INTERFACES = words('Error String GoString Format Read Write Close Seek ReadAt WriteAt ReadFrom WriteTo ReadByte WriteByte ReadRune WriteString Len Less Swap Push Pop ServeHTTP Header WriteHeader Hijack Flush Open Stat ReadDir ReadFile Handle Enabled WithAttrs WithGroup LogValue Accept RoundTrip Unwrap Is As MarshalJSON UnmarshalJSON MarshalText UnmarshalText MarshalBinary UnmarshalBinary MarshalYAML UnmarshalYAML Scan Value Lock Unlock Set Network Deadline Done Err');

/** Names the language itself calls: `__len__`, `toString()`, what is marked as an override of something the repository does not declare. */
function calledByLanguage(intel, s) {
    if (s.name === 'main' && s.kind === 'function' && ['c', 'cpp', 'go', 'rust', 'kotlin'].includes(s.lang)) return 'a program starts at `main`: that name has to stay';
    if (!MEMBER.has(s.kind)) return s.lang === 'python' && /^__\w+__$/.test(s.name) ? `Python itself reads \`${s.name}\`: that name has to stay` : null;
    if ((s.lang === 'python' || s.lang === 'php') && /^__\w+/.test(s.name) && (s.lang === 'php' || s.name.endsWith('__'))) return `${s.lang === 'php' ? 'PHP' : 'Python'} itself calls \`${s.name}\`: that name has to stay`;
    if (ECMA.has(s.lang) && /^(toString|toJSON|valueOf|toLocaleString)$/.test(s.name)) return `JavaScript itself calls \`${s.name}\`: that name has to stay`;
    if (s.lang === 'java' && /^(toString|equals|hashCode)$/.test(s.name)) return `Java itself calls \`${s.name}\`: that name has to stay`;
    if (!['java', 'kotlin', 'csharp', 'scala', 'swift'].includes(s.lang) || s.kind !== 'method' && s.kind !== 'property') return null;
    const head = (intel.fileLines(s.path) ?? []).slice(s.start_line - 1, s.name_line).join('\n');
    const mark = /(?:^|\s)(@Override|override|operator)\b/.exec(head.slice(0, head.lastIndexOf(s.name)))?.[1];
    return mark && !intel.methodFamily(s).up.length ? `it is marked \`${mark}\` and nothing in the repository declares it: a library or the language does, and that name has to stay` : null;
}

/** The types outside the repository that may be what requires a method: those its class says it extends or implements and the index does not have. */
function outsideContracts(intel, s) {
    return declaredOutside(intel, s) ?? calledByLanguage(intel, s);
}
function declaredOutside(intel, s) {
    if (s.kind !== 'method' || s.is_static) return null;
    if (s.lang === 'go') return GO_INTERFACES.has(s.name) ? `the standard library calls a method \`${s.name}\` through an interface of its own (fmt, io, sort, net/http…)` : null;
    const type = intel.ix.resolver.enclosingType(s.id), parse = (x) => { try { return JSON.parse(x ?? '[]') ?? []; } catch { return []; } };
    const bases = s.lang === 'rust' ? parse(s.bases) : type?.id != null ? parse(intel.sym(type.id)?.bases) : [];
    const out = [].concat(bases).filter(b => typeof b === 'string' && intel.ix.resolver.resolveTypeName(b, s.file_id)?.id == null);
    if (!out.length) return null;
    const names = out.slice(0, 3).join(', ');
    return `${s.lang === 'rust' ? `it is in the \`impl\` of ${names}` : `${type.name} extends or implements ${names}`}, which is outside the repository: if ${names} declares \`${s.name}\`, that name has to stay`;
}

/** Is position `at` of a line inside a string literal (`from './parse'` names a file, not the definition)? */
function inString(line, at) {
    let quote = null;
    for (let k = 0; k < at; k++) {
        const ch = line[k];
        if (quote) { if (ch === '\\') k++; else if (ch === quote) quote = null; }
        else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    }
    return quote !== null;
}

/** Column of `name` on a line at or nearest to `col`, as a whole word; -1 when it is not there. */
function nameAt(line, name, col, php = false) {
    if (line == null) return -1;
    const word = (i) => i >= 0 && line.startsWith(name, i) && !(php ? /\w/ : /[\w$]/).test(line[i - 1] ?? '') && !/[\w$]/.test(line[i + name.length] ?? '');
    if (word(col)) return col;
    const re = new RegExp(`(?<![\\w${php ? '' : '$'}])${escapeRegExp(name)}(?![\\w$])`, 'g');
    const hits = [...line.matchAll(re)].map(m => m.index);
    return hits.length === 1 ? hits[0] : -1;
}

/** Members named `newName` in the supertypes and subtypes of the type that owns `sym` (an override one would now silently create or hide). */
function hierarchyClashes(intel, sym, newName) {
    const type = intel.ix.resolver.enclosingType(sym.id);
    if (type?.id == null) return [];
    const types = new Set(intel.ix.resolver.mro(type.id).filter(id => id !== type.id));
    let frontier = [type.id];
    for (let depth = 0; depth < 8 && frontier.length; depth++) {
        const next = [];
        for (const tid of frontier) for (const { src_id } of intel.subtypes(tid)) {
            if (src_id !== type.id && !types.has(src_id)) { types.add(src_id); next.push(src_id); }
        }
        frontier = next;
    }
    const out = [];
    for (const id of types) {
        for (const c of intel.store.all('SELECT s.qname, s.start_line, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.parent_id = ? AND s.name = ?', id, newName)) out.push({ qname: c.qname, path: c.path, line: c.start_line, why: `${c.qname} (${c.path}:${c.start_line}) already declares ${newName} in a supertype or subtype of ${sym.qname}; it would override or hide it` });
    }
    return out;
}

/** Is the object an assignment to the CommonJS export list (`module.exports = { a, b }`)? A shorthand there is the exported name, so it follows the rename. */
function isCjsExportList(obj) {
    const asg = obj?.parent;
    return asg?.type === 'assignment_expression' && ['module.exports', 'exports'].includes(asg.childForFieldName('left')?.text) && asg.childForFieldName('right')?.id === obj.id;
}

/**
 * @param {import('./intel.mjs').CodeIntel} intel
 * @param {{ symbol: string, newName: string, apply?: boolean, minConf?: number, includeTests?: boolean }} opts
 */
export async function renameSymbol(intel, { symbol, newName, apply = false, minConf = 0.9 }) {
    // every query below reads the index: it has to match the files first (a stale line/column would point at another token)
    await reconcile(intel);
    newName = String(newName ?? '');
    if (!newName) return { error: `Not a name: ${newName}` };
    const found = intel.findSymbols(symbol, { limit: 8 });
    if (!found.matches.length) return { error: `No definition matches "${symbol}".${found.sameName?.length ? ` Definitions of that name: ${found.sameName.slice(0, 5).map(s => `${s.qname} (${s.path}:${s.start_line})`).join(', ')}.` : ''}` };
    const sym = found.matches[0];
    // several definitions of one name and nothing that says which: do not guess what to rename
    const others = found.matches.slice(1).filter(m => m.qname !== sym.qname || m.path !== sym.path);
    if (others.length && found.how === 'name') return { error: `"${symbol}" names ${found.matches.length} definitions; say which one (Class.member or path:Name): ${found.matches.slice(0, 6).map(s => `${s.qname} (${s.path}:${s.start_line})`).join(', ')}.` };
    const bad = nameProblem(codeSpecForPath(sym.path)?.id ?? sym.lang, newName, sym.name.startsWith('#'));
    if (bad) return { error: bad };
    if (sym.name === newName) return { error: `${sym.qname} is already called ${newName}.` };
    if (isConstructor(sym) || (NAMED_CONSTRUCTORS.has(sym.lang) && sym.kind === 'method' && sym.owner?.split('.').pop() === sym.name.replace('~', '')) || sym.kind === 'section' || sym.kind === 'selector') return { error: `${sym.qname} is a ${sym.kind}; it has no name of its own to change.` };

    const fam = family(intel, sym);
    const old = sym.name;
    const edits = new Map();     // `${path}:${line}:${col}` -> { path, line, col, what, repl?, src? }
    const skipped = [];          // { path, line, why }
    const unverified = [];       // edits the index wants that do not hold in the file: a write would be partial
    const lineOf = (p, line) => intel.fileLines(p)?.[line - 1];
    // a use under a name given on the way holds that name, not the old one, and stays as it is: one the file imports it by
    // (`import { old as fmt }`, `import fmt from './old'`), or one a module hands it on as (`export { old as fmt }`, `exports.fmt = old`)
    const localNames = new Map(), handedOn = new Set([old]);
    for (const n of handedOn) if (n !== 'default') for (const r of intel.store.all('SELECT DISTINCT local, reexport FROM imports WHERE imported = ?', n)) for (const x of [r.local, r.reexport]) if (x) handedOn.add(x);
    const importedBy = (p) => localNames.get(p) ?? localNames.set(p, intel.store.all('SELECT i.local, i.imported FROM imports i JOIN files f ON f.id = i.file_id WHERE f.path = ? AND i.local IS NOT NULL AND i.source IS NOT NULL', p)).get(p);
    const underAlias = (p, text, col) => {
        const word = /^[\w$]+/.exec(text?.slice(col) ?? '')?.[0];
        return !!word && word !== old && (handedOn.has(word) || importedBy(p).some(r => r.local === word));
    };
    // …which may be the old name itself: `import old from './file'` names the default export as the importer likes
    const itsOwnName = (p) => ECMA.has(codeSpecForPath(p)?.id) && importedBy(p).some(r => r.local === old && r.imported !== old) && !importedBy(p).some(r => r.local === old && r.imported === old);
    // …or the name an index file gives it (`export { default as old } from './file'`), which whoever imports it from there writes
    const fileRecs = new Map(), given = new Map();
    const recsOf = (id) => fileRecs.get(id) ?? fileRecs.set(id, intel.store.all('SELECT f.path, i.line, i.source, i.imported, i.local, i.reexport, i.target_file_id FROM imports i JOIN files f ON f.id = i.file_id WHERE i.file_id = ?', id)).get(id);
    const givenBy = (id) => {
        if (given.has(id)) return given.get(id);
        given.set(id, null);
        const recs = recsOf(id), onward = (r) => (r.imported !== old ? r : r.target_file_id != null ? givenBy(r.target_file_id) : null);
        let by = null;
        const listed = recs.find(r => r.reexport === old && r.imported);
        const own = () => intel.store.get('SELECT 1 FROM symbols WHERE file_id = ? AND name = ? AND parent_id IS NULL', id, old);
        if (listed) by = listed.source != null || listed.imported !== old ? onward(listed) : own() ? null : ((r) => r && onward(r))(recs.find(r => r.source != null && r.local === old)) ?? null;
        else if (!own()) { const star = recs.find(r => r.reexport === '*' && r.target_file_id != null && intel.ix.resolver.exportedFrom(r.target_file_id, old).length); by = star ? givenBy(star.target_file_id) : null; }
        given.set(id, by);
        return by;
    };
    const givenIn = new Map(), givers = new Map(); // a file → does it import the name from such an index file?
    const importsGiven = (p) => {
        if (!givenIn.has(p)) {
            const by = !ECMA.has(codeSpecForPath(p)?.id) ? null : intel.store.all('SELECT i.target_file_id FROM imports i JOIN files f ON f.id = i.file_id WHERE f.path = ? AND i.local = ? AND i.imported = ? AND i.target_file_id IS NOT NULL', p, old, old).map(r => givenBy(r.target_file_id)).find(Boolean);
            givenIn.set(p, !!by);
            if (by) givers.set(`${by.path}:${by.line}`, by);
        }
        return givenIn.get(p);
    };
    const add = (p, line, col, what, extra = {}) => {
        const at = nameAt(lineOf(p, line), old, col, sym.lang === 'php' && MEMBER.has(sym.kind)); // (`public $port`)
        if (at < 0 && underAlias(p, lineOf(p, line), col)) return;
        if (at < 0) { const why = `the index expected \`${old}\` here and the file has something else`; skipped.push({ path: p, line, why }); unverified.push({ path: p, line, why }); return; }
        const key = `${p}:${line}:${at}`;
        if (!edits.has(key)) edits.set(key, { path: p, line, col: at, what, ...extra });
    };
    // an edit found in the text itself (a closing tag, an export statement): exactly at `col`, or it does not hold
    const put = (p, line, col, what) => {
        if (!lineOf(p, line)?.startsWith(old, col)) { const why = `the index expected \`${old}\` here and the file has something else`; skipped.push({ path: p, line, why }); unverified.push({ path: p, line, why }); return; }
        const key = `${p}:${line}:${col}`;
        if (!edits.has(key)) edits.set(key, { path: p, line, col, what });
    };

    // a name that is taken where the new one would live
    const conflicts = [];
    const conflict = (c) => { if (!conflicts.some(x => x.path === c.path && x.line === c.line && x.qname === c.qname)) conflicts.push(c); };
    for (const { sym: s } of fam.values()) {
        const goMethod = s.parent_id == null && s.lang === 'go' && MEMBER.has(s.kind);
        const recvQ = goMethod && s.qname.endsWith(`.${old}`) ? s.qname.slice(0, -old.length) + newName : null;
        const clash = s.parent_id != null
            ? intel.store.all('SELECT qname, start_line FROM symbols WHERE parent_id = ? AND name = ?', s.parent_id, newName)
            // a Go method clashes with what its receiver type already has of that name, in any file of the package
            : goMethod ? (recvQ ? intel.store.all(`SELECT s.qname, s.start_line, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qname = ? AND f.lang = 'go'`, recvQ)
                .filter(c => path.posix.dirname(c.path) === path.posix.dirname(s.path)) : [])
                : intel.store.all(`SELECT qname, start_line FROM symbols WHERE file_id = ? AND parent_id IS NULL AND name = ? AND kind NOT IN ('method', 'field', 'property', 'constructor')`, s.file_id, newName);
        for (const c of clash) conflict({ qname: c.qname, path: c.path ?? s.path, line: c.start_line });
        // Go and Java/Kotlin scope a top-level name by package (in Go the directory): another file of the package can hold the name
        if (isTopLevel(s) && PACKAGE_SCOPED.has(s.lang)) {
            const pkg = intel.store.get('SELECT package FROM files WHERE id = ?', s.file_id)?.package ?? null, dir = path.posix.dirname(s.path);
            for (const c of intel.store.all(`SELECT s.qname, s.start_line, f.path, f.package FROM symbols s JOIN files f ON f.id = s.file_id
                WHERE s.parent_id IS NULL AND s.name = ? AND s.kind NOT IN ('method', 'field', 'property', 'constructor') AND f.lang = ? AND f.id != ?`, newName, s.lang, s.file_id)) {
                const same = s.lang === 'go' ? path.posix.dirname(c.path) === dir && (c.package ?? null) === pkg : pkg != null ? c.package === pkg : path.posix.dirname(c.path) === dir;
                if (same) conflict({ qname: c.qname, path: c.path, line: c.start_line, why: `${c.qname} (${c.path}:${c.start_line}) already declares ${newName} in the same package as ${s.qname}` });
            }
        }
        // a Java top-level type named like its file is the file's public class: the file would have to be renamed too, which this does not do
        if (isTopLevel(s) && s.lang === 'java' && TYPE_KINDS.has(s.kind) && path.posix.basename(s.path) === `${old}.java`) {
            conflict({ qname: `${newName}.java`, path: s.path, line: s.start_line, why: `${s.qname} is the class ${s.path} is named after; Java needs the file renamed to ${newName}.java as well, which a rename here does not do (rename the file, then the class)` });
        }
        // a member also clashes with one of that name up or down its type hierarchy: it would override or hide it
        if (MEMBER.has(s.kind)) for (const c of hierarchyClashes(intel, s, newName)) conflict(c);
    }

    // definitions
    for (const { sym: s, how } of fam.values()) add(s.path, s.name_line, s.name_col, how, { declares: true });
    // …with what is named after a class: `Node(int v)`, `~Node()`, `void Node::go()`
    for (const { sym: s } of fam.values()) for (const m of namesakes(intel, s)) {
        const text = lineOf(m.path, m.name_line) ?? '';
        if (m.name === old || m.name === `~${old}`) put(m.path, m.name_line, m.name === old ? m.name_col : text.indexOf(old, m.name_col), m.name === old ? 'constructor' : 'destructor');
        const before = s.lang === 'cpp' ? /([A-Za-z_]\w*)\s*(<[^<>]*>)?\s*::\s*$/.exec(text.slice(0, m.name_col)) : null;
        if (before?.[1] === old) put(m.path, m.name_line, before.index, 'its class');
    }
    // (the destructor a C++ class only declares is no definition of its own)
    for (const { sym: s } of fam.values()) if (s.lang === 'cpp' && TYPE_KINDS.has(s.kind)) for (let k = s.start_line; k <= s.end_line; k++) {
        const m = new RegExp(`~\\s*(${escapeRegExp(old)})\\s*\\(`, 'd').exec(lineOf(s.path, k) ?? '');
        if (m) put(s.path, k, m.indices[1][0], 'destructor');
    }

    // `@old.setter` / `@old.getter` / `@old.deleter` above a redefinition of a Python property name the property: part of the definition
    for (const { sym: s } of fam.values()) {
        if (s.lang !== 'python') continue;
        const lines = intel.fileLines(s.path) ?? [];
        for (let k = s.name_line - 1; k >= Math.max(1, s.name_line - 8); k--) {
            const text = lines[k - 1] ?? '';
            if (!text.trim() || /^\s*(async\s+)?(def|class)\b/.test(text)) break;
            const m = new RegExp(`^(\\s*@)${escapeRegExp(old)}(?=\\.(?:setter|getter|deleter)\\b)`).exec(text);
            if (m) put(s.path, k, m[1].length, 'decorator');
        }
    }

    // references bound to any of them
    const ids = [...fam.keys()];
    const marks = ids.map(() => '?').join(',');
    const rows = intel.store.all(`SELECT r.line, r.col, r.kind, r.conf, r.recv, r.src_id, r.dst_id, f.path, f.is_test FROM refs r JOIN files f ON f.id = r.file_id
        WHERE r.dst_id IN (${marks}) AND (r.recv_type IS NULL OR r.recv_type != '~structural') ORDER BY f.is_test, f.path, r.line, r.col`, ...ids);
    for (const r of rows) {
        if (r.recv == null && !MEMBER.has(fam.get(r.dst_id).sym.kind) && (itsOwnName(r.path) || importsGiven(r.path))) continue;
        if (r.conf >= minConf) add(r.path, r.line, r.col, r.kind, { src: r.src_id, recv: r.recv, member: MEMBER.has(fam.get(r.dst_id).sym.kind) });
        else skipped.push({ path: r.path, line: r.line, why: `bound with ${confidenceLabel(r.conf)} confidence${r.recv ? ` (receiver \`${r.recv}\`)` : ''}`, text: lineOf(r.path, r.line)?.trim() });
    }

    // import and re-export statements that name a top-level definition (or a type's static owner)
    const top = [...fam.values()].map(f => f.sym).filter(isTopLevel);
    const elsewhere = new Set(), foreign = []; // `path:line` of the imports of that name that lead to something else; those that lead nowhere the index knows
    {
        const resolver = intel.ix.resolver;
        // the path an import writes where it does not name a file: the package, and the types or modules the definition is in
        const SEP = { php: '\\', rust: '::' };
        const places = new Map([...fam.values()].map(({ sym: s }) => {
            const sep = SEP[s.lang] ?? '.', pkg = s.lang === 'rust' ? null : intel.store.get('SELECT package FROM files WHERE id = ?', s.file_id)?.package;
            return [s.id, [pkg, ...(s.qname.endsWith(old) ? s.qname.slice(0, -old.length).split('.') : [])].filter(Boolean).join(sep)];
        }));
        const leadsTo = (imp) => [...fam.values()].map(f => f.sym).filter(s => {
            if (imp.lang === 'rust' && s.lang === 'rust' && resolver.usedInPlace(imp.file_id, imp) === s.id) return true;
            if (s.lang === 'rust' && s.parent_id != null && imp.target_file_id === s.file_id) return ('::' + imp.source).endsWith('::' + places.get(s.id));
            return imp.target_file_id == null && imp.target_dir == null && s.lang === imp.lang && places.get(s.id) && imp.source === places.get(s.id) && !(isTopLevel(s) ? false : MEMBER.has(s.kind) && !s.is_static && s.lang === 'java');
        });
        const imps = intel.store.all(`SELECT i.file_id, f.path, f.lang, i.line, i.source, i.imported, i.local, i.reexport, i.target_file_id, i.target_dir FROM imports i JOIN files f ON f.id = i.file_id
            WHERE i.imported = ? AND i.source IS NOT NULL ORDER BY f.path, i.line`, old);
        for (const imp of imps) {
            const there = imp.target_file_id != null ? resolver.exportedFrom(imp.target_file_id, old) : [];
            const mine = there.some(id => fam.has(id)) ? [] : leadsTo(imp);
            if (!there.some(id => fam.has(id)) && !mine.length) {
                if (there.length || imp.target_dir != null || !top.length || familyOf(imp.lang) !== familyOf(sym.lang)) elsewhere.add(`${imp.path}:${imp.line}`);
                else foreign.push(imp);
                continue;
            }
            if (imp.target_file_id != null && ECMA.has(imp.lang)) { const by = givenBy(imp.target_file_id); if (by) { givers.set(`${by.path}:${by.line}`, by); elsewhere.add(`${imp.path}:${imp.line}`); continue; } }
            // one import for two overloads of which one keeps the name (Java `import static p.U.max`)
            const kept = mine.length ? intel.store.get(`SELECT start_line FROM symbols WHERE qname = ? AND file_id = ? AND id NOT IN (${ids.map(() => '?').join(',')})`, mine[0].qname, mine[0].file_id, ...ids) : null;
            if (kept) { skipped.push({ path: imp.path, line: imp.line, why: `imports ${old} for the other definition of ${mine[0].qname} too (line ${kept.start_line} of ${mine[0].path}), which keeps its name`, text: lineOf(imp.path, imp.line)?.trim() }); continue; }
            const lines = intel.fileLines(imp.path) ?? [];
            // the statement can span lines (`import {\n  a,\n  b,\n} from '…'`, or in Python a trailing backslash): to the line that closes it
            const python = imp.path.endsWith('.py');
            let end = imp.line;
            for (let depth = 0, k = imp.line; k <= Math.min(lines.length, imp.line + 60); k++) {
                const text = lines[k - 1] ?? '';
                depth += (text.match(/[({]/g) ?? []).length - (text.match(/[)}]/g) ?? []).length;
                end = k;
                if (depth <= 0 && !(python && /\\\s*$/.test(text))) break;
            }
            // (a path that ends in the name, `import a.load`: its last step)
            const re = new RegExp(mine.length ? `(?<![\\w$])${escapeRegExp(old)}(?![\\w$]|\\s*(?:\\.|::|\\\\))` : `(?<![\\w$.])${escapeRegExp(old)}(?![\\w$])`, 'g');
            const found = [];
            for (let k = imp.line; k <= end; k++) for (const m of (lines[k - 1] ?? '').matchAll(re)) found.push({ k, m, step: /^\s*::/.test(lines[k - 1].slice(m.index + old.length)) });
            // the module may be called like what is imported from it (`from load import load`, `use parse::parse`): the file keeps its name
            const last = imp.lang === 'rust' && found.some(x => !x.step), from = python ? /^\s*from\s.*?\simport\b/.exec(lines[imp.line - 1] ?? '')?.[0].length ?? 0 : 0;
            for (const { k, m, step } of found) {
                if (last && step || k === imp.line && m.index < from) continue;
                // the module path may hold the same word (`import { parse } from './parse'`): it names a file
                if (inString(lines[k - 1], m.index)) continue;
                const key = `${imp.path}:${k}:${m.index}`;
                edits.set(key, { path: imp.path, line: k, col: m.index, what: imp.reexport ? 're-export' : 'import', names: true });
            }
        }
    }

    // what the syntax tree knows and the index does not (JavaScript family): the closing tag of a JSX element, the export
    // statements of the defining file, and what a shorthand property means
    const topFiles = new Set(top.map(s => s.path));
    const ecmaFiles = new Set([...[...edits.values()].map(e => e.path), ...topFiles].filter(p => ECMA.has(codeSpecForPath(p)?.id) || codeSpecForPath(p)?.id === 'rust'));
    const keys = []; // where the old name stays as the key a value is handed out by (`{ old: new }`)
    for (const p of ecmaFiles) {
        const lines = intel.fileLines(p);
        const spec = codeSpecForPath(p);
        if (!lines) continue;
        let tree = null;
        try {
            const { parser } = await prepareLanguage(spec);
            tree = parseSource(spec, parser, lines.join('\n'));
            const root = tree.rootNode;
            for (const e of [...edits.values()].filter(x => x.path === p)) {
                const n = root.descendantForPosition({ row: e.line - 1, column: e.col });
                if (!n || n.text !== old) continue;
                // `{ old }` is a key and a value, or in a pattern a key and the name it is given: a member renamed is the key, anything
                // else the value. In an import (`const { old } = require(…)`) and in the CommonJS export list both follow
                const both = e.names || isCjsExportList(n.parent);
                if (/^shorthand_property_identifier(_pattern)?$/.test(n.type) && !both) {
                    if (e.member || (n.type.endsWith('_pattern') && !e.declares)) e.repl = `${newName}: ${old}`;
                    else { e.repl = `${old}: ${newName}`; keys.push(`${p}:${e.line}`); }
                } else if (n.parent?.type === 'pair' && n.parent.childForFieldName('value')?.id === n.id && n.parent.childForFieldName('key')?.text === old) keys.push(`${p}:${e.line}`);
                // Rust: `Sq { side }`, `let Sq { ref mut side } = s`
                if (n.type === 'shorthand_field_identifier' || n.parent?.type === 'shorthand_field_initializer') {
                    const from = n.type === 'shorthand_field_identifier' ? n.parent : n, lead = from.startPosition.row === n.startPosition.row ? from.text.slice(0, n.startIndex - from.startIndex) : '';
                    e.lead = lead;
                    e.repl = e.member ? `${newName}: ${lead}${old}` : `${old}: ${newName}`;
                }
                if (spec.id === 'rust') continue;
                // an opening JSX tag and its closing tag are one name
                let tag = n.parent;
                for (let k = 0; tag && k < 3 && !/^jsx_(opening|self_closing|closing)_element$/.test(tag.type); k++) tag = tag.parent;
                if (tag?.type === 'jsx_opening_element' && tag.parent?.type === 'jsx_element') {
                    const name = tag.childForFieldName('name'), close = tag.parent.childForFieldName('close_tag')?.childForFieldName('name');
                    if (name && close && n.startIndex >= name.startIndex && n.endIndex <= name.endIndex && name.startPosition.row === n.startPosition.row && close.startPosition.row === close.endPosition.row) {
                        put(p, close.startPosition.row + 1, close.startPosition.column + (n.startPosition.column - name.startPosition.column), 'closing tag');
                    }
                }
            }
            // the defining file's own export statements name the definition: `export default old`, `export { old }`, `export { old as alias }` (only
            // `old` changes: the alias is the exported name), `module.exports = { old }`
            if (topFiles.has(p)) for (const stmt of root.namedChildren) {
                const names = [];
                if (stmt.type === 'export_statement' && !stmt.childForFieldName('source')) {
                    const val = stmt.childForFieldName('value');
                    if (val?.type === 'identifier') names.push(val);
                    for (const c of stmt.namedChildren) if (c.type === 'export_clause') for (const sp of c.namedChildren) {
                        const nm = sp.type === 'export_specifier' ? sp.childForFieldName('name') : null;
                        if (nm && nm.type !== 'string') names.push(nm);
                    }
                } else if (stmt.type === 'expression_statement') {
                    const asg = stmt.namedChildren[0], obj = asg?.type === 'assignment_expression' ? asg.childForFieldName('right') : null;
                    if (obj?.type === 'object' && isCjsExportList(obj)) for (const c of obj.namedChildren) if (c.type === 'shorthand_property_identifier') names.push(c);
                    // `exports.old = old`: the property is the exported name too
                    const to = asg?.type === 'assignment_expression' ? asg.childForFieldName('left') : null;
                    if (obj?.type === 'identifier' && obj.text === old && to?.type === 'member_expression' && /^(module\.)?exports$/.test(to.childForFieldName('object')?.text)) names.push(to.childForFieldName('property'), obj);
                }
                for (const n of names) if (n.text === old) put(p, n.startPosition.row + 1, n.startPosition.column, 'export');
            }
        } catch { /* the tree is an addition: without it the edits stay what the index knows */ }
        finally { tree?.delete(); }
    }

    // a value handed out by a key that stays (`{ old: new }`) is still reached by that key: `width.old()`. By the name of a module
    // (`import * as ns`, `require(…)`) it is the export itself, which follows
    if (keys.length) for (const [k, e] of edits) {
        if (e.recv == null || e.member || !ECMA.has(codeSpecForPath(e.path)?.id) || importedBy(e.path).some(r => r.local === e.recv && r.imported === '*')) continue;
        edits.delete(k);
        skipped.push({ path: e.path, line: e.line, why: `reaches it by the key \`${old}\` it is handed out by (${keys[0]}), which keeps its name`, text: lineOf(e.path, e.line)?.trim() });
    }
    // a type from outside may be what gives the method its name
    for (const { sym: s } of fam.values()) { const why = outsideContracts(intel, s); if (why) skipped.push({ path: s.path, line: s.name_line, why }); }
    // a pytest fixture is asked for by the name of a parameter
    for (const { sym: s } of fam.values()) if (s.lang === 'python' && s.kind === 'function' && (intel.fileLines(s.path) ?? []).slice(Math.max(0, s.start_line - 6), s.name_line).some(l => /^\s*@.*\bfixture\b/.test(l))) {
        for (const f of intel.store.all(`SELECT s.sig, s.start_line, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.lang = 'python' AND s.kind IN ('function', 'method') AND s.sig LIKE ? ORDER BY f.path, s.start_line`, `%${old}%`)) {
            if (new RegExp(`[(,]\\s*${escapeRegExp(old)}\\s*[,:)=]`).test(f.sig)) skipped.push({ path: f.path, line: f.start_line, why: `asks for the fixture by its parameter \`${old}\``, text: lineOf(f.path, f.start_line)?.trim() });
        }
    }
    // Python and TypeScript: a class passed as a type that only describes its shape has to keep the names it asks for
    for (const { sym: s } of fam.values()) if (MEMBER.has(s.kind)) for (const { id } of intel.store.all('SELECT id FROM symbols WHERE name = ? AND id != ? AND parent_id IS NOT NULL', old, s.id)) {
        if (fam.has(id)) continue;
        const o = intel.sym(id);
        if (intel.fitsShape(s, o)) skipped.push({ path: o.path, line: o.start_line, why: `${o.qname} describes a shape ${intel.sym(s.parent_id).name} has: where one is passed as the other, both need the same name` });
    }
    // a call taken for a library's, in a file that uses the type
    if (MEMBER.has(sym.kind)) for (const r of intel.outsideNamed(sym, null).near) if (!edits.has(`${r.path}:${r.line}:${r.col}`)) skipped.push({ path: r.path, line: r.line, why: 'read as a call of something outside the repository', text: lineOf(r.path, r.line)?.trim() });
    for (const g of givers.values()) skipped.push({ path: g.path, line: g.line, why: `gives it the name ${old} itself; who imports it from there keeps writing ${old}`, text: lineOf(g.path, g.line)?.trim() });
    for (const i of foreign) if (!skipped.some(x => x.path === i.path && x.line === i.line)) skipped.push({ path: i.path, line: i.line, why: `imports ${old} from ${i.source}, which the index does not find here`, text: lineOf(i.path, i.line)?.trim() });

    // what a rename has to look at by hand
    const unbound = intel.unboundFor(sym.id);
    const unreadable = intel.filesWithParseErrors(old, { lang: null, max: 12 });

    // …or in a file that will come to use the new name: one that already declares or imports
    // something called that would end up with two bindings of it, or with calls that mean the other
    if (top.length) {
        const sites = new Map();
        for (const e of edits.values()) if (!sites.has(e.path)) sites.set(e.path, e.line);
        for (const [p, line] of sites) {
            const own = intel.store.all(`SELECT s.qname, s.start_line FROM symbols s JOIN files f ON f.id = s.file_id
                WHERE f.path = ? AND s.name = ? AND s.kind NOT IN ('method', 'field', 'property', 'constructor')`, p, newName);
            for (const c of own) if (!conflicts.some(x => x.path === p && x.line === c.start_line)) conflicts.push({ qname: c.qname, path: p, line: c.start_line });
            const imported = intel.store.get('SELECT i.line FROM imports i JOIN files f ON f.id = i.file_id WHERE f.path = ? AND i.local = ? LIMIT 1', p, newName);
            if (imported) conflicts.push({ qname: `${newName} (imported)`, path: p, line: imported.line ?? line });
        }
    }

    // a bare use of the old name (not after `.`, `->`, `::`) means whatever the new name is bound to where it stands: if the enclosing
    // definition already uses the new name as a bare identifier (a parameter, a local), the call would reach that instead
    const wordRe = new RegExp(`(?<![\\w$.])(?<!->)(?<!::)${escapeRegExp(newName)}(?![\\w$])`, 'g');
    const scanned = new Map();
    for (const e of edits.values()) {
        if (e.src == null) continue;
        const text = lineOf(e.path, e.line) ?? '';
        if (/(\.|->|::)\s*$/.test(text.slice(0, e.col))) continue;
        const enc = scanned.get(e.src) ?? scanned.set(e.src, intel.sym(e.src)).get(e.src);
        if (!enc) continue;
        const lines = intel.fileLines(enc.path) ?? [];
        for (let k = enc.start_line; k <= Math.min(enc.end_line, lines.length); k++) {
            const l = lines[k - 1] ?? '';
            if (/^\s*(\/\/|#|\*|\/\*)/.test(l)) continue;
            const hit = [...l.matchAll(wordRe)].find(m => !inString(l, m.index));
            if (hit) { conflict({ qname: `${newName} (in ${enc.qname})`, path: enc.path, line: k, why: `${newName} is already used as a name inside ${enc.qname} (${enc.path}:${k}), where ${old} is used at ${e.path}:${e.line}: the call would reach that instead` }); break; }
        }
    }

    // Go: the first letter decides who can see a name; an exported one made unexported breaks every other package that uses it
    if (sym.lang === 'go' && /^\p{Lu}/u.test(old) && !/^\p{Lu}/u.test(newName)) {
        const dirs = new Set([...fam.values()].map(f => path.posix.dirname(f.sym.path)));
        const outside = [...edits.values()].find(e => !dirs.has(path.posix.dirname(e.path)));
        if (outside) conflict({ qname: `${newName} (unexported)`, path: outside.path, line: outside.line, why: `${old} is exported and ${outside.path}:${outside.line} uses it from another package; ${newName} would be unexported there and not compile` });
    }

    // a builtin or global a file that will hold the new name already uses: a top-level definition called that takes the use over.
    // The files where the new name will be bound: the defining one and those that import it by name; in Go and Java every file
    // of the package. A keyword argument (`f(id=2)`) is no use of the name.
    const builtins = BUILTINS[codeSpecForPath(sym.path)?.id ?? sym.lang];
    if (top.length && builtins?.has(newName)) {
        const holders = new Set(top.map(s => s.path));
        for (const r of intel.store.all('SELECT DISTINCT f.path FROM imports i JOIN files f ON f.id = i.file_id WHERE i.imported = ? AND i.local = ?', old, old)) holders.add(r.path);
        for (const s of top) for (const p of packageFiles(intel, s)) holders.add(p);
        const kwarg = (l, at) => sym.lang === 'python' && /^\s*=(?!=)/.test(l.slice(at + newName.length)) && (l.slice(0, at).match(/\(/g) ?? []).length > (l.slice(0, at).match(/\)/g) ?? []).length;
        outer: for (const p of [...holders].sort()) {
            const lines = intel.fileLines(p) ?? [];
            for (let k = 0; k < lines.length; k++) {
                const l = lines[k];
                if (/^\s*(\/\/|#|\*|\/\*)/.test(l)) continue;
                if ([...l.matchAll(wordRe)].some(m => !inString(l, m.index) && !kwarg(l, m.index))) { conflict({ qname: `${newName} (builtin)`, path: p, line: k + 1, why: `${newName} is a builtin or global that ${p}:${k + 1} uses; a definition called ${newName} would take that use over` }); break outer; }
            }
        }
    }

    // string literals that name the member: not the ones at a position that is edited anyway (`__all__ = ["name"]`)
    const strings = intel.stringMentions(sym.id, { max: 40 }).filter(sm => {
        const hits = [...sm.text.matchAll(new RegExp(`(['"\`])(?:[\\w.]*\\.)?${escapeRegExp(old)}\\1`, 'g'))];
        if (!hits.length) return true;
        const raw = lineOf(sm.path, sm.line) ?? '';
        const at = [...raw.matchAll(new RegExp(`(['"\`])(?:[\\w.]*\\.)?${escapeRegExp(old)}\\1`, 'g'))];
        return !at.length || at.some(m => !edits.has(`${sm.path}:${sm.line}:${m.index + m[0].length - 1 - old.length}`));
    }).slice(0, 12);

    // the name where the index records nothing at all, in the files that use the definition (a function passed as a value,
    // `ns.old` through a namespace import, a method reference `T::old`): not edited, listed
    const mentions = [];
    let mentionsCut = 0;
    const bare = [];   // where the word stands alone, as a variable of that name would
    {
        const files = new Set([...edits.values()].map(e => e.path));
        const famSyms = [...fam.values()].map(f => f.sym);
        const fileIds = [...new Set(famSyms.map(s => s.file_id))], parentIds = [...new Set(famSyms.map(s => s.parent_id).filter(x => x != null))];
        const qs = (a) => a.map(() => '?').join(',');
        for (const r of intel.store.all(`SELECT DISTINCT f.path FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id IN (${qs(fileIds)})`, ...fileIds)) files.add(r.path);
        // (and what reaches it through a file that hands it on: `export * as api from './a'`)
        for (let hand = fileIds, depth = 0, met = new Set(fileIds); hand.length && depth < 6 && ECMA.has(sym.lang); depth++) {
            hand = intel.store.all(`SELECT DISTINCT i.file_id AS id FROM imports i WHERE i.reexport IS NOT NULL AND i.target_file_id IN (${qs(hand)})`, ...hand).map(r => r.id).filter(id => !met.has(id) && met.add(id)).slice(0, 400);
            if (hand.length) for (const r of intel.store.all(`SELECT DISTINCT f.path FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_file_id IN (${qs(hand)})`, ...hand)) files.add(r.path);
        }
        const dirs = [...new Set(famSyms.filter(s => s.lang === 'go').map(s => path.posix.dirname(s.path)))];
        if (dirs.length) for (const r of intel.store.all(`SELECT DISTINCT f.path FROM imports i JOIN files f ON f.id = i.file_id WHERE i.target_dir IN (${qs(dirs)})`, ...dirs)) files.add(r.path);
        if (parentIds.length) for (const r of intel.store.all(`SELECT DISTINCT f.path FROM refs r JOIN files f ON f.id = r.file_id WHERE r.dst_id IN (${qs(parentIds)})`, ...parentIds)) files.add(r.path);
        for (const s of famSyms) if (isTopLevel(s)) for (const p of packageFiles(intel, s)) files.add(p);
        // the headers a C or C++ file includes hold its prototypes, and what includes those can use it
        for (const s of famSyms) if (s.lang === 'c' || s.lang === 'cpp') for (const r of intel.store.all('SELECT DISTINCT f.path FROM imports i JOIN files f ON f.id = i.target_file_id WHERE i.file_id = ?', s.file_id)) files.add(r.path);
        const listed = new Set([...skipped, ...unbound.plausible, ...strings, ...unreadable].map(x => `${x.path}:${x.line}`));
        const oldRe = new RegExp(`(?<![\\w$])${escapeRegExp(old)}(?![\\w$])`, 'g');
        // where the index does know what the name means: a reference bound (to it, or to another definition) or a definition, by the
        // position of the name, since another use of it can stand on the same line; an import, by its line
        const known = (p) => ({
            at: new Set(intel.store.all(`SELECT r.line, r.col FROM refs r JOIN files f ON f.id = r.file_id WHERE f.path = ? AND r.name = ? AND r.dst_id IS NOT NULL
                UNION SELECT s.name_line, s.name_col FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.name = ?`, p, old, p, old).map(r => `${r.line}:${r.col}`)),
            imports: new Set(intel.store.all('SELECT i.line, i.imported FROM imports i JOIN files f ON f.id = i.file_id WHERE f.path = ? AND i.source IS NOT NULL AND (i.imported = ? OR i.local = ?)', p, old, old)
                .filter(r => r.imported !== old || elsewhere.has(`${p}:${r.line}`) || [...edits.values()].some(e => e.path === p && e.line === r.line)).map(r => r.line)),
        });
        // a member called on some receiver (`x.get(…)`) is a call the index saw and judged: the unbound ones of note are listed above
        const memberCall = MEMBER.has(sym.kind) ? (l, at) => /(\.|\?\.|->)\s*$/.test(l.slice(0, at)) && /^\s*\(/.test(l.slice(at + old.length)) : () => false;
        // how much the text looks like the member: `.old`, `old:`, `old(…) {` do; `old` between commas may be a shorthand; a bare word is a variable
        const looks = !MEMBER.has(sym.kind) || !ECMA.has(codeSpecForPath(sym.path)?.id) ? () => 0 : (l, at) => {
            const before = l.slice(0, at).trimEnd(), after = l.slice(at + old.length).trimStart();
            if (/^=["'{`]/.test(l.slice(at + old.length)) && /\s$|^$/.test(l.slice(0, at)) && !/\b(const|let|var)$/.test(before)) return 0; // (`<Btn label="a" />`)
            if (/\.$/.test(before) || (/^\??:/.test(after) && !/[(?]$/.test(before)) || (/^[(<]/.test(after) && /(^|[{,;}])$/.test(before))) return 0;
            return /(^|[{,])$/.test(before) && /^([,}=]|$)/.test(after) ? 1 : 2;
        };
        const scan = [...files].sort();
        if (scan.length > 400) mentionsCut = scan.length;
        for (const p of scan.slice(0, 400)) {
            if (mentions.length >= 200) break;
            const lines = intel.fileLines(p);
            if (!lines) continue;
            let seen = null;
            for (let k = 0; k < lines.length && mentions.length < 200; k++) {
                const l = lines[k];
                if (!l.includes(old) || /^\s*(\/\/|#|\*|\/\*)/.test(l) || listed.has(`${p}:${k + 1}`)) continue;
                seen ??= known(p);
                const hits = [...l.matchAll(oldRe)].filter(m => !edits.has(`${p}:${k + 1}:${m.index}`) && !inString(l, m.index) && !memberCall(l, m.index) && !seen.at.has(`${k + 1}:${m.index}`) && !seen.imports.has(k + 1));
                const rank = Math.min(2, ...hits.map(m => looks(l, m.index)));
                if (hits.length && rank < 2) mentions.push({ path: p, line: k + 1, text: l.trim(), rank });
                else if (hits.length) bare.push(`${p}:${k + 1}`);
            }
        }
        mentions.sort((a, b) => a.rank - b.rank);
    }

    const list = [...edits.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line || a.col - b.col));
    const byFile = new Map();
    for (const e of list) (byFile.get(e.path) ?? byFile.set(e.path, []).get(e.path)).push(e);
    const preview = list.map(e => {
        const text = lineOf(e.path, e.line) ?? '';
        const { src, repl, lead, recv, member, names, declares, ...rest } = e;
        return { ...rest, before: text.trim(), after: written(text, e, old, newName).trim() };
    });

    const out = {
        sym, old, newName, family: [...fam.values()].map(f => ({ qname: f.sym.qname, path: f.sym.path, line: f.sym.start_line, how: f.how })),
        edits: preview, files: byFile.size, skipped, conflicts, applied: false, written: 0, notWritten: null,
        unbound: { total: unbound.total, other: Math.max(0, unbound.total - unbound.plausible.length), plausible: unbound.plausible.slice(0, 20), typeNames: unbound.typeNames },
        strings, unreadable, mentions, mentionsCut, bare: { total: bare.length, first: bare.slice(0, 3) },
        // TypeScript checks an object literal against the type expected where it stands, which the index does not work out
        byShape: ECMA.has(codeSpecForPath(sym.path)?.id) && [...fam.values()].some(({ sym: s }) => MEMBER.has(s.kind) && ['interface', 'type'].includes(intel.sym(s.parent_id)?.kind)),
    };
    if (!apply || conflicts.length) return out;
    if (unverified.length) {
        out.notWritten = `${unverified.length} edit${unverified.length === 1 ? '' : 's'} the index expects could not be verified against the files (${unverified.slice(0, 3).map(u => `${u.path}:${u.line}`).join(', ')}): writing the rest would leave the code half renamed. Nothing was written`;
        return out;
    }
    return writeEdits(intel, out, byFile, list.length);
}

/** A line with an edit made on it (`lead`: what stands before the name and goes with it, the `ref mut` of a Rust pattern). */
function written(line, e, old, newName) {
    return line.slice(0, e.col - (e.lead?.length ?? 0)) + (e.repl ?? newName) + line.slice(e.col + old.length);
}

/**
 * Write every file or none: the new texts are computed first, from what is on disk now and checked against the index, each file is
 * checked writable and unchanged, then written through a temporary file; a failure restores the files already written.
 */
async function writeEdits(intel, out, byFile, total) {
    const { old, newName } = out;
    const files = [...byFile.keys()];
    const stale = intel.ix.staleAmong(files);
    if (stale.length) return { ...out, applied: false, error: `Not written: ${stale.slice(0, 4).join(', ')} changed on disk since the index read ${stale.length === 1 ? 'it' : 'them'}; nothing was written. Run it again.` };
    const plan = [];   // { p, abs, raw, next, mode, size, mtime }
    const fail = (why) => ({ ...out, applied: false, notWritten: why });
    for (const [p, es] of byFile) {
        const abs = path.join(intel.root, p);
        let st, text, raw;
        try {
            if (!withinRoot(intel.root, p)) return fail(`${p} is outside the repository root`);
            st = fs.lstatSync(abs);
            if (!st.isFile()) return fail(`${p} is not a regular file (a symbolic link or something else): it is not written through`);
            fs.accessSync(abs, fs.constants.W_OK);
            raw = fs.readFileSync(abs);
        } catch (e) { return fail(`${p} cannot be written (${e.code ?? e.message})`); }
        // the edits are made on the text: bytes that are not UTF-8 would come back changed on lines the rename never touched
        text = raw.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(raw)) return fail(`${p} is not valid UTF-8; rewriting it would change bytes the rename does not touch`);
        // lines with their own endings, so a file with mixed CRLF and LF keeps each as it was
        const parts = text.split(/(?<=\n)/).map(l => { const m = /\r?\n$/.exec(l); return m ? [l.slice(0, -m[0].length), m[0]] : [l, '']; });
        // right to left on each line, so earlier columns stay where the index put them
        for (const e of [...es].sort((a, b) => b.line - a.line || b.col - a.col)) {
            const l = parts[e.line - 1]?.[0];
            if (l == null || !l.startsWith(old, e.col)) return fail(`${p}:${e.line} does not hold \`${old}\` where the index expected it`);
            parts[e.line - 1][0] = written(l, e, old, newName);
        }
        plan.push({ p, abs, raw, next: Buffer.from(parts.map(x => x[0] + x[1]).join(''), 'utf8'), mode: st.mode & 0o7777, size: st.size, mtime: st.mtimeMs });
    }
    const done = [], restored = [], stuck = [];
    let failure = null;
    try {
        for (const f of plan) {
            const st = fs.lstatSync(f.abs);
            if (!st.isFile() || st.size !== f.size || st.mtimeMs !== f.mtime) throw new Error(`${f.p} changed while it was being written`);
            writeAtomic(f.abs, f.next, f.mode);
            done.push(f);
        }
    } catch (e) {
        failure = e;
        for (const f of done.reverse()) {
            try {
                if (!fs.readFileSync(f.abs).equals(f.next)) throw new Error('changed since');
                writeAtomic(f.abs, f.raw, f.mode); restored.push(f.p);
            } catch { stuck.push(f.p); }
        }
    } finally {
        await intel.ix.syncPaths(plan.map(f => f.p));
    }
    if (failure) {
        return { ...out, applied: false, error: `Not renamed: writing failed (${[failure.code, String(failure.message).split(intel.root + path.sep).join('')].filter(Boolean).join(' ')}). Restored: ${restored.join(', ') || 'none needed'}.${stuck.length ? ` Could not restore (check by hand): ${stuck.join(', ')}.` : ''}` };
    }
    return { ...out, applied: true, written: plan.length, edits: out.edits.slice(0, total) };
}

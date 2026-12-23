/**
 * Language-agnostic extraction engine. One tree-sitter query per grammar (compiled once)
 * yields definitions, references, imports and type evidence; this module turns the raw
 * captures into:
 *
 *   symbols  — every definition (functions, methods, classes, fields, ...), nested with a
 *              qualified name (Class.method), signature, doc, exported/visibility flags;
 *   refs     — every reference occurrence with its position, enclosing symbol, receiver
 *              descriptor and (when inferable intra-file) the receiver's static type;
 *   imports  — the file's import bindings (resolved against the repo by the resolver).
 *
 * Only captured nodes cross the WASM boundary, which keeps extraction fast.
 */
import { compileQuery, createParser, loadGrammar } from './runtime.mjs';
import { callArgc, placesOf } from './arity.mjs';

const MAX_SIG = 240;
const MAX_SIG_OVERLOADS = 800;
const MEMBER_PARENT = new Set(['class', 'interface', 'struct', 'trait', 'impl', 'enum', 'object', 'module']);
const REF_PRIORITY = { accessor: 7, decorator: 6, inherit: 5, new: 4, call: 3, import: 2, type: 1, value: 0, read: -1 };
const MAX_DOC = 600;

const compiled = new Map(); // spec.id -> { language, query, parser }

export async function prepareLanguage(spec) {
    let c = compiled.get(spec.id);
    if (!c) {
        const language = await loadGrammar(spec.grammar);
        const query = compileQuery(language, spec.query, spec.id);
        c = { language, query, parser: createParser(language) };
        compiled.set(spec.id, c);
    }
    return c;
}

function collapse(s) { return s.replace(/\s+/g, ' ').trim(); }

const COMMENT_TYPES = ['comment', 'line_comment', 'block_comment'];

/** Signature = definition text up to its body, whitespace-collapsed. */
function signatureOf(defNode, spec, source) {
    // `const f = (a, b) => {…}` / `f = lambda …`: the function is the value, its body ends the signature
    const body = (spec.bodyField ? defNode.childForFieldName(spec.bodyField) : null)
        ?? defNode.childForFieldName('value')?.childForFieldName('body') ?? null;
    let end = body ? body.startIndex : defNode.endIndex;
    let text = source.slice(defNode.startIndex, end);
    // what is written about a parameter is no part of the signature, and would leave no room for the others
    const params = defNode.childForFieldName('parameters') ?? defNode.childForFieldName('value')?.childForFieldName('parameters');
    if (params && /\/[/*]|#/.test(source.slice(params.startIndex, params.endIndex))) {
        for (const c of params.descendantsOfType(COMMENT_TYPES).reverse()) text = text.slice(0, c.startIndex - defNode.startIndex) + ' ' + text.slice(c.endIndex - defNode.startIndex);
    }
    if (!body) {
        // a bodyless declaration (interface method, abstract method, field) is its first line, but not
        // an annotation line standing alone above it: `@Override\n boolean add(E e);` is `boolean add(E e);`
        if (spec.annotationLines) text = text.replace(/^(?:\s*@[\w.]+(?:\([^)]*\))?[ \t]*\n)+/, '');
        // …and as many more as its parameters and what it returns take (`run<T>(⏎ cb: (m: M) => T,⏎): Promise<T>`)
        const last = defNode.childForFieldName('return_type') ?? params;
        const nl = text.indexOf('\n', last ? Math.max(0, last.endIndex - (end - text.length)) : 0);
        if (nl > 0) text = text.slice(0, nl);
    }
    text = collapse(text);
    // by hand: /[{:=\s]+$/ is quadratic on a long run of those characters that does not end the text
    let e = text.length;
    while (e > 0 && '{:= \t\n\r'.includes(text[e - 1])) e--;
    text = text.slice(0, e);
    if (spec.signatureCleanup) text = spec.signatureCleanup(text, defNode);
    // where overloads are methods of their own the whole parameter list tells them apart: it is kept
    const max = spec.distinctOverloads ? MAX_SIG_OVERLOADS : MAX_SIG;
    // a signature too long because of what it destructures keeps the type and gives up the names:
    // `({ a, b, …twenty more }: Options)` is cut before `Options`, which is what callers are typed by
    if (text.length > max && spec.inlineParam) text = compactPatterns(text);
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/** `({ a, b = 1, c: { d } }: Options, e)` → `({…}: Options, e)`: each destructured parameter that a named type follows. */
function compactPatterns(text) {
    let out = '', depth = 0, last = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '{' && depth >= 1 && (last === '(' || last === ',')) {
            let d = 0, j = i;
            for (; j < text.length; j++) { if (text[j] === '{') d++; else if (text[j] === '}' && --d === 0) break; }
            const after = /^\s*:\s*(\S)/.exec(text.slice(j + 1));
            if (j < text.length && after && after[1] !== '{') { out += '{…}'; i = j; last = '}'; continue; }
        }
        if ('([<'.includes(ch)) depth++;
        else if (')]>'.includes(ch) && text[i - 1] !== '=') depth--;
        if (ch !== ' ') last = ch;
        out += ch;
    }
    return out;
}

function cleanComment(text) {
    return text
        .replace(/^\s*(\/\*\*?|\*\/|\/\/\/?!?|#+|--)/gm, '')
        .replace(/\*\/\s*$/gm, '')
        .replace(/^\s*\*\s?/gm, '')
        .split('\n').map(l => l.trim()).filter(Boolean).join(' ');
}

/** Doc = contiguous comments immediately above the definition (or its decorators/export wrapper). */
function docOf(defNode, spec, source) {
    if (spec.docOf) {
        const d = spec.docOf(defNode, source);
        if (d != null) return d.length > MAX_DOC ? d.slice(0, MAX_DOC - 1) + '…' : d;
    }
    let anchor = defNode;
    // climb through wrappers that sit between comment and definition
    while (anchor.parent && spec.docWrappers?.has(anchor.parent.type)) anchor = anchor.parent;
    if (anchor.type === 'variable_declarator') anchor = anchor.parent;
    if (anchor.parent?.type === 'export_statement') anchor = anchor.parent;
    const parts = [];
    let prev = anchor.previousNamedSibling ?? anchor.previousSibling;
    let expectRow = anchor.startPosition.row;
    // attributes/annotations written between the doc comment and the definition (#[inline], [Attr])
    while (prev && spec.skipBeforeDoc?.has(prev.type)) { expectRow = prev.startPosition.row; prev = prev.previousNamedSibling ?? prev.previousSibling; }
    while (prev && spec.commentTypes.includes(prev.type) && expectRow - prev.endPosition.row <= 2) {
        parts.unshift(prev.text);
        expectRow = prev.startPosition.row;
        prev = prev.previousNamedSibling ?? prev.previousSibling;
    }
    if (!parts.length) return '';
    const doc = cleanComment(parts.join('\n'));
    return doc.length > MAX_DOC ? doc.slice(0, MAX_DOC - 1) + '…' : doc;
}

// Expression wrappers that do not change the static type of what they wrap.
const PASS_THROUGH = new Set(['parenthesized_expression', 'non_null_expression', 'await_expression', 'await', 'try_expression', 'reference_expression']);
// Literal constructions: `Foo{…}` (Go), `Foo { … }` (Rust), `new Foo(…)` (Java/C#/PHP)
const CONSTRUCTIONS = { composite_literal: 'type', struct_expression: 'name', object_creation_expression: 'type', new_expression: 'constructor' };
// Casts / assertions: the asserted type is the static type.
const CASTS = new Set(['as_expression', 'satisfies_expression', 'cast_expression', 'type_assertion', 'type_assertion_expression']);
// Literal values: their members are the language's (`'x'.trim()`); null-ish ones carry no type.
const LITERAL_NODES = new Set(['string', 'template_string', 'number', 'true', 'false', 'string_literal', 'integer', 'float', 'integer_literal',
    'decimal_integer_literal', 'decimal_floating_point_literal', 'interpreted_string_literal', 'raw_string_literal', 'int_literal', 'float_literal',
    'boolean', 'boolean_literal', 'char_literal', 'character_literal', 'real_literal', 'concatenated_string', 'rune_literal', 'regex']);
const NULL_NODES = new Set(['null', 'undefined', 'none', 'nil', 'null_literal']);
// Parameters declared inside a type — `cb: (app: App) => void`, interface method signatures —
// name no variable in any scope; binding them would shadow or contradict real locals.
const TYPE_CONTEXTS = new Set(['function_type', 'constructor_type', 'method_signature', 'abstract_method_signature', 'call_signature', 'construct_signature', 'function_signature', 'index_signature', 'type_annotation']);
const FUNCTION_NODES = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration']);
function inTypeContext(node) {
    for (let p = node.parent, g = 0; p && g < 12; p = p.parent, g++) {
        if (TYPE_CONTEXTS.has(p.type)) return true;
        if (FUNCTION_NODES.has(p.type)) return false;
    }
    return false;
}
const CHAIN_RE = /^[A-Za-z_$@][\w$]*(?:\(\)|\[\])*(?:\.(?:[A-Za-z_$][\w$]*|\d+)(?:\(\)|\[\])*){0,23}$/;

/**
 * `a.b(x).c[i]` → `a.b().c[]`: argument lists and subscripts collapsed, operators normalised
 * (`?.` `!.` `->` `::` `!!`), string literals neutralised. Null when not a plain access chain.
 */
function simplifyChain(text) {
    if (text.length > 4000) return null;
    let s = text.replace(/\bawait\s+/g, '').replace(/^new\s+/, '');
    // `(*xs)[i]`, `(*p).field`: a pointer and what it points to have the same members here
    s = s.replace(/^\(\*+([A-Za-z_][\w.]*)\)(?=[.[])/, '$1');
    if (/["'`]/.test(s)) s = s.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '0');
    // `(await a.b()).c()`: a leading parenthesised group followed by a member access is its chain
    for (let g = 0; g < 3 && s.startsWith('('); g++) {
        let depth = 0, k = -1;
        for (let i = 0; i < s.length && k < 0; i++) {
            if (s[i] === '(') depth++;
            else if (s[i] === ')' && --depth === 0) k = i;
        }
        if (k < 0 || !/^\s*[?!]*\s*\./.test(s.slice(k + 1))) break;
        const inner = s.slice(1, k).trim();
        if (/\s(as|satisfies)\s/.test(inner)) return null; // a cast names a type, not a chain
        s = inner.replace(/^new\s+/, '') + s.slice(k + 1);
    }
    // a fluent chain formatted one call per line is long mostly in whitespace: measure it without
    // a turbofish (Rust `channel::<u8>(1)`, `iter.collect::<Vec<_>>()`) names type arguments, not a path segment
    s = s.replace(/\s+/g, '');
    // to a fixed point: a removal can never leave a new `<…>(` behind unnoticed
    for (let prev = null; prev !== s;) { prev = s; s = s.replace(/::<(?:[^<>()]|<(?:[^<>()]|<[^<>()]*>)*>)*>(?=\(|::|$)/g, '').replace(/<[^<>()]*>(?=[(>,])/g, ''); }
    if (s.length > 600) return null;
    for (let i = 0; i < 12 && /[()[\]]/.test(s); i++) {
        const next = s.replace(/\([^()[\]]*\)/g, '\u0001').replace(/\[[^()[\]]*\]/g, '\u0002');
        if (next === s) return null; // unbalanced
        s = next;
    }
    s = s.replace(/\u0001/g, '()').replace(/\u0002/g, '[]')
        .replace(/!!/g, '').replace(/\?\.|!\.|->|::/g, '.').replace(/[!?]+(?=\.|$)/g, '');
    return CHAIN_RE.test(s) ? s : null;
}

/**
 * The text of an access chain without the arguments of its calls: `xs.filter(x => …).map(f)` is `xs.filter().map()` (a callback
 * may be a page long, with quotes in its comments). A copy of a collection at its head (`[...xs].sort()`) reads as the collection.
 */
function chainText(node, spec) {
    const text = node.text, base = node.startIndex, cuts = [], commented = /\/[/*]|#/.test(text);
    let head = null;
    for (let n = node, g = 0; n && g < 40; g++) {
        const from = spec.collectionSource?.(n, (x) => receiverDescriptor(x, spec));
        if (from) { head = { text: from, end: n.endIndex - base }; break; }
        const args = n.childForFieldName('arguments'), types = n.childForFieldName('type_arguments');
        if (args && text[args.startIndex - base] === '(') cuts.push([args.startIndex - base, args.endIndex - base, '()']);
        if (spec.sliceOf?.(n)) cuts.push([spec.sliceOf(n).endIndex - base, n.endIndex - base, '']); // `xs[1:]` is a collection of what xs holds
        if (types) { const from = types.startIndex - base; cuts.push([text.slice(from - 2, from) === '::' ? from - 2 : from, types.endIndex - base, '']); } // (`f::<T>()` in Rust)
        const next = n.childForFieldName('function') ?? n.childForFieldName('object') ?? n.childForFieldName('value') ?? n.firstNamedChild;
        // (a comment between two links of a chain written one call per line)
        if (commented) for (const c of n.children.filter(c => /comment/.test(c.type)).reverse()) cuts.push([c.startIndex - base, c.endIndex - base, '']);
        if (!next || next.startIndex !== n.startIndex) break;
        n = next;
    }
    if (head && !CHAIN_RE.test(head.text)) return '?';
    let out = head?.text ?? '', at = head?.end ?? 0;
    for (const [from, to, as] of cuts.reverse()) { out += text.slice(at, from) + as; at = to; }
    return out + text.slice(at);
}

// one of several values (`a ?? b`, `c ? a : b`): the descriptor of each, every one after this mark
const EITHER = '\u0002';
const EMPTY_LITERALS = new Set(['array', 'object', 'list', 'dictionary']);

/** The expressions one of which is the value of `node`: `c ? a : b`, `a ?? b` and what else `spec.valueOperators` says (`a && b` is b, or nothing); null for any other. */
function alternativesOf(node, spec) {
    if (node.type === 'ternary_expression' || node.type === 'conditional_expression') {
        const a = node.childForFieldName('consequence'), b = node.childForFieldName('alternative');
        if (a && b) return [a, b];
        const kids = node.namedChildren.filter(c => c.type !== 'comment'); // Python: `a if c else b`
        return kids.length === 3 ? [kids[0], kids[2]] : null;
    }
    const keeps = spec.valueOperators && (node.type === 'binary_expression' || node.type === 'boolean_operator') ? spec.valueOperators[opText(node)] : null;
    return keeps ? keeps.map(side => node.childForFieldName(side)).filter(Boolean) : null;
}

/** The descriptor of an expression that is one of several values; null when it is not. An empty literal (`xs || []`) says nothing of what the value is. */
function eitherDescriptor(node, spec) {
    if (!alternativesOf(node, spec)) return null;
    const open = [node], out = new Set();
    for (let g = 0; open.length; g++) {
        if (g > 24) return '?';
        let n = open.pop();
        while (n.type === 'parenthesized_expression' && n.namedChildCount === 1) n = n.firstNamedChild;
        const alts = alternativesOf(n, spec);
        if (alts) { open.push(...alts.reverse()); continue; }
        const d = EMPTY_LITERALS.has(n.type) && !n.namedChildCount ? 'null' : receiverDescriptor(n, spec);
        if (d !== 'null') out.add(d);
    }
    return !out.size ? 'null' : out.size === 1 ? [...out][0] : EITHER + [...out].join(EITHER);
}

/** The type a cast is to, as its node says it (`x as T`, `(T) x`, Python's `cast(T, x)`); null for any other node. */
function castType(node, spec) {
    if (!CASTS.has(node.type)) return spec.castType?.(node) ?? null;
    if (node.type === 'type_assertion') return node.namedChildren[0]?.namedChildren[0]?.text ?? null; // `<T>x`
    const tn = node.childForFieldName('type') ?? node.namedChildren[node.namedChildCount - 1];
    return tn && tn !== node.namedChildren[0] ? tn.text : null;
}

/** The cast at the head of a member/call chain, and where it ends (its parentheses included). */
function castHead(node, spec) {
    let n = node;
    for (let k = 0; k < 16 && n && n.namedChildCount; k++) {
        if (k > 0 && (CASTS.has(n.type) || spec.castType?.(n))) {
            const end = n.parent?.type === 'parenthesized_expression' && n.parent.startIndex === n.startIndex - 1 ? n.parent.endIndex : n.endIndex;
            return end < node.endIndex ? { node: n, end } : null;
        }
        const c = n.namedChildren[0];
        if (!c || c.startIndex > n.startIndex + 1) return null; // not at the head of the chain
        n = c;
    }
    return null;
}

/**
 * Compact descriptor of an expression, used for receivers and for variable initialisers:
 *   `this` · `super` · `x` · `a.b().c[]` (access chain) · `new X` · `as T` (cast) · `?` (opaque)
 */
function receiverDescriptor(node, spec) {
    if (!node) return '';
    for (let i = 0; i < 6 && node.namedChildCount >= 1; i++) {
        // `&mut x` is x (its first named child is the `mut`)
        if (PASS_THROUGH.has(node.type)) node = node.childForFieldName('value') ?? node.namedChildren.find(c => c.type !== 'mutable_specifier') ?? node.namedChildren[0];
        else if (node.type === 'unary_expression' && node.childForFieldName('operator')?.text === '&') node = node.childForFieldName('operand') ?? node.namedChildren[0]; // Go &T{}
        else break;
    }
    const t = node.type;
    const either = eitherDescriptor(node, spec) ?? spec.collectionSource?.(node, (n) => receiverDescriptor(n, spec)); // (a copy, `[...xs]`, holds what xs does)
    if (either) return either;
    // a receiver that is a type annotation (`({ a, b }: Options) => …` reads Options.a): a value of that type
    if (node.parent?.type === 'type_annotation') { const tt = normalizeType(node.text, spec); return tt ? 'as ' + tt : '?'; }
    if (CONSTRUCTIONS[t]) {
        const tn = node.childForFieldName(CONSTRUCTIONS[t]) ?? node.namedChildren.find(c => c.type === 'name' || c.type === 'qualified_name'), variant = tn && spec.variantOf?.(tn); // (PHP has no field for it)
        if (variant) return variant;
        // `new Map<string, Foo>()`: the type arguments say what the collection holds
        const targs = node.childForFieldName('type_arguments');
        const tt = tn ? normalizeType(targs ? tn.text + targs.text : tn.text, spec) : null;
        if (tt) return 'new ' + tt;
    }
    const text = node.text;
    if (NULL_NODES.has(t)) return 'null';
    if (LITERAL_NODES.has(t)) return '!';
    if (spec.selfNames.includes(text) || t === 'this' || t === 'self') return 'this';
    if (t === 'super' || text === 'super' || /^super\s*\([^()]*\)$/.test(text)) return 'super'; // Python `super()` / `super(Cls, self)`
    const to = castType(node, spec);
    if (to || CASTS.has(t)) { const tt = normalizeType(to, spec); return tt ? 'as ' + tt : '?'; }
    if (spec.receiverDescriptor) {
        const d = spec.receiverDescriptor(node, (n) => receiverDescriptor(n, spec), (tx) => normalizeType(tx, spec));
        if (d !== undefined) return d;
    }
    // a chain that starts with a cast: `val.(Module).CaddyModule().ID`, `(x as Foo).bar()` → `(T).a().b`
    const cast = castHead(node, spec);
    if (cast) {
        const tt = normalizeType(castType(cast.node, spec), spec);
        const tail = tt && !/(\[\]|\{\})$/.test(tt) ? simplifyChain('x' + text.slice(cast.end - node.startIndex)) : null;
        return tail?.startsWith('x.') ? `(${tt})${tail.slice(1)}` : '?';
    }
    if (/^[A-Za-z_$][\w$]*$/.test(text)) return text;
    const plain = text.includes('(') || text[0] === '[' || (spec.sliceOf && text.includes('[')) ? chainText(node, spec) : text;
    const ctor = /^new\s+([A-Za-z_$][\w$.]*)\s*(?:<[^()]*>)?\s*(?:\([^]*\))?$/.exec(plain);
    if (ctor && !/\)\s*[.[]/.test(plain)) return 'new ' + ctor[1];
    const chain = simplifyChain(plain);
    if (!chain) return '?';
    const parts = chain.split('.');
    if (spec.selfNames.includes(parts[0]) || parts[0] === 'this' || parts[0] === '$this') parts[0] = 'this';
    return parts.join('.');
}

/**
 * What a call may hand back an instance of, as its text tells: a class among its first arguments (`get(Foo)`, `getBean(Foo.class)`:
 * `0:Foo`), or its type argument (`get<Foo>(TOKEN)`: `t:Foo`). Whether it does is the callee's signature to say (see Resolver).
 */
function classGiven(node, spec) {
    for (let i = 0; node && i < 4 && PASS_THROUGH.has(node.type); i++) node = node.childForFieldName('value') ?? node.namedChildren[0];
    const list = node && !CONSTRUCTIONS[node.type] ? node.childForFieldName('arguments') : null;
    if (!list) return null;
    const typeArg = node.childForFieldName('type_arguments')?.namedChildren ?? [];
    if (typeArg.length === 1) { const t = normalizeType(typeArg[0].text, spec); return t && /^(?:[A-Za-z_$][\w$]*\.)*[A-Z][\w$]*$/.test(t) ? 't:' + t : null; }
    const args = list.namedChildren.filter(c => c.type !== 'comment');
    for (const i of [0, 1]) {
        const a = args[i]?.type === 'class_literal' ? args[i].firstNamedChild : args[i];
        if (!a || !/^(?:type_)?identifier$|^attribute$|^member_expression$/.test(a.type)) continue;
        const m = /^(?:[A-Za-z_$][\w$]*\.)*([A-Z][\w$]*)$/.exec(a.text);
        if (m && !/^[A-Z][A-Z\d_]+$/.test(m[1])) return `${i}:${spec.typePaths ? a.text : m[1]}`;
    }
    return null;
}

/** `e.key` for a descriptor `e`, when e names a value (a variable, a chain, a cast). */
function memberOfDescriptor(d, key) {
    if (!d || d === '?' || d === '!' || d === 'null' || d.startsWith('new ')) return null;
    if (d.startsWith(EITHER)) { const all = d.slice(1).split(EITHER).map(x => memberOfDescriptor(x, key)).filter(Boolean); return all.length ? EITHER + all.join(EITHER) : null; }
    if (d.startsWith('as ')) return `(${d.slice(3)}).${key}`;
    return `${d}.${key}`;
}

/** The text of a type written in place (`{ a: A }`, `{ a: A } | undefined`), or null. */
function inPlaceType(text) {
    const one = splitTop(text, '|').map(x => x.trim()).filter(x => x && x !== 'undefined' && x !== 'null');
    return one.length === 1 && /^\{[^]*\}$/.test(one[0]) ? one[0] : null;
}

/** The type written for member `key` in the text of an inline object type (`{ key?: T; … }`). */
function inlineMemberType(text, key) {
    // (a member may end at its line alone; what goes on from the line before, `a:⏎ | A⏎ | B`, is no member)
    const body = text.slice(1, -1).replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, '').replace(/([:|&=])[ \t]*\n\s*|\n\s*(?=[|&])/g, '$1 ');
    for (const part of splitTop(body, ';').flatMap(x => splitTop(x, ',')).flatMap(x => splitTop(x, '\n'))) {
        const m = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:([^]*)$/.exec(part);
        if (m && m[1] === key) return m[2].trim();
    }
    return null;
}

/** The type written for member `key` in an inline object type (`{ key: T; … }`), if any. */
function memberTypeIn(typeNode, key) {
    if (typeNode.type !== 'object_type') return null;
    for (const m of typeNode.namedChildren) {
        if (m.type !== 'property_signature' || m.childForFieldName('name')?.text !== key) continue;
        return m.childForFieldName('type')?.namedChildren[0]?.text ?? null;
    }
    return null;
}

/** The descriptor of an element of the collection `d` (a chain): `xs[]`. null when it is no chain. */
const elementOfDescriptor = (d) => (d && CHAIN_RE.test(d) ? d + '[]' : null);

// ── type tests that narrow a variable (`x instanceof T`, `isinstance(x, T)`) ──
const EXIT_STATEMENTS = new Set(['return_statement', 'throw_statement', 'raise_statement', 'continue_statement', 'break_statement']);
const ASSERTS = /^(?:assert|invariant)(?:\.ok)?$/;
const opText = (n) => n.childForFieldName('operator')?.text;
const isNegation = (n) => (n.type === 'unary_expression' && opText(n) === '!') || n.type === 'not_operator';
const isLogical = (n, ops) => (n.type === 'binary_expression' || n.type === 'boolean_operator') && ops.includes(opText(n));

/** A block (or single statement) whose last statement leaves it: return / throw / raise / continue / break. */
function alwaysExits(stmt) {
    if (!stmt) return false;
    if (EXIT_STATEMENTS.has(stmt.type)) return true;
    if (stmt.type !== 'statement_block' && stmt.type !== 'block') return false;
    const body = stmt.namedChildren.filter(c => c.type !== 'comment');
    return body.length > 0 && EXIT_STATEMENTS.has(body[body.length - 1].type);
}

/**
 * Source ranges where a type test proves a variable's type: `if (x instanceof T) {…}`, the rest of
 * a block after `if (!(x instanceof T)) return …`, `x instanceof T && x.m()`, ternaries, Python's
 * `isinstance(x, T)` in the same positions. Returns [{ subject node, type node, from, to }].
 */
function typeNarrowings(root, source) {
    const out = [];
    for (const m of source.matchAll(/\binstanceof\b|\bisinstance\s*\(/g)) {
        let test = root.descendantForIndex(m.index);
        for (let i = 0; test && i < 3 && !(test.type === 'binary_expression' || test.type === 'call'); i++) test = test.parent;
        if (!test) continue;
        let subject, type;
        if (test.type === 'binary_expression' && opText(test) === 'instanceof') {
            subject = test.childForFieldName('left'); type = test.childForFieldName('right');
        } else if (test.type === 'call' && test.childForFieldName('function')?.text === 'isinstance') {
            const args = test.childForFieldName('arguments')?.namedChildren ?? [];
            if (args.length !== 2 || args[1].type === 'tuple') continue;
            [subject, type] = args;
        } else continue;
        if (!subject || !type) continue;
        const add = (node) => { if (node) out.push({ subject, type, from: node.startIndex, to: node.endIndex }); };
        // climb through the condition, tracking the truth value of `n` under which the test holds
        let n = test, holdsWhen = true;
        for (let p = n.parent; p; n = p, p = p.parent) {
            if (p.type === 'parenthesized_expression') continue;
            if (isNegation(p)) { holdsWhen = !holdsWhen; continue; }
            const left = p.childForFieldName('left');
            if (isLogical(p, ['&&', 'and'])) {
                if (!holdsWhen) break;
                if (left && left.id === n.id) add(p.childForFieldName('right'));
                continue;
            }
            if (isLogical(p, ['||', 'or'])) {
                if (holdsWhen) break;
                if (left && left.id === n.id) add(p.childForFieldName('right'));
                continue;
            }
            const cond = p.childForFieldName('condition');
            if (p.type === 'if_statement' || p.type === 'elif_clause' || p.type === 'while_statement') {
                if (!cond || cond.id !== n.id) break;
                const cons = p.childForFieldName('consequence') ?? p.childForFieldName('body');
                if (holdsWhen) { add(cons); break; }
                const alts = p.childrenForFieldName?.('alternative') ?? [];
                for (const a of alts) if (a.type === 'else_clause') add(a);
                // `if (!(x instanceof T)) return;` — the rest of the enclosing block
                if (p.type === 'if_statement' && !alts.length && alwaysExits(cons) && p.parent) out.push({ subject, type, from: p.endIndex, to: p.parent.endIndex });
                break;
            }
            // `assert isinstance(x, T), …`, `assert(x instanceof T)`: the rest of the enclosing block
            const stated = p.type === 'assert_statement' ? p : p.type === 'arguments' && ASSERTS.test(p.parent?.childForFieldName('function')?.text) && p.parent.parent?.type === 'expression_statement' ? p.parent.parent : null;
            if (stated) {
                if (holdsWhen && stated.parent && (p.type === 'arguments' ? p.firstNamedChild : p.namedChildren[0])?.id === n.id) out.push({ subject, type, from: stated.endIndex, to: stated.parent.endIndex });
                break;
            }
            if (p.type === 'ternary_expression') {
                if (!cond || cond.id !== n.id) break;
                add(p.childForFieldName(holdsWhen ? 'consequence' : 'alternative'));
                break;
            }
            if (p.type === 'conditional_expression') { // Python: a if cond else b
                const [a, c, b] = p.namedChildren;
                if (!c || c.id !== n.id) break;
                add(holdsWhen ? a : b);
                break;
            }
            break;
        }
    }
    return out;
}

/**
 * Extract symbols/refs/imports for one file.
 * @returns {{ symbols: object[], refs: object[], imports: object[], errors: number }}
 */
/**
 * The text a language's grammar parses. A language may rewrite its source first into an equivalent
 * of the same length (`spec.rewriteSource`: Rust macro arguments, syntax a grammar does not know
 * yet), so every position still points at the file.
 */
export function rewrittenSource(spec, parser, source, notes) {
    return spec.rewriteSource ? spec.rewriteSource(source, (s) => parseBounded(parser, s), notes) : source;
}

// parsing is near-linear for real code, but some grammars degrade badly on crafted input (40 KB of
// `)` in a shell file took 14 s): a file that takes longer than this is given up, like slow queries
const PARSE_BUDGET_MS = 5_000;

/** parser.parse with a time budget: throws once it is spent instead of blocking the process. */
export function parseBounded(parser, source) {
    const deadline = Date.now() + PARSE_BUDGET_MS;
    const tree = parser.parse(source, null, { progressCallback: () => Date.now() > deadline });
    // a halted parse is kept to be resumed by the next call: drop it, the next file starts afresh
    if (!tree) { parser.reset(); throw new Error(`gave up after ${PARSE_BUDGET_MS / 1000} s of parsing (pathological syntax)`); }
    return tree;
}

/** Parse a file's text as extraction does (`rewrittenSource`). */
export function parseSource(spec, parser, source) {
    return parseBounded(parser, rewrittenSource(spec, parser, source));
}

/** The method a function written inside one belongs to (`self` in it is the method's, unless it takes its own). */
function methodAround(symbols, i) {
    for (let p = symbols[i].parentIdx; p >= 0 && CALLABLE_KINDS.has(symbols[p].kind) && !/\(\s*self\b/.test(symbols[i].sig ?? ''); p = symbols[p].parentIdx) i = p;
    return i;
}

export async function extractFile(spec, source, relPath) {
    if (spec.extract) return spec.extract(source, relPath);
    const { query, parser } = await prepareLanguage(spec);
    // a language may rewrite its source first, keeping every position (Rust macro arguments)
    // …and say which names the rewrite took out of the text (`notes`: references kept by position)
    const notes = [];
    source = rewrittenSource(spec, parser, source, notes);
    const tree = parseBounded(parser, source);
    try {
        return extractFromTree(spec, query, tree, source, relPath, notes);
    } finally {
        tree.delete();
    }
}

// query time can grow super-linearly with the syntax (60,000 chained calls in a 360 KB file take
// minutes): such a file is given up after this long instead of stalling the whole index
const QUERY_BUDGET_MS = 15_000;

function extractFromTree(spec, query, tree, source, relPath, notes) {
    // a language may adjust its spec to the file (a Rust file whose own crate defines `Mutex`)
    if (spec.specForSource) spec = spec.specForSource(source) ?? spec;
    const root = tree.rootNode;
    const deadline = Date.now() + QUERY_BUDGET_MS;
    let gaveUp = false;
    const matches = query.matches(root, { progressCallback: () => (gaveUp = Date.now() > deadline) });
    if (gaveUp) throw new Error(`gave up after ${QUERY_BUDGET_MS / 1000} s of queries (pathological syntax)`);

    const defs = [];          // { node, nameNode, kind, owner }
    const rawRefs = [];       // { node, nameNode, kind, recvNode }
    const importNodes = [];
    const requireCalls = [];
    const binds = [];         // { node, name, type|new|call }
    const fields = [];        // { node, name, type|new }
    const seenDef = new Map();
    const seenRef = new Map();
    const bindSites = new Map();
    const scopeNodes = [];    // anonymous functions / lambdas / comprehensions: lexical scopes
    const localNodes = [];    // names a function declares (parameters, locals), where a local may hide a name of the file or an import
    const globalNodes = [];   // names a function says are the file's (`global x`, Python)
    const retNodes = [];      // returned expressions (return-type inference)
    const cbSites = [];       // functions passed as call arguments (callback parameter types)
    const tupleFields = [];   // { owner: struct node, list: its positional fields } (Rust `struct S(A, B)`)

    let around = null;
    /** Is an offset inside a node of these types? (asked with one list for a file) */
    const insideOf = (types, at) => {
        around ??= root.descendantsOfType(types).map(n => [n.startIndex, n.endIndex]).filter(([, to], i, all) => !i || to > Math.max(...all.slice(Math.max(0, i - 1), i).map(r => r[1])));
        let lo = 0, hi = around.length - 1, k = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (around[mid][0] <= at) { k = mid; lo = mid + 1; } else hi = mid - 1; }
        return k >= 0 && at < around[k][1];
    };
    for (const m of matches) {
        let role = null, kind = null, main = null, nameNode = null, recvNode = null, ownerNode = null, typeNode = null;
        let bindName = null, bindAt = null, bindType = null, bindNew = null, bindCall = null, bindVar = null, bindExpr = null, bindElem = null, bindEach = null, srcNode = null;
        let bindKey = null, bindOf = null, bindLocal = false;
        let cbFn = null, cbArg = null, bindTuple = null, tupleOwner = null, tupleVariant = null, bindVariant = null;
        let bindInline = null, bindInlineElem = null, bindInlineAt = null, bindTypeNode = null, bindEntries = null, recvElem = false;
        for (const c of m.captures) {
            const n = c.name;
            if (n === 'name') nameNode = c.node;
            else if (n === 'recv') recvNode = c.node;
            else if (n === 'recv.elem') { recvNode = c.node; recvElem = true; } // read from an element of it (`for (const { a } of xs)`)
            else if (n === 'recv.entries') { recvNode = c.node; recvElem = 'entries'; } // …from the value of an entry (`for (const [k, { a }] of map)`)
            else if (n === 'owner') ownerNode = c.node;
            else if (n === 'type') typeNode = c.node;
            else if (n === 'src') srcNode = c.node;
            else if (n.startsWith('def.')) { role = 'def'; kind = n.slice(4); main = c.node; }
            else if (n.startsWith('ref.')) { role = 'ref'; kind = n.slice(4); main = c.node; }
            else if (n === 'import') { role = 'import'; main = c.node; }
            else if (n === 'import.require') { role = 'require'; main = c.node; }
            else if (n === 'bind') { role = 'bind'; main = c.node; }
            else if (n === 'field') { role = 'field'; main = c.node; }
            else if (n === 'bind.name' || n === 'field.name') bindName = c.node.text;
            else if (n === 'bind.param') { bindName = c.node.text; bindAt = c.node.startIndex; } // a callback's parameter: a name of the callback's, typed by the call
            else if (n === 'bind.type' || n === 'field.type') { bindType = spec.typeWritten?.(c.node) ?? c.node.text; bindTypeNode = c.node; }
            else if (n === 'bind.new' || n === 'field.new') bindNew = c.node.text;
            else if (n === 'bind.call' || n === 'field.call') bindCall = c.node.text;
            else if (n === 'field.var') bindVar = c.node.text;
            else if (n === 'bind.expr' || n === 'field.expr') bindExpr = c.node;
            else if (n === 'bind.elem' || n === 'field.elem') bindElem = c.node;
            else if (n === 'bind.each') bindEach = c.node;
            else if (n === 'bind.entries') bindEntries = c.node; // the value of an entry of it (`for (const [k, v] of map)`)
            else if (n === 'unpack') { role = 'unpack'; main = c.node; }
            else if (n === 'unpack.names') bindTuple = c.node;
            else if (n === 'unpack.each') bindEach = c.node;
            else if (n === 'global') { role = 'global'; main = c.node; }
            else if (n === 'bind.key') bindKey = c.node.text;
            else if (n === 'bind.inline') { bindInline = c.node.text; bindInlineAt = rowsOf(c.node); }         // a value of a type written in place (Go `struct { … }`)
            else if (n === 'bind.inlineElem') { bindInlineElem = c.node.text; bindInlineAt = rowsOf(c.node); } // a collection of such values
            else if (n === 'bind.local') bindLocal = true;
            else if (n === 'bind.of') bindOf = c.node;
            else if (n === 'scope') { role = 'scope'; main = c.node; }
            else if (n === 'scope.block') { role = 'scope'; main = c.node; main.__block = true; }
            else if (n === 'ret') { role = 'ret'; main = c.node; }
            else if (n === 'local') { role = 'local'; main = c.node; }
            else if (n === 'cb') { role = 'cb'; main = c.node; }
            else if (n === 'cb.fn') cbFn = c.node;
            else if (n === 'cb.arg') cbArg = c.node;
            else if (n === 'bind.tuple') bindTuple = c.node;
            else if (n === 'tuple.owner') tupleOwner = c.node;
            else if (n === 'tuple.variant') tupleVariant = c.node;
            else if (n === 'bind.variant') bindVariant = c.node;
            else if (n === 'tuple.fields') { role = 'tuple'; main = c.node; }
        }
        if (role === 'tuple') {
            // a tuple struct's fields are `0`, `1`…; an enum variant's are `Variant.0`… of the enum
            if (tupleOwner) tupleFields.push({ owner: tupleOwner.parent, list: main, prefix: '' });
            else if (tupleVariant) tupleFields.push({ owner: tupleVariant.parent?.parent?.parent, list: main, prefix: tupleVariant.text + '.' });
            continue;
        }
        // `Value::Object(map)` / `Self::Number(n)` in a match arm or `if let`: each name is that
        // variant's field at its position
        if (role === 'bind' && bindVariant) {
            const path = bindVariant.childForFieldName('type');
            const owner = path?.type === 'scoped_identifier' ? path.childForFieldName('path')?.text.split('::').pop() : null;
            const variant = path?.childForFieldName('name')?.text;
            if (owner && variant && /^[A-Z]/.test(owner)) {
                placesOf(bindVariant).filter(c => c.id !== path.id).forEach((el, i) => {
                    const id = el.type === 'identifier' ? el : (el.type === 'mut_pattern' || el.type === 'ref_pattern') ? el.namedChildren.find(x => x.type === 'identifier') : null;
                    if (id) binds.push({ node: main, name: id.text, variant: { owner, field: `${variant}.${i}` } });
                });
            }
            continue;
        }
        // Go `v, err := f()`: the names after the first are the call's other results (`f().1`); of any
        // other right-hand side (`v, ok := m[k]`, `a, b := 1, 2`) they are locals of no known type
        if (role === 'bind' && bindTuple && spec.multiResults) {
            const right = main.childForFieldName('right')?.namedChildren ?? [];
            const names = bindTuple.namedChildren;
            const call = right.length === 1 && right[0].type === 'call_expression' ? receiverDescriptor(right[0], spec) : null;
            names.forEach((el, i) => {
                if (i === 0 || el.type !== 'identifier' || el.text === '_') return;
                // `a, b := x, y`: each name is the expression at its position
                const d = right.length === names.length ? receiverDescriptor(right[i], spec) : call && call.endsWith(')') ? memberOfDescriptor(call, String(i)) : null;
                binds.push(d && d !== '?' ? { node: main, name: el.text, expr: d } : { node: main, name: el.text, local: true });
            });
            continue;
        }
        // `let (a, mut b) = e`: each name is the element of e at its position (`e.0`, `e.1`)
        if (role === 'bind' && bindTuple && bindExpr) {
            const expr = receiverDescriptor(bindExpr, spec);
            placesOf(bindTuple).forEach((el, i) => {
                const id = el.type === 'identifier' ? el : (el.type === 'mut_pattern' || el.type === 'ref_pattern') ? el.namedChildren.find(x => x.type === 'identifier') : null;
                const d = id && memberOfDescriptor(expr, String(i));
                if (d) binds.push({ node: main, name: id.text, expr: d });
                else if (id && spec.localNames) binds.push({ node: main, name: id.text, local: true });
            });
            continue;
        }
        if (role === 'cb') { if (cbFn && cbArg) cbSites.push({ call: main, fn: cbFn, arg: cbArg }); continue; }
        if (role === 'scope') { scopeNodes.push({ node: main, block: !!main.__block }); continue; }
        if (role === 'ret') { retNodes.push(main); continue; }
        if (role === 'local') { localNodes.push(main); continue; }
        if (role === 'global') { globalNodes.push(main); continue; }
        if (role === 'unpack') { // Python `for i, x in enumerate(xs)`
            for (const { name, ...of } of spec.unpackEach(bindTuple, bindEach, (n) => receiverDescriptor(n, spec))) binds.push({ node: main, name, ...of });
            continue;
        }
        if (role === 'def' && spec.onlyOutside?.[kind] && insideOf(spec.onlyOutside[kind], main.startIndex)) continue;
        if (role === 'def' && nameNode) {
            // several patterns may match one definition (with/without return type, owner); merge them
            // (`X, Y int`, `int x, y;`: one declaration, a definition for each name)
            const first = defs[seenDef.get(main.id)], also = first && VALUE_KINDS.has(kind) && VALUE_KINDS.has(first.kind) && first.nameNode.id !== nameNode.id;
            const key = also ? main.id + ':' + nameNode.id : main.id, prev = seenDef.get(key);
            if (prev !== undefined) {
                const d = defs[prev];
                if (!d.type && typeNode) d.type = spec.typeWritten?.(typeNode) ?? typeNode.text;
                if (!d.owner && ownerNode) d.owner = ownerNode.text;
                if ((d.kind === 'field' && (kind === 'class' || kind === 'method')) || (d.kind === 'variable' && (kind === 'class' || kind === 'function'))) d.kind = kind; // `static Proxy = class { … }`, `run = () => { … }`
                continue;
            }
            seenDef.set(key, defs.length);
            defs.push({ node: main, nameNode, also, kind, owner: ownerNode?.text ?? null, type: typeNode ? spec.typeWritten?.(typeNode) ?? typeNode.text : null });
        } else if (role === 'ref' && nameNode) {
            // one reference per name node; the most specific kind wins (a decorator's call is a
            // decorator ref, a `new X()` is an instantiation, not also a plain call).
            const prev = seenRef.get(nameNode.id);
            if (prev !== undefined) {
                if ((REF_PRIORITY[kind] ?? 0) > (REF_PRIORITY[rawRefs[prev].kind] ?? 0)) rawRefs[prev] = { node: main, nameNode, kind, recvNode: recvNode ?? rawRefs[prev].recvNode };
                // the same reference seen with its qualifier (`de::Deserializer` after `Deserializer`)
                else if (kind === rawRefs[prev].kind && recvNode && !rawRefs[prev].recvNode) rawRefs[prev] = { ...rawRefs[prev], node: main, recvNode };
                continue;
            }
            seenRef.set(nameNode.id, rawRefs.length);
            rawRefs.push({ node: main, nameNode, kind, recvNode, elem: recvElem });
        } else if (role === 'import') importNodes.push(main);
        else if (role === 'require' && srcNode) requireCalls.push({ node: main, srcNode });
        else if ((role === 'bind' || role === 'field') && bindName) {
            if ((main.type === 'required_parameter' || main.type === 'optional_parameter') && inTypeContext(main)) continue;
            // one record per binding site; an explicit type annotation beats an initialiser
            // (the component of a Java record is a field of it, not a parameter of anything)
            const list = role === 'bind' && !(spec.recordAccessors && main.type === 'formal_parameter' && main.parent?.parent?.type === 'record_declaration') ? binds : fields;
            const key = role + ':' + main.id + ':' + bindName;
            let expr = bindExpr ? receiverDescriptor(bindExpr, spec) : null;
            const entered = expr && expr !== '?' ? spec.enteredBy?.(main) : null; // (`with x as v`)
            if (entered) expr = memberOfDescriptor(expr, entered) + '()';
            // a destructured property: `const { a: x } = e` is e.a, `({ a }: T)` is T's member a
            if (bindKey) {
                const of = bindOf && memberTypeIn(bindOf, bindKey);
                if (of) { bindType = of; expr = null; }
                else if (bindOf) { const t = normalizeType(bindOf.text, spec); expr = t ? `(${t}).${bindKey}` : null; }
                else expr = memberOfDescriptor(bindElem ? elementOfDescriptor(receiverDescriptor(bindElem, spec)) : expr, bindKey);
            }
            // a varargs parameter (`T... xs`) is an array
            const rec = { node: main, name: bindName, type: bindType && (main.type === 'spread_parameter' || main.type === 'variadic_parameter_declaration') ? bindType + '[]' : bindType, new: bindNew, call: bindCall, var: bindVar, local: bindLocal,
                expr, given: bindExpr && !bindKey ? classGiven(bindExpr, spec) : null, elem: bindElem && !bindKey ? receiverDescriptor(bindElem, spec) : null,
                each: bindEach ? receiverDescriptor(bindEach, spec) : bindEntries ? spec.entriesOf(bindEntries, (n) => receiverDescriptor(n, spec)) : null, at: bindAt, inline: bindInline, inlineElem: bindInlineElem, inlineAt: bindInlineAt,
                inlineParam: bindTypeNode && spec.inlineParam?.(bindTypeNode) || null,
                fnResults: spec.funcResults ? spec.funcResults(bindExpr, bindType) : null };
            const prev = bindSites.get(key);
            if (prev === undefined) { bindSites.set(key, list.length); list.push(rec); }
            else { const p = list[prev]; for (const k of ['type', 'new', 'call', 'var', 'expr', 'elem', 'each', 'inline', 'inlineElem', 'inlineAt', 'inlineParam', 'fnResults']) p[k] ??= rec[k]; p.local ||= rec.local; }
        }
    }

    // an annotation in quotes (Python: `"Optional[Rule]"`) names each type in it
    for (const r of rawRefs.filter(r => r.kind === 'type' && r.nameNode.type === 'string_content' && /\W/.test(r.nameNode.text))) {
        const { text, startIndex, startPosition: { row, column } } = r.nameNode, names = [];
        if (!/[\n'"\\]/.test(text)) for (const m of text.matchAll(/([A-Za-z_][\w.]*\.)?([A-Za-z_]\w*)/g)) {
            const at = m.index + (m[1]?.length ?? 0);
            names.push({ node: r.node, kind: 'type', recvNode: null, recv: m[1]?.slice(0, -1), nameNode: { id: `${r.nameNode.id}:${at}`, type: 'identifier', text: m[2], startIndex: startIndex + at, startPosition: { row, column: column + at }, parent: r.nameNode } });
        }
        rawRefs.splice(rawRefs.indexOf(r), 1, ...names);
    }

    // ── definitions ────────────────────────────────────────────────────────────
    const filtered = [], heldNames = [];
    for (const d of defs) {
        if ((d.kind === 'variable' || d.kind === 'constant') && spec.isModuleLevel && !spec.isModuleLevel(d.node)) continue;
        if (d.kind === 'field' && spec.keepField && !spec.keepField(d.node)) continue;
        if (spec.filterDef && !spec.filterDef(d)) {
            // (`const Held = class Inner { … }`: in its body, `Inner` is what the holder's name is outside)
            const holder = spec.holderName?.(d);
            if (holder) heldNames.push({ id: d.nameNode.id, name: d.nameNode.text, as: holder, from: d.node.startIndex, to: d.node.endIndex });
            continue;
        }
        filtered.push(d);
    }
    const spanOf = (d) => d.also ? d.nameNode : d.node; // (what a declaration holds belongs to the first of its names)
    filtered.sort((a, b) => spanOf(a).startIndex - spanOf(b).startIndex || spanOf(b).endIndex - spanOf(a).endIndex);

    const byNodeId = new Map();
    const hoisted = new Set();
    const defNameIds = new Set();
    const anonQnames = new Set();
    const symbols = [], defNodes = []; // (the node of each)
    for (const d of filtered) {
        let name = d.nameNode.text;
        if (spec.normalizeName) name = spec.normalizeName(name, d, relPath);
        if (!name) continue;
        // enclosing definition (container) by walking ancestors
        let parentIdx = -1;
        for (let p = d.node.parent, hops = 0; p && hops < 64; p = p.parent, hops++) {
            const idx = byNodeId.get(p.id);
            if (idx !== undefined) { parentIdx = idx; break; }
        }
        const lexParent = parentIdx;
        // constructor parameter properties (`constructor(private repo: Repo)`) are class members
        // (not the fields of a type written in place there, `constructor(options: { args: Args })`)
        if (d.kind === 'field' && d.node.type !== 'property_signature' && parentIdx >= 0 && CONSTRUCTOR_NAMES.has(symbols[parentIdx].name) && symbols[parentIdx].parentIdx >= 0) parentIdx = symbols[parentIdx].parentIdx;
        // attributes assigned on self inside any method (Python) belong to the class, once each
        else if (d.kind === 'field' && spec.hoistMemberFields && parentIdx >= 0 && CALLABLE_KINDS.has(symbols[parentIdx].kind) && symbols[parentIdx].parentIdx >= 0
            && CLASS_KINDS.has(symbols[symbols[methodAround(symbols, parentIdx)].parentIdx]?.kind)) {
            const cls = symbols[methodAround(symbols, parentIdx)].parentIdx;
            if (hoisted.has(cls + ':' + name) || symbols.some(x => x.parentIdx === cls && x.name === name)) continue;
            hoisted.add(cls + ':' + name);
            parentIdx = cls;
        }
        let kind = d.kind;
        const parent = parentIdx >= 0 ? symbols[parentIdx] : null;
        if (kind === 'function' && parent && (parent.kind === 'class' || parent.kind === 'interface' || parent.kind === 'struct' || parent.kind === 'trait' || parent.kind === 'impl' || parent.kind === 'object')) kind = 'method';
        if (spec.refineKind) kind = spec.refineKind(kind, d, parent) ?? kind;
        let owner = d.owner;
        if (spec.ownerOf && !owner) owner = spec.ownerOf(d.node);
        const node = d.node;
        // an anonymous class (`<anonymous>`) that repeats in one scope is told apart by its line
        if (name === '<anonymous>' && anonQnames.has((parent ? parent.qname + '.' : '') + name)) name = `<anonymous@${node.startPosition.row + 1}>`;
        let qname;
        if (owner && (!parent || parent.name !== owner)) qname = (parent ? parent.qname + '.' : '') + owner + '.' + name;
        else qname = parent ? parent.qname + '.' + name : name;
        if (name.startsWith('<anonymous')) anonQnames.add(qname);
        const sym = {
            name,
            qname,
            kind,
            parentIdx,
            lexParent,
            owner: owner || (parent && ['class', 'interface', 'struct', 'trait', 'impl', 'enum', 'object', 'module'].includes(parent.kind) ? parent.name : null),
            startLine: spanOf(d).startPosition.row + 1,
            startCol: spanOf(d).startPosition.column,
            endLine: spanOf(d).endPosition.row + 1,
            endCol: spanOf(d).endPosition.column,
            nameLine: d.nameNode.startPosition.row + 1,
            nameCol: d.nameNode.startPosition.column,
            sig: signatureOf(node, spec, source),
            doc: docOf(node, spec, source),
            exported: false,
            visibility: d.isDefault ? 'default' : (spec.visibility ? spec.visibility(node, name) : null),
            decorators: spec.decoratorsOf ? spec.decoratorsOf(node) : [],
            bases: spec.implicitBases?.(node) ?? [],
            type: d.type ? declaredType(node, d.type, spec) : null,
            rawType: d.type ?? null, // as written: a collection's type is not yet `T[]`
            isStatic: isStaticMember(node, d.nameNode, spec),
            startIndex: spanOf(d).startIndex,
            endIndex: spanOf(d).endIndex,
            isDefault: !!d.isDefault,
        };
        // a class's type records what collection it behaves as (`extends Map<string, Module>`)
        if (MEMBER_PARENT.has(kind) && sym.type && !/(\[\]|\{\})$/.test(sym.type)) sym.type = null;
        // …and a union alias which types it is one of: `|A|B`
        if (!sym.type && spec.aliasUnion) { const alts = spec.aliasUnion(node); if (alts.length) sym.type = '|' + alts.join('|'); }
        // (`.[]`: a collection of values whose type is written in place, with its fields declared under this one)
        if (!sym.type && d.type && (kind === 'field' || kind === 'property')) { const c = spec.inPlaceElements?.(d.type.trim()); if (c) sym.type = '.' + c; }
        // …and what a variable that names a type stands for (Python: `Pair = Union[A, B]`)
        if (!sym.type && kind === 'variable' && spec.typeAlias) { const of = spec.typeAlias(node); if (of) sym.type = normalizeType(of, spec); }
        // …or, for the alias of a collection, of what (`type Routes = Route[]`)
        if (!sym.type && spec.aliasValue) { const n = normalizeType(spec.aliasValue(node)?.text, spec); if (n && /(\[\]|\{\})$/.test(n)) sym.type = n; }
        // `-> Self` / `: this` (fluent APIs) return the enclosing type
        if (sym.type === 'Self' || sym.type === 'this' || sym.type === 'static') sym.type = parent && MEMBER_PARENT.has(parent.kind) ? (parent.kind === 'impl' ? parent.owner ?? parent.name : parent.name) : owner || null;
        // members are part of the public surface when their container is and they are not private
        if (parent && MEMBER_PARENT.has(parent.kind)) sym.exported = sym.visibility === 'private' ? 0 : parent.exported;
        else sym.exported = spec.isExported ? Number(spec.isExported(node, name)) : 1;
        if (!d.also) byNodeId.set(node.id, symbols.length);
        defNameIds.add(d.nameNode.id);
        symbols.push(sym);
        defNodes.push(node);
    }

    // innermost enclosing symbol for a byte offset (symbols sorted by start; nested ranges)
    const enclosingIdx = (offset) => {
        let best = -1;
        // binary search last symbol with startIndex <= offset, then walk up parents
        let lo = 0, hi = symbols.length - 1, cand = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (symbols[mid].startIndex <= offset) { cand = mid; lo = mid + 1; } else hi = mid - 1;
        }
        for (let i = cand; i >= 0; i = symbols[i].lexParent) {
            if (symbols[i].endIndex >= offset) { best = i; break; }
            // not containing: try previous siblings/ancestors
            if (symbols[i].lexParent < 0) {
                // scan backwards for a container that encloses offset
                for (let j = i - 1; j >= 0; j--) if (symbols[j].startIndex <= offset && symbols[j].endIndex >= offset) { best = j; break; }
                break;
            }
        }
        return best;
    };

    // ── lexical scopes: callables and types, plus anonymous functions (closures, lambdas) ──
    const scopes = [];        // { start, end, sym (owning symbol or -1), parent }
    for (let i = 0; i < symbols.length; i++) if (!VALUE_KINDS.has(symbols[i].kind)) scopes.push({ start: symbols[i].startIndex, end: symbols[i].endIndex, sym: i });
    for (const { node: n, block } of scopeNodes) {
        // a block of a language with block scoping (Rust: `{ … }`, a match arm, an `if let`) holds its
        // own locals but returns for the function around it
        if (block) { scopes.push({ start: n.startIndex, end: n.endIndex, sym: -1, block: true }); continue; }
        // `const f = () => …` / `m: function () {}`: the closure is the body of that symbol
        const own = n.parent ? byNodeId.get(n.parent.id) : undefined;
        scopes.push({ start: n.startIndex, end: n.endIndex, sym: own ?? -1 });
    }
    scopes.sort((a, b) => a.start - b.start || b.end - a.end);
    {
        const stack = [];
        for (let k = 0; k < scopes.length; k++) {
            while (stack.length && scopes[stack[stack.length - 1]].end <= scopes[k].start) stack.pop();
            scopes[k].parent = stack.length ? stack[stack.length - 1] : -1;
            stack.push(k);
        }
    }
    const scopeAt = (offset) => {
        let lo = 0, hi = scopes.length - 1, cand = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (scopes[mid].start <= offset) { cand = mid; lo = mid + 1; } else hi = mid - 1; }
        for (let k = cand; k >= 0; k = scopes[k].parent) if (scopes[k].end > offset) return k;
        return -1;
    };
    /** Where an expression is evaluated: enclosing symbol (for `this`/fields) + lexical scope (for locals). */
    const ctxAt = (offset) => ({ sym: enclosingIdx(offset), scope: scopeAt(offset) });
    /** The scope a declaration at `node` belongs to: the block around it, or the function where the language says so (a `var`). */
    const declScope = (node, scope) => {
        if (spec.functionScoped?.(node)) while (scope >= 0 && scopes[scope].block) scope = scopes[scope].parent;
        return scope;
    };

    // `scope:name` → the nodes that declare that name there (spec.localRange). A local that holds a function is a definition of
    // its own, found by its scope; what the file itself declares is no local
    const locals = new Map();
    for (const node of localNodes) {
        const k = defNameIds.has(node.id) ? -1 : declScope(node, scopeAt(node.startIndex));
        if (k < 0) continue;
        const key = k + ':' + node.text;
        const at = locals.get(key);
        if (at) at.push({ node }); else locals.set(key, [{ node }]);
    }
    /** Does the scope `k` declare `name` where `pos` is? */
    const declaresAt = (k, name, pos) => (locals.get(k + ':' + name) ?? []).some((d) => {
        const range = d.range !== undefined ? d.range : d.range = inTypeContext(d.node) ? false : spec.localRange(d.node);
        return range === true || (range && pos != null && range[0] <= pos && pos < range[1]);
    });
    // Definitions of a function or a class that no other definition holds, only a block or a callback (`describe('a', () => { const
    // setup = …; })`, `if (on) { const fmt = …; }`): seen in that block alone. Name → the definitions of that name a bare one may
    // mean, each with the range it is seen in and its place among the file's of the name. Only names with one in a block are kept
    let inBlocks = null;
    const blockDefinitions = () => {
        if (inBlocks) return inBlocks;
        inBlocks = new Map();
        const places = new Map();
        symbols.forEach((x, i) => { (places.get(x.name) ?? places.set(x.name, []).get(x.name)).push(i); });
        for (const [name, all] of places) {
            const seen = [];
            let some = false;
            all.forEach((i, nth) => {
                const x = symbols[i];
                if (['method', 'field', 'property'].includes(x.kind) || (x.kind === 'function' && x.owner && symbols[x.parentIdx]?.name !== x.owner)) return;
                let k = scopeAt(x.startIndex);
                while (k >= 0 && scopes[k].sym === i) k = scopes[k].parent;
                k = declScope(defNodes[i], k);
                const own = k; // (the block that is a function's whole body is the function's)
                while (k >= 0 && scopes[k].block && scopes[k].parent >= 0 && !scopes[scopes[k].parent].block && scopes[scopes[k].parent].end === scopes[k].end) k = scopes[k].parent;
                const local = k >= 0 && (scopes[k].sym < 0 || scopes[k].sym !== x.parentIdx);
                some ||= local && !VALUE_KINDS.has(x.kind);
                seen.push({ nth, local, from: own < 0 ? 0 : scopes[own].start, to: own < 0 ? Infinity : scopes[own].end });
            });
            if (some) inBlocks.set(name, seen);
        }
        return inBlocks;
    };
    /** Which definitions of the file a bare `name` at `pos` means, where some are in a block: `~def:0,2` by place, or `~but:1` for none of those. */
    const definitionsAt = (name, pos) => {
        const all = blockDefinitions().get(name);
        if (!all) return null;
        const seen = all.filter(d => d.from <= pos && pos < d.to), from = Math.max(...seen.map(d => d.from));
        return seen.length ? '~def:' + seen.filter(d => d.from === from).map(d => d.nth).join(',') : '~but:' + all.filter(d => d.local).map(d => d.nth).join(',');
    };
    let typeParams = null;
    /** Is a type written `name` at `pos` a type parameter of what is around it (`class Box<Item>`, `infer Item`), whatever the file declares or imports under that name? */
    const isTypeParameter = (name, pos) => {
        if (!typeParams) {
            typeParams = new Map();
            for (const p of root.descendantsOfType(['type_parameter', 'type_parameter_declaration', 'infer_type', 'mapped_type_clause'])) {
                const around = p.type === 'infer_type' ? closest(p, 'conditional_type') : p.type === 'mapped_type_clause' ? p.parent : p.parent?.parent;
                const names = p.type === 'type_parameter_declaration' ? p.childrenForFieldName('name') : [p.childForFieldName('name') ?? p.namedChildren.find(c => /identifier$/.test(c.type))];
                if (around) for (const n of names) if (n) (typeParams.get(n.text) ?? typeParams.set(n.text, []).get(n.text)).push([around.startIndex, around.endIndex]);
            }
        }
        return !!typeParams.get(name)?.some(([from, to]) => from <= pos && pos < to);
    };
    /** Is `name` at `pos` a parameter or a local of a function around it, whatever the file declares or imports under that name? */
    const isLocal = (ctx, name, pos) => {
        if (locals.size) for (let k = ctx.scope; k >= 0; k = scopes[k].parent) if (declaresAt(k, name, pos)) return true;
        return false;
    };

    // ── imports ────────────────────────────────────────────────────────────────
    const imports = [];
    for (const n of importNodes) {
        for (const rec of spec.parseImport(n, source)) imports.push({ ...rec, line: n.startPosition.row + 1 });
    }
    for (const { node, srcNode } of requireCalls) {
        for (const rec of spec.parseRequire(node, srcNode)) imports.push({ ...rec, line: node.startPosition.row + 1 });
    }
    // what a file hands out by a list or as its default (`export { impl as api }`, `export default router`) is exported
    // too: 2, for not under its own name because it is declared so (what it is called outside is in the records)
    const listed = new Set(imports.filter(i => i.source == null && i.imported).map(i => i.imported));
    for (const s of symbols) {
        if (s.isDefault) { if (!imports.some(i => i.source == null && i.reexport === 'default')) imports.push({ source: null, imported: s.name, local: null, reexport: 'default', line: s.startLine }); s.exported = 2; }
        else if (s.parentIdx < 0 && !s.exported && listed.has(s.name)) s.exported = 2;
        else if (s.parentIdx >= 0 && symbols[s.parentIdx].exported === 2 && MEMBER_PARENT.has(symbols[s.parentIdx].kind) && s.visibility !== 'private') s.exported = 2;
        delete s.isDefault;
    }
    const imported = new Set(imports.map(i => i.local).filter(Boolean));
    const extra = spec.fileInfo ? spec.fileInfo(root, source) : null;
    // `externalReceivers` are names whose members never lead into a repository, unless in this file the name is
    // something else: what it declares, or what it imports from another place (`from .utils import logging`)
    const wellKnown = (name) => {
        if (symbols.some(s => s.name === name && s.parentIdx < 0)) return false;
        return !spec.wellKnown || spec.wellKnown(name, imports.find(i => i.local === name)?.source ?? null, { imports, package: extra?.package });
    };
    const external = new Set(spec.externalReceivers ? [...spec.externalReceivers].filter(wellKnown) : []);

    // ── type evidence (local bindings, class fields, returns) ────────────────
    //
    // Types are strings the resolver understands:
    //   'T' / 'T[]'   (a collection of) a named type
    //   'T{}'         a map (dictionary) whose values are T
    //   'call:f'      the return type of callable f (resolved globally)
    //   '…#a#b'       member a, then member b, of the preceding type (crosses files)
    //   '[]' after a call/member part: the element type of that part
    //   '!'           a value whose members never live in the repository (primitives, arrays)
    //   'cb:i:j:f'    parameter j of the function passed as argument i to callable f, typed by
    //                 f's signature (f: `name`, `@module.name`, or `<type>::name` with # as ~)
    //   'arg:i:f'     parameter i of callable f, as its signature declares it (f as for `cb:`)
    //   'alt:(T;U^a)' one of these types (T, or what the member a of U is of; # as ^)
    const deferred = (t) => /^(?:call|cb|arg|alt):/.test(t) || t.includes('#');
    const typeText = (t) => {
        const n = normalizeType(t, spec);
        if (!n) return null;
        // (kept by name where the repository may implement its traits for it: `impl Ext for str`, see `stdMethods`)
        return !/(\[\]|\{\})$/.test(n) && spec.isPrimitiveType?.(n) && !spec.stdMethods ? '!' : n;
    };
    /**
     * The type arguments `raw` writes for the type `name`, lifetimes apart, as one text; null when
     * none (or not a plain name). `params` are the type parameters in scope where it is written
     * (name → bound, or null): an argument that is one stands for its bound, and one made of any
     * is not known here (`_`).
     */
    const writtenArguments = (raw, name, params = null) => {
        if (!/^[A-Za-z_]\w*$/.test(name)) return null;
        const m = new RegExp('(?:^|[^\\w])' + name + '\\s*<').exec(raw);
        if (!m) return null;
        let depth = 0, end = -1;
        for (let k = m.index + m[0].length - 1; k < raw.length; k++) {
            if (raw[k] === '<') depth++;
            else if (raw[k] === '>' && raw[k - 1] !== '-' && raw[k - 1] !== '=' && --depth === 0) { end = k; break; }
        }
        if (end < 0) return null;
        const args = splitTop(raw.slice(m.index + m[0].length, end), ',').map(a => a.trim()).filter(a => a && !a.startsWith("'")).map((a) => {
            if (!params?.size) return a;
            const bound = params.get(a);
            if (bound !== undefined) return bound && /^[\w:]+$/.test(bound) ? bound : '_';
            return (a.match(/[A-Za-z_]\w*/g) ?? []).some(w => params.has(w)) ? '_' : a;
        });
        const text = args.join(',').replace(/\s+/g, ' ');
        return args.some(a => a !== '_') && !/[#]/.test(text) && !text.endsWith('[]') ? text : null;
    };
    /** The type parameters a generic item declares, from its signature (`struct Tx<'a, T, S: Semaphore>`): name → bound, or null. */
    const sigTypeParams = (sig, name) => {
        const out = new Map();
        const m = sig ? new RegExp('(?:^|[^\\w])' + name.replace(/[$]/g, '\\$&') + '\\s*<').exec(sig) : null;
        if (!m) return out;
        let depth = 0, end = -1;
        for (let k = m.index + m[0].length - 1; k < sig.length; k++) {
            if (sig[k] === '<') depth++;
            else if (sig[k] === '>' && sig[k - 1] !== '-' && sig[k - 1] !== '=' && --depth === 0) { end = k; break; }
        }
        if (end < 0) return out;
        for (const part of splitTop(sig.slice(m.index + m[0].length, end), ',')) {
            const q = /^(?:const\s+)?([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*(?:=.*)?$/s.exec(part.trim());
            if (q) out.set(q[1], q[2]?.trim() || null);
        }
        return out;
    };
    /** The type parameters in scope at a node: name → bound, or null. */
    const typeParamsIn = (node) => {
        const out = new Map();
        for (const name of spec.typeParamsAt?.(node) ?? []) out.set(name, spec.typeParamBound?.(node, name) ?? null);
        return out;
    };
    // narrowed types by source range: { key (receiver descriptor), type, from, to }
    const narrowed = [];
    if (/\binstanceof\b|\bisinstance\s*\(/.test(source)) {
        for (const r of typeNarrowings(root, source)) {
            const key = receiverDescriptor(r.subject, spec), type = typeText(r.type.text);
            if (type && type !== '!' && /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(key)) narrowed.push({ key, type, from: r.from, to: r.to });
        }
    }
    /** The narrowest type test that holds at `pos` for `key` (`x`, `this.x`). */
    const narrowedAt = (pos, key) => {
        let best = null;
        for (const r of narrowed) if (r.key === key && r.from <= pos && pos < r.to && (!best || r.to - r.from < best.to - best.from)) best = r;
        return best?.type ?? null;
    };
    const localTypes = new Map();   // `${scope}:${name}` -> binding record | { conflict }
    const sameBinding = (a, b) => a.type === b.type && a.call === b.call && a.expr === b.expr && a.elem === b.elem && a.each === b.each && a.nth === b.nth && a.cb === b.cb && a.inline === b.inline && a.inlineElem === b.inlineElem;
    // `helper((err, socket) => socket.send())`: an untyped parameter of a function passed to a call
    // takes its type from the callee's signature, resolved across files (the `cb:` types above)
    for (const { call, fn, arg } of cbSites) {
        const args = call.childForFieldName('arguments')?.namedChildren.filter(n => n.type !== 'comment') ?? [];
        const i = args.findIndex(n => n.id === arg.id);
        // `xs.forEach(x => …)`, `p.then(({ a }) => …)`: what the method hands its callback is an element of the collection, or the value itself
        const on = fn.childForFieldName('object') ?? fn.childForFieldName('value');
        const called = (fn.childForFieldName('property') ?? fn.childForFieldName('field') ?? fn.childForFieldName('name'))?.text;
        const takes = (arg.childForFieldName('parameters')?.namedChildCount ?? 0) || 1;
        const handed = on ? spec.callbackElements?.get(i ? `${called}/${i}` : `${called}(${takes})`) ?? (i ? null : spec.callbackElements?.get(called)) : null;
        if (handed) {
            const list = arg.childForFieldName('parameters'), one = arg.childForFieldName('parameter');
            const params = one ? [one] : list?.type === 'identifier' ? [list] : list ? placesOf(list) : [];
            const value = handed === 'value', of = receiverDescriptor(on, spec);
            for (const j of value ? [0] : handed) {
                const p = params[j];
                let pat = p && !p.childForFieldName('type') ? p.childForFieldName('pattern') ?? p : null;
                while (pat && /^(?:reference|mut|ref)_pattern$/.test(pat.type)) pat = pat.namedChildren.at(-1); // Rust `|&x|`
                // `Object.entries(o).map(([k, v]) => …)`, `… ([k, { a }]) => …`
                const entry = pat?.type === 'array_pattern' && !value ? spec.entriesOf?.(on, (n) => receiverDescriptor(n, spec), true) : null;
                const taken = (pattern, recv) => {
                    for (const { key, name } of spec.patternKeys(pattern)) {
                        if (recv) rawRefs.push({ node: key, nameNode: key, kind: 'read', recvNode: null, recv });
                        if (name) binds.push({ node: call, name: name.text, at: name.startIndex, expr: memberOfDescriptor(recv, key.text) });
                    }
                };
                if (pat?.type === 'tuple_pattern' && spec.unpackEach) for (const { name, ...of } of spec.unpackEach(pat, on, (n) => receiverDescriptor(n, spec))) binds.push({ node: call, name, ...of });
                else if (entry) {
                    const v = pat.namedChildren[1];
                    if (v?.type === 'identifier') binds.push({ node: call, name: v.text, at: v.startIndex, each: entry });
                    else if (v?.type === 'object_pattern') taken(v, elementOfDescriptor(entry));
                }
                else if (pat?.type === 'identifier') binds.push({ node: call, name: pat.text, at: pat.startIndex, [value ? 'expr' : 'each']: of });
                else if (pat?.type === 'object_pattern') taken(pat, value ? (CHAIN_RE.test(of) ? of : null) : elementOfDescriptor(of));
            }
            continue;
        }
        const callee = (fn.type === 'method_invocation' ? (on ? on.text + '.' : '') + called : fn.text).replace(/\s+/g, '').replace(/\?\./g, '.');
        if (i < 0 || !spec.typedCallbacks || !/^(?:this\.)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,2}$/.test(callee)) continue;
        const dot = callee.lastIndexOf('.');
        const recv = dot > 0 ? callee.slice(0, dot) : '', method = callee.slice(dot + 1);
        const list = arg.childForFieldName('parameters');
        const params = list?.type === 'identifier' ? [list] : list?.namedChildren ?? [arg.childForFieldName('parameter')].filter(Boolean);
        params.filter(p => p.type !== 'comment').forEach((p, j) => {
            const pat = (p.type === 'required_parameter' || p.type === 'optional_parameter') && !p.childForFieldName('type') ? p.childForFieldName('pattern') : p;
            const cb = { recv, method, i, j, isNew: call.type === 'new_expression' };
            if (pat?.type === 'identifier') binds.push({ node: call, name: pat.text, at: pat.startIndex, cb });
            else if (pat?.type === 'object_pattern') {
                // `each(({ a }) => …)`: the parameter under a name of its own, for its parts to be read from it
                const whole = `$at${pat.startIndex}`;
                binds.push({ node: call, name: whole, at: pat.startIndex, cb });
                for (const { key, name } of spec.patternKeys(pat)) {
                    rawRefs.push({ node: key, nameNode: key, kind: 'read', recvNode: null, recv: whole });
                    if (name) binds.push({ node: call, name: name.text, at: name.startIndex, expr: memberOfDescriptor(whole, key.text) });
                }
            }
        });
    }
    // the type `this`/`self` denotes inside a symbol: its class, or the receiver type of an
    // out-of-body method (Rust impl blocks, Go receivers) — { idx: class symbol or -1, name }
    const classByName = new Map();
    const selfType = (encl) => {
        const cls = classOf(encl, symbols);
        if (cls >= 0) return { idx: cls, name: symbols[cls].qname };
        for (let i = encl; i >= 0; i = symbols[i].parentIdx) {
            const o = symbols[i].owner;
            if (!o) continue;
            if (!classByName.has(o)) classByName.set(o, symbols.findIndex(x => x.name === o && CLASS_KINDS.has(x.kind)));
            const j = classByName.get(o);
            return { idx: j, name: j >= 0 ? symbols[j].qname : o };
        }
        return null;
    };
    // where a language rebinds a name in sequence (Rust `let x = …; let x = x.y();`), every binding
    // of a scope is kept with where it starts to hold: a `let` after its statement, a pattern of a
    // match arm, `if let` or `for` over that construct's own scope
    const sequential = new Map();   // `${scope}:${name}` -> binding records by position
    // where assignments make the variable (Python), each is kept with the block it stands in
    const flows = new Map();        // `${scope}:${name}` -> [{ from, block: [start, end], val }]
    const MAX_FLOW = 64;            // assignments of one name a function may have and still be told apart
    const blockOf = (node) => { let p = node.parent; while (p.parent && p.type !== 'block') p = p.parent; return [p.startIndex, p.endIndex]; };
    /** The assignments one of which holds at `ctx.pos`: the last one no path to there goes round, and those in branches after it. */
    const flowAt = (k, key, ctx) => {
        const all = flows.get(key);
        if (!all || all.length < 2 || all.length > MAX_FLOW || ctx.pos == null) return null;
        let inner = false; // a function inside sees whatever was assigned last
        for (let s = ctx.scope; s >= 0 && s !== k; s = scopes[s].parent) inner ||= scopes[s].sym >= 0;
        const before = inner ? all : all.filter(f => f.from <= ctx.pos).sort((a, b) => a.from - b.from);
        const last = inner ? -1 : before.findLastIndex(f => f.block[0] <= ctx.pos && ctx.pos < f.block[1]);
        const live = (before.length ? before.slice(Math.max(0, last)) : all).map(f => f.val);
        // a variable declared with a type is of that type, or of the one of what it was given since (`path: str | Path`, `path = Path(path)`)
        const declared = live.find(v => v.declared) ?? all.find(f => f.val.declared)?.val;
        return declared && live.includes(declared) ? declared : live.length === 1 && !declared ? live[0] : { flow: live, declared, ctx, end: live[0].end };
    };
    const setLocalAt = (scope, name, val, node = null) => {
        const k = scope + ':' + name;
        // what a call hands a function written in it is what types the parameter, which has no other binding there
        if (val.param && localTypes.get(k)?.handed) return;
        if (val.handed && localTypes.get(k)?.param) { localTypes.delete(k); flows.delete(k); }
        if (spec.flowTypes && node) (flows.get(k) ?? flows.set(k, []).get(k)).push({ from: node.childForFieldName('body')?.startIndex ?? node.endIndex, block: blockOf(node), val });
        if (spec.shadowing) {
            const list = sequential.get(k) ?? sequential.set(k, []).get(k);
            list.push(val);
        }
        const prev = localTypes.get(k);
        if (!prev) localTypes.set(k, val);
        // an untyped parameter later assigned a value (`def f(app): app = Flask()`): the value's type
        // holds from the assignment on; before it the parameter is whatever the caller passed
        // an annotated name (`request: Request`) keeps its declared type through later assignments of
        // values whose type is not written (`request = next(flow)`), as a type checker holds it
        else if (spec.localNames && prev.declared && !val.declared && !val.type) prev.end = Math.min(prev.end, val.end);
        else if (spec.localNames && val.declared && !prev.declared && !prev.type) localTypes.set(k, { ...val, end: Math.min(prev.end, val.end) });
        else if (spec.localNames && prev.opaque && prev.param && !val.opaque) localTypes.set(k, { ...val, end: prev.end, after: val.end });
        else if (!prev.conflict && !sameBinding(prev, val)) localTypes.set(k, { conflict: true, end: Math.min(prev.end, val.end) });
        else if (val.end < prev.end) prev.end = val.end;
    };
    const lookupLocal = (ctx, name, keepOpaque = false) => {
        for (let k = ctx.scope; ; k = scopes[k].parent) {
            const seq = spec.shadowing && ctx.pos != null ? sequential.get(k + ':' + name) : null;
            if (seq) {
                let best = null;
                for (const s of seq) if (s.from <= ctx.pos && (!best || s.from >= best.from)) best = s;
                if (best) return best.opaque && !keepOpaque ? null : best;
                if (k < 0) break;
                continue; // bound later in this scope: an outer binding holds here
            }
            const v = (spec.flowTypes && flowAt(k, k + ':' + name, ctx)) || localTypes.get(k + ':' + name);
            if (v) return v.conflict || (v.opaque && !keepOpaque) || (v.after != null && ctx.pos != null && ctx.pos < v.after) ? null : v;
            if (k < 0 || (declaresAt(k, name, ctx.pos) && !copies.has(k + ':' + name))) break; // (a local of no known type hides an outer one that has it)
        }
        return null;
    };
    const copies = new Set();
    const globals = new Set(globalNodes.map(n => scopeAt(n.startIndex) + ':' + n.text));
    for (const b of binds) {
        if (globals.size && globals.has(scopeAt(b.node.startIndex) + ':' + b.name)) continue;
        // `tc := tc` (a per-iteration copy for a closure): the same value under the same name, not a second binding
        if (b.expr && b.expr === b.name && !b.type && !spec.shadowing) { copies.add(scopeAt(b.node.startIndex) + ':' + b.name); continue; }
        const ctx = { ...ctxAt(b.node.startIndex), pos: b.node.startIndex };
        // the local is in effect from here on (Python: a loop's variable from its body on, a comprehension's in all of it)
        const end = !spec.flowTypes ? b.node.endIndex : b.node.type === 'for_in_clause' ? b.node.parent.startIndex : b.node.childForFieldName('body')?.startIndex ?? b.node.endIndex;
        const from = spec.shadowing && b.node.type !== 'let_declaration' && b.node.type !== 'parameter' ? b.node.startIndex : end;
        const argRaw = spec.bindingArgType ? spec.bindingArgType(b.node, (name) => lookupLocal(ctx, name, true)?.argRaw ?? null) : null;
        const setLocal = (scope, name, val) => setLocalAt(b.at != null ? scopeAt(b.at) : declScope(b.node, scope), name, { ...val, handed: b.at != null, raw: val.raw ?? (b.type && b.type !== 'var' ? b.type : null), argRaw, from }, b.node); // `raw`: the type as written
        if (b.variant) {
            const owner = b.variant.owner === 'Self' ? selfType(ctx.sym)?.name : b.variant.owner;
            if (owner) setLocal(ctx.scope, b.name, { type: owner + '#' + b.variant.field, ctx, end });
            continue;
        }
        // a type written in place (Go: `tc := struct { in Request; want string }{…}`, and a table of them)
        if (b.inline) { setLocal(ctx.scope, b.name, { inline: b.inline, inlineAt: b.inlineAt, ctx, end }); continue; }
        if (b.inlineElem) { setLocal(ctx.scope, b.name, { inlineElem: b.inlineElem, inlineAt: b.inlineAt, ctx, end }); continue; }
        // a function value (Go: `get := func() *T {…}`, a parameter `next func(k string) (T, error)`): what calling it gives
        if (b.fnResults) { setLocal(ctx.scope, b.name, { fnResults: b.fnResults.map(r => typeText(r)), ctx, end }); continue; }
        const typed = b.expr && /^(new|as) /.test(b.expr) ? b.expr.slice(3).trim() : null; // `new X(…)` / `… as X`
        let type = b.type ? typeText(b.type) : (b.new ? typeText(b.new) : typed ? typeText(typed) : b.expr === '!' ? '!' : null);
        // `me: &Arc<Self>` (Rust): Self is the type of the enclosing impl
        if (type && spec.shadowing && /^Self(\[\]|\{\})?$/.test(type)) { const st = selfType(ctx.sym)?.name; type = st ? st + type.slice(4) : null; }
        // a type parameter stands for its bound (`r: &mut R` with `R: Read`)
        if (type && spec.typeParamBound && /^[A-Z][\w$]*$/.test(type)) { const bound = spec.typeParamBound(b.node, type); if (bound) type = typeText(bound) ?? type; }
        // (the type arguments it is declared with go with it, where those are carried: `w: &Wrapper<Item>`)
        const targs = type && b.type && spec.valueTypeArguments ? writtenArguments(b.type, type, typeParamsIn(b.node)) : null;
        if (type) setLocal(ctx.scope, b.name, { type, ctx, end, raw: b.type ?? b.new ?? typed, declared: !!b.type, targs });
        else if (b.type && inPlaceType(b.type)) setLocal(ctx.scope, b.name, { inline: inPlaceType(b.type), inlineParam: b.inlineParam, ctx, end }); // `x: { a: A; … }`
        else if (b.type && spec.inPlaceElements?.(b.type.trim()) === '[]') setLocal(ctx.scope, b.name, { inlineElem: /\{[^]*\}/.exec(b.type)[0], inlineParam: b.inlineParam, ctx, end }); // `xs: { a: A }[]`
        else if (b.call) setLocal(ctx.scope, b.name, { call: b.call, ctx, end });
        else if (b.cb) setLocal(ctx.scope, b.name, { cb: b.cb, ctx, end });
        else if (b.expr && b.expr !== '?' && b.expr !== 'null' && b.expr !== b.name) setLocal(ctx.scope, b.name, { expr: b.expr, given: b.given, ctx, end });
        else if (b.elem && b.elem !== '?') setLocal(ctx.scope, b.name, { elem: b.elem, ctx, end });
        else if (b.each && b.each !== '?') setLocal(ctx.scope, b.name, { each: b.each, nth: b.nth, ctx, end: b.at ?? end });
        else if (b.type || (b.expr && b.expr !== 'null') || b.local || (spec.flowTypes && (b.elem || b.each))) setLocal(ctx.scope, b.name, { opaque: true, param: !!b.local && !b.type && !b.expr, ctx, end }); // shadows outer bindings
    }
    // …and what is known of it ends where it is bound again in a way read nowhere here (`import x as item`, `except E as item`, `*item, z = xs`)
    const bindSpans = new Map(); // name → where its bindings stand
    if (spec.flowTypes) for (const b of binds) (bindSpans.get(b.name) ?? bindSpans.set(b.name, []).get(b.name)).push([b.node.startIndex, b.node.childForFieldName('body')?.startIndex ?? b.node.endIndex]);
    if (spec.flowTypes) for (const [n, name] of [...localNodes.map(n => [n, n.text]), ...importNodes.flatMap(n => spec.parseImport(n, source).map(i => [n, i.local]))]) {
        const scope = declScope(n, scopeAt(n.startIndex));
        if (!localTypes.has(scope + ':' + name)) continue;
        const from = n.startIndex, to = n.endIndex;
        if (!bindSpans.get(name)?.some(([a, b]) => a <= from && to <= b)) setLocalAt(scope, name, { opaque: true, ctx: { ...ctxAt(n.startIndex), pos: n.startIndex }, end: n.endIndex }, n);
    }
    /** A local binding of `name` (typed or not) is visible at ctx: it shadows globals and builtins. */
    let fieldArgs = null;
    /** `classIdx:field` → { type, text } for the fields whose type is written with type arguments (`w: Wrapper<Item>`: Wrapper, `Item`). */
    const fieldArguments = () => {
        if (fieldArgs) return fieldArgs;
        fieldArgs = new Map();
        for (const x of symbols) {
            if ((x.kind !== 'field' && x.kind !== 'property') || x.parentIdx < 0 || !x.type || !x.sig) continue;
            const holder = symbols[x.parentIdx];
            const text = writtenArguments(x.sig.slice(x.sig.indexOf(':') + 1), x.type, sigTypeParams(holder.sig, holder.name));
            if (text) fieldArgs.set(x.parentIdx + ':' + x.name, { type: x.type, text });
        }
        return fieldArgs;
    };
    let inPlace = null;
    /** `classIdx:field` of the fields whose type declares fields of its own in place. */
    const inPlaceFields = () => {
        if (inPlace) return inPlace;
        inPlace = new Set();
        for (const x of symbols) {
            const holder = (x.kind === 'field' || x.kind === 'property') && x.parentIdx >= 0 ? symbols[x.parentIdx] : null;
            if (holder && (holder.kind === 'field' || holder.kind === 'property') && holder.parentIdx >= 0) inPlace.add(holder.parentIdx + ':' + holder.name);
        }
        return inPlace;
    };
    let ownCalls = null;
    // (a method is reached by a bare name only where members are in scope without `this`: a Go, Python or JavaScript `len(x)` is never the file's own method `len`)
    const ownCallables = () => ownCalls ??= new Set(symbols.filter(x => CALLABLE_KINDS.has(x.kind) && (spec.implicitThis || x.kind === 'function')).map(x => x.name));
    const isDeclared = (ctx, name) => {
        for (let k = ctx.scope; ; k = scopes[k].parent) {
            if (localTypes.has(k + ':' + name)) return true;
            if (k < 0) break;
        }
        return false;
    };
    // (what a class body assigns is an attribute, not a local, even where it is in scope: spec.classScope)
    const classScope = (k) => (spec.classScope || spec.localRange) && scopes[k].sym >= 0 && CLASS_KINDS.has(symbols[scopes[k].sym].kind);
    /** Declared in a function's scope (not at the top level of the file) before `pos`. */
    const isDeclaredLocally = (ctx, name, pos) => {
        for (let k = ctx.scope; k >= 0; k = scopes[k].parent) if ((localTypes.get(k + ':' + name)?.end ?? Infinity) <= pos && !classScope(k)) return true;
        return false;
    };
    /** Declared in a function around, wherever in it (Python: a name a function assigns is its own in all of it). */
    const declaredInFunction = (ctx, name) => {
        for (let k = ctx.scope; k >= 0; k = scopes[k].parent) if (localTypes.has(k + ':' + name) && !classScope(k)) return true;
        return false;
    };
    /** `name` at `pos` is a parameter of the enclosing function that no annotation or assignment types yet. */
    const isUntypedParam = (ctx, name, pos) => {
        for (let k = ctx.scope; k >= 0; k = scopes[k].parent) {
            const v = localTypes.get(k + ':' + name);
            if (v) return !!v.param && (v.after == null || pos < v.after) || (v.after != null && pos < v.after);
        }
        return false;
    };
    const fieldTypes = new Map();   // `${classIdx}:${field}` -> type string (see above)

    /** A member in a deferred type: where a field and a method may share a name (Java), a call is told by `()`. */
    const memberRef = (seg) => seg.name + (spec.distinctOverloads && seg.ops[0] === '()' ? '()' : '');
    /** Apply `()` / `[]` operators to a type string; null when the result is unknown. */
    const applyOps = (t, ops) => {
        for (const op of ops) {
            if (!t) return null;
            if (op === '()') { if (!deferred(t) || (t.startsWith('cb:') && !t.includes('#'))) return null; continue; } // a method's type is its return type
            if (deferred(t)) t += '[]';
            else if (t.endsWith('[]') || t.endsWith('{}')) t = t.slice(0, -2); // element / map value
            // a type declared as a collection (`type RouteList []Route`): an element of it, which
            // the resolver reads from the declaration
            else if (/^[A-Za-z_$][\w$.]*$/.test(t)) t += '#[]';
            else return null; // indexing an untyped object
        }
        return t;
    };
    // Iterating a map yields keys or entries except where the language hands out values (Go's
    // `range`). A named type may be a collection class (`class Registry extends Map<string,
    // Module>`), which only the resolver can tell: `T#[]` is an element of T itself.
    const elemOf = (t) => (!t || t === '!' ? null : deferred(t) ? t + '[]' : t.endsWith('[]') ? t.slice(0, -2)
        : t.endsWith('{}') ? (spec.mapIterValues ? t.slice(0, -2) : null) : t + '#[]');
    // what an element-wise method hands its callback (`xs.forEach(x => …)`): an element, or a map's value
    // (in Rust an `Option<T>` is read as T: `opt.map(|x| …)` hands the value itself)
    const eachOf = (t) => (!t || t === '!' ? null : deferred(t) ? t + '[]' : /(\[\]|\{\})$/.test(t) ? t.slice(0, -2) : spec.optionIsValue ? t : t + '#[]');
    /** A callable as the resolver finds it (`name`, `@module.name`, `<type>::name`), or null when it cannot be named. */
    const calleeTarget = (recv, method, ctx, depth) => {
        if (!recv) return isLocal(ctx, method, ctx.pos) ? null : method; // a function in scope or imported
        if (recv === 'this') {
            const st = selfType(ctx.sym);
            return st ? st.name + '::' + method : null;
        }
        const rt = inferType(recv, ctx, depth + 1);
        if (rt && rt !== '!' && !/(\[\]|\{\})$/.test(rt)) return rt.replace(/#/g, '~') + '::' + method;
        if (!rt && !isDeclared(ctx, recv.split('.')[0])) return '@' + recv + '.' + method; // module, namespace or class
        return null;
    };
    /** The `cb:` type of a callback parameter, or null when the callee cannot be named. */
    const callbackType = ({ recv, method, i, j, isNew }, ctx, depth) => {
        const target = isNew ? method + '::constructor' : calleeTarget(recv, method, ctx, depth);
        return target ? `cb:${i}:${j}:${target}` : null;
    };
    /**
     * The type an object literal is written against (spec.literalContext), as a type string: what
     * its keys are members of. null where the code around it does not say.
     */
    const literalTypes = new Map(); // by node: a literal of a thousand keys is typed once
    const literalType = (obj, ctx, depth = 0) => {
        if (literalTypes.has(obj.id)) return literalTypes.get(obj.id);
        let t = contextType(obj, ctx, depth);
        if (t && t !== '!' && obj.type === 'object' && (deferred(t) || !/(\[\]|\{\})$/.test(t))) {
            // with the keys it sets, which tell the alternatives of a union apart (`T#|a,b`)
            const keys = [...new Set(spec.literalKeys?.(obj) ?? [])].sort();
            if (keys.length && keys.length <= 12) t = `${t}#|${keys.join(',')}`;
        }
        literalTypes.set(obj.id, t);
        return t;
    };
    const contextType = (obj, ctx, depth) => {
        const c = depth < 4 ? spec.literalContext(obj) : null;
        if (!c) return null;
        if (c.type) return typeText(c.type);
        if (c.elementOf) {
            const d = receiverDescriptor(c.elementOf, spec);
            return d && d !== '?' && d !== 'this' ? elemOf(inferType(d, ctx)) : null;
        }
        if (c.member) {
            const t = literalType(c.member, ctx, depth + 1);
            return !t || t === '!' || /(\[\]|\{\})$/.test(t) ? null : `${t}#${c.key}`;
        }
        if (c.element) return elemOf(literalType(c.element, ctx, depth + 1));
        if (c.assign) {
            const d = receiverDescriptor(c.assign, spec);
            return d && d !== '?' && d !== 'this' ? inferType(d, { ...ctx, receiver: true }) : null;
        }
        const callee = c.fn.text.replace(/\s+/g, '').replace(/\?\./g, '.').replace(/!(?=\.|$)/g, '');
        if (!/^(?:this\.)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,2}$/.test(callee)) return null;
        const dot = callee.lastIndexOf('.');
        // a construction: the parameter of the type's constructor
        if (c.isNew) return `arg:${c.i}:${callee.slice(dot + 1)}::constructor`;
        const target = calleeTarget(dot > 0 ? callee.slice(0, dot) : '', callee.slice(dot + 1), ctx, depth);
        return target ? `arg:${c.i}:${target}` : null;
    };
    /** The inline type of a value, and where it is written: its own, or that of the collection it is an element of (`for _, tc := range tests`). */
    const inlineOf = (v, depth = 0) => {
        const elementIn = (l) => (l?.inlineElem ? { text: l.inlineElem, at: l.inlineAt } : null);
        if (v.inline) return { text: v.inline, at: v.inlineAt };
        const of = v.elem ?? v.each;
        if (of && /^[A-Za-z_$][\w$]*$/.test(of)) return elementIn(lookupLocal(v.ctx, of));
        // a copy of such a value (`tc := tc` before a closure, `tt := tests[i]`): what it was copied from,
        // looked up from just before the copy so that `tc := tc` finds the outer one
        if (v.expr && depth < 4 && v.ctx?.pos != null) {
            const m = /^([A-Za-z_$][\w$]*)(\[\])?$/.exec(v.expr);
            const src = m ? lookupLocal({ ...v.ctx, pos: v.ctx.pos - 1 }, m[1]) : null;
            if (src && src !== v) return m[2] ? elementIn(src) : inlineOf(src, depth + 1);
        }
        return null;
    };
    // the local a call of `name` at `ctx.pos` goes through: one declared in a function after that
    // point is not it yet (`process().M()` before `process := func() *B {…}` calls the package's)
    const funcValue = (ctx, name) => {
        const v = lookupLocal(ctx, name);
        return v && ctx.pos != null && v.ctx?.scope >= 0 && v.end > ctx.pos ? null : v;
    };
    const packaged = (segs) => {
        const k = spec.nestedTypes ? segs.findIndex(s => !/^[a-z]\w*$/.test(s.name) || s.ops.length) : 0;
        return k > 0 && !segs[k].ops.length && /^[A-Z]\w*[a-z]/.test(segs[k].name) ? k : 0;
    };
    const withGiven = (t, given) => (given && t && deferred(t) ? `${t}#@${given}` : t);
    const bindingType = (v, depth) => {
        if (v.type) return v.type;
        // several assignments, any of which may hold here: what they agree on, else one of their types
        if (v.flow) {
            const types = [...new Set(v.flow.map(f => (f.flowType !== undefined ? f.flowType : f.flowType = bindingType(f, depth + 1))))], own = types.filter(t => t && t !== '!' && !t.includes('alt:('));
            const d = v.declared?.type;
            if (d && (!own.length || own.some(deferred))) return own.length ? `alt:(${[...own, '=' + d].map(t => t.replace(/#/g, '^')).join(';')})` : d;
            return own.length > 1 ? `alt:(${own.map(t => t.replace(/#/g, '^')).join(';')})` : own[0] ?? (types.length === 1 ? types[0] : null);
        }
        if (v.call) {
            // …of a local function value (`c, err := next(k)`): its first result
            const fv = spec.funcResults && v.ctx && /^[A-Za-z_]\w*$/.test(v.call) ? funcValue(v.ctx, v.call) : null;
            if (fv && !fv.fnResults && fv.type && /^[A-Za-z_][\w.]*$/.test(fv.type)) return fv.type + '#()';
            return fv?.fnResults ? fv.fnResults[0] ?? null : 'call:' + v.call;
        }
        if (v.cb) return depth > 5 ? null : callbackType(v.cb, v.ctx, depth);
        if (v.expr) return withGiven(inferType(v.expr, v.ctx, depth + 1), v.given);
        if (v.elem) return elemOf(inferType(v.elem, v.ctx, depth + 1));
        if (v.each) {
            const of = inferType(v.each, v.ctx, depth + 1), one = eachOf(of);
            if (v.nth == null || !one) return one;
            // one name of a pair: an entry of a map is its key and its value
            return one.startsWith('(') ? tupleElement(one, v.nth) : v.nth === 1 && (deferred(of) || of.endsWith('{}')) ? one : null;
        }
        return null;
    };
    const SEG_RE = /^([A-Za-z_$@][\w$]*|\d+)((?:\(\)|\[\])*)$/;

    /** The bound a type parameter `name` has where `pos` is (see spec.typeParamBound), as a type string. */
    const boundAt = (pos, name) => {
        if (!spec.typeParamBound || pos == null || !/^[A-Z][\w$]*$/.test(name)) return null;
        const b = spec.typeParamBound(root.descendantForIndex(pos), name);
        return b ? typeText(b) : null;
    };
    // where each field was declared: a `T` in its type is the one in scope there (TypeScript), whatever `T` the
    // method that reads it has of its own. In Rust the bound is the one of the `impl` around the reading
    const fieldPos = new Map();
    const memberBound = (ctx, name, declaredAt) => boundAt(spec.boundsWhereDeclared ? declaredAt : ctx.pos, name);
    /** Static type of an expression descriptor evaluated in `ctx`, as far as this file tells. */
    const inferType = (desc, ctx, depth = 0) => {
        if (!desc || depth > 5 || desc === '?' || desc === 'super' || desc === 'null') return null;
        if (desc === '!') return '!';
        if (desc.startsWith(EITHER)) {
            // `this.runner ?? make()`: the type of the one that has a known type, else each of them (the resolver's to compare)
            const types = [...new Set(desc.slice(1).split(EITHER).map(d => inferType(d, ctx, depth + 1)))], own = types.filter(t => t && t !== '!' && !t.includes('alt:('));
            return own.length > 1 ? `alt:(${own.map(t => t.replace(/#/g, '^')).join(';')})` : own[0] ?? (types.length === 1 ? types[0] : null);
        }
        if (desc.startsWith('new ') || desc.startsWith('as ')) {
            const tn = desc.slice(3).trim();
            if (tn === 'Self' || tn === 'self' || tn === 'static' || tn === 'this') return selfType(ctx.sym)?.name ?? null;
            return typeText(tn);
        }
        // `(T).a().b`: a chain on a cast value (see receiverDescriptor)
        let cast = null;
        if (desc.startsWith('(')) {
            const k = desc.indexOf(')');
            if (k < 0 || desc[k + 1] !== '.') return null;
            cast = typeText(desc.slice(1, k));
            if (!cast) return null;
            desc = desc.slice(k + 2);
        }
        const segs = [];
        for (const p of desc.split('.')) {
            const m = SEG_RE.exec(p);
            if (!m) return null;
            segs.push({ name: m[1], ops: m[2].match(/\(\)|\[\]/g) ?? [] });
        }
        let t = null, i = 1;
        const first = segs[0];
        if (cast) { t = cast; i = 0; }
        else if (first.name === 'Self' && spec.shadowing && !first.ops.length) {
            // `Self::new()` (Rust): the enclosing type
            const st = selfType(ctx.sym);
            if (!st) return null;
            t = st.name;
        }
        else if (first.ops[0] === '()' && first.name !== 'this' && spec.selfNames.includes(first.name)) {
            // `cls(…)` (Python): an instance of the class
            const st = selfType(ctx.sym);
            if (!st) return null;
            t = applyOps(st.name, first.ops.slice(1));
        }
        else if (first.name === 'this') {
            const st = selfType(ctx.sym);
            if (!st) return null;
            if (segs.length === 1) return first.ops.length ? null : st.name;
            if (segs[1].ops[0] === '()' && spec.identityMethods?.has(segs[1].name)) {
                // `self.project()`, `self.clone()`: the same value, unless the type defines the method
                t = applyOps(st.name + '#~' + segs[1].name, segs[1].ops.slice(1));
            } else {
                const nt = ctx.pos != null && narrowed.length ? narrowedAt(ctx.pos, 'this.' + segs[1].name) : null;
                // (what a base may declare with a type is read there first, whatever this class assigns to it: the resolver)
                const own = !spec.inheritedFields || !spec.inheritedFields(symbols[st.idx]?.sig) || symbols.some(x => x.parentIdx === st.idx && x.name === segs[1].name);
                // (a field with fields written in place in its type, `req: IncomingMessage & { cleanup(): void }`, is read where those are known: the resolver)
                let ft = nt ?? (st.idx >= 0 && own && !inPlaceFields().has(st.idx + ':' + segs[1].name) ? fieldTypes.get(st.idx + ':' + segs[1].name) : null);
                // a field declared with type arguments carries them to what is read from it (`w: Wrapper<Item>`: `Wrapper#<Item>`)
                const args = ft && !nt && spec.valueTypeArguments && !segs[1].ops.length && segs.length > 2 ? fieldArguments().get(st.idx + ':' + segs[1].name) : null;
                if (ft && !nt) ft = memberBound(ctx, ft, fieldPos.get(st.idx + ':' + segs[1].name)) ?? ft; // `formatter: F` in `impl<W, F: Formatter>`
                // (`self.model(3)`, a field that is called: what its class's `__call__` gives, or an instance of the class it holds)
                if (ft && spec.calledBy && segs[1].ops[0] === '()') t = applyOps(ft + '#~' + spec.calledBy, segs[1].ops.slice(1));
                else t = applyOps(ft ?? st.name + '#' + memberRef(segs[1]), segs[1].ops);
                if (args && t === args.type) t += '#<' + args.text + '>';
            }
            i = 2;
        } else {
            const isCall = first.ops[0] === '()';
            const nt = !isCall && ctx.pos != null && narrowed.length ? narrowedAt(ctx.pos, first.name) : null;
            const v = isCall ? null : nt ? { type: nt } : lookupLocal(ctx, first.name);
            // a value of an inline object type: its member's written type
            // …or an element of a collection of them, indexed (`tests[i].want`)
            const inl = v && segs.length > 1 ? (!first.ops.length ? inlineOf(v)?.text : first.ops.length === 1 && first.ops[0] === '[]' ? v.inlineElem ?? null : null) : null;
            if (inl) { t = applyOps(typeText((spec.inlineMemberType ?? inlineMemberType)(inl, segs[1].name)), segs[1].ops); i = 2; }
            else if (v) {
                t = applyOps(bindingType(v, depth), first.ops);
                // a value declared with type arguments carries them to what is read from it (`w: &Wrapper<Item>`: `Wrapper#<Item>`)
                const args = t && v.targs && !first.ops.length && segs.length > 1 && t === v.type ? v.targs : null;
                if (args) t += '#<' + args + '>';
            }
            else if (isCall) {
                // a call of a local function value gives what its type says, not what a function of that name returns
                const fv = spec.funcResults ? funcValue(ctx, first.name) : null;
                // …and of a local whose type is a named function type, what that type says (`T#()`, the resolver's to read)
                const named = fv && !fv.fnResults && fv.type && /^[A-Za-z_][\w.]*$/.test(fv.type) ? fv.type + '#()' : null;
                // `v, ok := next(k)`: the name after the first is the result at its position (`next().1`), not a member of the first
                // (Python: an instance that is called, `model(3)`; a name for a class, `kind = Foo`, makes one of it)
                const obj = spec.calledBy ? lookupLocal(ctx, first.name) : null, of = obj && (obj.type || obj.flow || obj.expr?.endsWith(')')) ? bindingType(obj, depth + 1) : null;
                const at = fv?.fnResults && first.ops.length === 1 && segs[1] && /^\d+$/.test(segs[1].name) ? Number(segs[1].name) : -1;
                if (at >= 0) { t = applyOps(fv.fnResults[at] ?? null, segs[1].ops); i = 2; }
                else if (of && of !== '!') t = applyOps(of + '#~' + spec.calledBy, first.ops.slice(1));
                else t = applyOps(fv?.fnResults ? fv.fnResults[0] ?? null : named ?? (isLocal(ctx, first.name, ctx.pos) ? null : 'call:' + first.name), first.ops.slice(1));
            }
            // a type written with its package (Java: `org.jsoup.parser.Tag.valueOf(…)`)
            else if (packaged(segs) && !isDeclared(ctx, first.name)) { i = packaged(segs) + 1; t = segs.slice(0, i).map(x => x.name).join('.'); t = applyOps(t, segs[i - 1].ops); }
            else if (spec.implicitThis && classOf(ctx.sym, symbols) >= 0) {
                t = applyOps(fieldTypes.get(classOf(ctx.sym, symbols) + ':' + first.name) ?? null, first.ops);
                // a field the class inherits (declared in a base, maybe in another file): the resolver's to find
                if (!t && /^[a-z_]/.test(first.name) && !isDeclared(ctx, first.name)) t = applyOps(symbols[classOf(ctx.sym, symbols)].qname + '#' + memberRef(first), first.ops);
            }
            // a type parameter, in a path (`R::read(x)`) or as a value's type: its bound
            if (!t && !v && !first.ops.length && /^[A-Z]/.test(first.name)) t = boundAt(ctx.pos, first.name);
            // a unit struct used as a value (`Arc::new(Sender)`) is of its own type (Rust)
            // (as a receiver, `Limb::as_cast(t)`, the name is a path the resolver walks)
            if (!t && !v && spec.shadowing && !ctx.receiver && segs.length === 1 && !first.ops.length && /^[A-Z][a-z]/.test(first.name)) t = first.name;
            // `Type.staticField…`: a capitalised root that is not a local names a type
            if (!t && !v && segs.length > 1 && !first.ops.length && /^[A-Z]/.test(first.name)) t = first.name;
            // `b := Form`: a package-level variable, maybe of another file of the package; its type is
            // the resolver's to find (a Go name is never both a type and a value)
            else if (!t && !v && segs.length === 1 && !first.ops.length && spec.packageValues && !isDeclared(ctx, first.name)) t = first.name;
            // `pkg.New()` / `utils.makeFoo()`: a call through a module or import alias returns the callee's type;
            // so does one through a longer path (`grep::regex::RegexMatcherBuilder::new()`, `pkg.sub.make()`)
            else if (!t && !v && segs.length > 1 && !first.ops.length && !isLocal(ctx, first.name, ctx.pos)) {
                let k = 1;
                while (k < segs.length - 1 && !segs[k].ops.length) k++;
                if (segs[k].ops[0] === '()' && (k === 1 || spec.pathCalls || imported.has(first.name))) {
                    t = applyOps('call:' + segs.slice(0, k + 1).map(x => x.name).join('.'), segs[k].ops.slice(1));
                    i = k + 1;
                }
            }
        }
        for (; i < segs.length && t; i++) {
            const seg = segs[i];
            const call = seg.ops[0] === '()';
            // `Outer.this.m()` (Java, Kotlin, C#… inner classes): the enclosing instance of Outer
            if (i === 1 && seg.name === 'this' && !seg.ops.length && !deferred(t)) continue;
            const held = !deferred(t) && /(\[\]|\{\})$/.exec(t)?.[1]; // (a collection's `get_mut` hands back an element, a lock's the value in it)
            if (call && spec.identityMethods?.has(seg.name) && !(held && (held === '[]' ? spec.elementMethods : spec.mapMethods)?.has(seg.name))) {
                // `x.clone()`, `opt.unwrap()`: the same value — unless x's own type defines that method
                // (a repository type's `upgrade`), which only the resolver can tell: `T#~upgrade`
                t = applyOps(t === '!' || /(\[\]|\{\})$/.test(t) ? t : t + '#~' + seg.name, seg.ops.slice(1));
                continue;
            }
            if (t === '!') return '!';
            // `pair.0` of a tuple type `(A,B)` (see normalizeType)
            if (t.startsWith('(') && /^\d+$/.test(seg.name)) { t = applyOps(tupleElement(t, Number(seg.name)), seg.ops); continue; }
            if (!deferred(t) && t.endsWith('[]')) {
                // `list.get(0)`, `xs.first()`: collection accessors hand back an element; `xs.filter(f)` another collection of the same
                if (call && spec.elementMethods?.has(seg.name)) { t = applyOps(t.slice(0, -2), seg.ops.slice(1)); continue; }
                if (call && spec.sameElements?.has(seg.name)) { t = applyOps(t, seg.ops.slice(1)); continue; }
                return '!'; // any other member of a collection is the language's
            }
            if (!deferred(t) && t.endsWith('{}')) {
                // `m.get(k)` hands back a value, `m.values()` a collection of values
                if (call && spec.mapMethods?.has(seg.name)) { t = applyOps(t.slice(0, -2), seg.ops.slice(1)); continue; }
                if (call && spec.mapValueMethods?.has(seg.name)) { t = applyOps(t.slice(0, -2) + '[]', seg.ops.slice(1)); continue; }
                if (call && spec.sameElements?.has(seg.name)) { t = applyOps(t, seg.ops.slice(1)); continue; }
                if (call && spec.mapEntryMethods?.has(seg.name)) { t = applyOps(t + '[]', seg.ops.slice(1)); continue; }
                return '!';
            }
            // a field or a method's result typed by a type parameter of its type (`me.inner` with
            // `inner: W`, `self.get_pin_mut()` returning `Pin<&mut R>`, where `W: AsyncSeek`): the bound in scope here
            if (spec.typeParamBound && (!seg.ops.length || (call && seg.ops.length === 1))) {
                const base = t.replace(/(#~[\w$]+)+$/, '');
                const simple = /^[A-Za-z_$][\w$]*$/.test(base);
                const ci = simple ? symbols.findIndex(x => x.qname === base && CLASS_KINDS.has(x.kind)) : -1;
                const method = call && simple ? symbols.find(x => x.qname === base + '.' + seg.name && CALLABLE_KINDS.has(x.kind)) : null;
                const ft = !call ? (ci >= 0 ? fieldTypes.get(ci + ':' + seg.name) : null) : method?.type ?? null;
                const b = ft ? memberBound(ctx, ft, call ? method.startIndex : fieldPos.get(ci + ':' + seg.name)) : null;
                if (b) { t = b; continue; }
            }
            // Rust: a call `x.m()` names a method, never a field `m` (`(x.m)()` is the only way to call one):
            // the step is marked `m()` so the resolver skips a field of the same name (builder setters)
            t = applyOps(t + '#' + (spec.methodCallSteps ? seg.name + (call ? '()' : '') : memberRef(seg)), seg.ops);
        }
        return t;
    };

    // the fields a class declares with a type, which is theirs whatever they are given
    const declaredFields = new Set(symbols.filter(x => (x.kind === 'field' || x.kind === 'property') && x.parentIdx >= 0 && x.type && !x.type.startsWith('.') && typeText(x.type) !== '!').map(x => x.parentIdx + ':' + x.name));
    for (const f of fields) {
        const ctx = ctxAt(f.node.startIndex);
        const cls = classOf(ctx.sym, symbols);
        if (cls < 0 || (declaredFields.has(cls + ':' + f.name) && !f.type)) continue;
        let type = f.type ? typeText(f.type) : (f.new ? typeText(f.new) : null);
        if (!type && f.var) { const v = lookupLocal(ctx, f.var); type = v ? bindingType(v, 0) : null; }
        if (!type && f.call) type = 'call:' + f.call;
        if (!type && f.expr) type = withGiven(inferType(f.expr, ctx), f.given);
        if (!type) continue;
        const k = cls + ':' + f.name, known = fieldTypes.get(k);
        // (Python: a field given two kinds of value, `self.state = Idle()` and later `= Running()`, is one of them)
        if (known && spec.flowTypes && !f.type && !declaredFields.has(k) && type !== known && type !== '!' && !type.includes('alt:(')) {
            const all = known.startsWith('alt:(') ? known.slice(5, -1).split(';') : [known.replace(/#/g, '^')], one = type.replace(/#/g, '^');
            if (known !== '!' && !all.includes(one) && all.length < 8) fieldTypes.set(k, `alt:(${[...all, one].join(';')})`);
        }
        if (spec.flowTypes && f.type) declaredFields.add(k);
        if (!known || (spec.flowTypes && f.type)) { fieldTypes.set(cls + ':' + f.name, type); fieldPos.set(cls + ':' + f.name, f.node.startIndex); }
    }
    // declared field/property symbols carry their type too (struct fields, typed class attributes)
    for (let i = 0; i < symbols.length; i++) {
        const s = symbols[i];
        if ((s.kind === 'field' || s.kind === 'property') && s.parentIdx >= 0) {
            const k = s.parentIdx + ':' + s.name;
            if (s.type?.startsWith('.')) continue;
            if (s.type) { if (!fieldTypes.has(k) && typeText(s.type) !== '!') { fieldTypes.set(k, s.type); fieldPos.set(k, s.startIndex); } }
            else if (fieldTypes.has(k)) s.type = fieldTypes.get(k);
        }
    }
    // record inferred (assignment-based) field types as field symbols' type when the field itself
    // is not declared in the class body (common in Python/JS: self.x = X() in __init__)
    const inferredFields = [];
    for (const [k, type] of fieldTypes) {
        const [clsIdx, fname] = [Number(k.slice(0, k.indexOf(':'))), k.slice(k.indexOf(':') + 1)];
        inferredFields.push({ owner: symbols[clsIdx].qname, name: fname, type });
    }
    // positional fields of a tuple struct (`struct Override(Gitignore)`): `self.0` is a Gitignore
    for (const { owner, list, prefix } of tupleFields) {
        const idx = byNodeId.get(owner?.id);
        if (idx === undefined) continue;
        let k = 0;
        for (let i = 0; i < list.childCount; i++) {
            if (list.fieldNameForChild(i) !== 'type') continue;
            const type = typeText(list.child(i).text);
            if (type && type !== '!') inferredFields.push({ owner: symbols[idx].qname, name: prefix + k, type });
            k++;
        }
    }
    // module-level values typed by their initialiser (`export const api = new ApiClient()`), so
    // importers can reach the members of such singletons
    for (let i = 0; i < symbols.length; i++) {
        const s = symbols[i];
        if (s.type || (s.kind !== 'variable' && s.kind !== 'constant')) continue;
        let k = scopeAt(s.startIndex), v = localTypes.get(k + ':' + s.name);
        while (!v && k >= 0 && scopes[k].block) v = localTypes.get((k = scopes[k].parent) + ':' + s.name); // (a `var` is the function's)
        if (v && !v.conflict && !v.opaque) s.type = bindingType(v, 0);
    }
    // undeclared return types: all `return` expressions of a callable agree on one type
    const returns = new Map(); // symIdx -> [types]
    for (const n of retNodes) {
        const at = scopeAt(n.startIndex);
        let k = at;
        while (k >= 0 && scopes[k].block) k = scopes[k].parent;
        const owner = k >= 0 ? scopes[k].sym : -1;
        if (owner < 0 || symbols[owner].type || !CALLABLE_KINDS.has(symbols[owner].kind)) continue;
        const desc = receiverDescriptor(n, spec);
        if (desc === 'null') continue; // `return null` / `return None` keeps the other paths' type
        const list = returns.get(owner) ?? returns.set(owner, []).get(owner);
        list.push(withGiven(inferType(desc, { sym: owner, scope: at, pos: n.startIndex }), classGiven(n, spec)));
    }
    for (const [owner, types] of returns) {
        const uniq = new Set(types);
        if (uniq.size === 1 && !uniq.has(null)) symbols[owner].type = types[0];
    }

    /** Static types of a call's arguments, as far as literals, typed locals, casts and constructions tell (spec.argType). */
    const argTypesOf = (call, ctx) => {
        const list = call.childForFieldName('arguments') ?? call.namedChildren.find(c => c.type === 'argument_list');
        const args = list?.namedChildren.filter(c => !/comment/.test(c.type)) ?? [];
        // a local's declared type, else a field's of an enclosing class in this file (`replacementChar`)
        const fieldType = (name) => {
            for (let c = classOf(ctx.sym, symbols), g = 0; c >= 0 && g < 8; c = symbols[c].parentIdx >= 0 ? classOf(symbols[c].parentIdx, symbols) : -1, g++) {
                const f = symbols.find(s => s.parentIdx === c && s.name === name && VALUE_KINDS.has(s.kind));
                if (f) return f.rawType ?? f.type ?? null;
            }
            return null;
        };
        // a local whose type has no encoding (`Iterable<?>`) is still declared as written
        const declaredRaw = (name) => { for (let k = ctx.scope; ; k = scopes[k].parent) { const v = localTypes.get(k + ':' + name); if (v) return v.conflict ? null : v.raw ?? null; if (k < 0) return null; } };
        // a language that types locals by what their initial value shows (Rust) keeps that type apart from `raw`
        const rawOf = (name) => {
            if (spec.bindingArgType) {
                if (name.startsWith('self.')) return fieldType(name.slice(5));
                const v = lookupLocal(ctx, name, true);
                return v ? v.argRaw ?? null : isDeclared(ctx, name) ? null : fieldType(name);
            }
            const v = lookupLocal(ctx, name);
            return v ? v.raw ?? null : isDeclared(ctx, name) ? declaredRaw(name) : fieldType(name);
        };
        const out = args.map(n => spec.argType(n, rawOf) ?? '?');
        return out.some(t => t !== '?') ? out : null;
    };
    const inferReceiverType = (recv, ctx) => {
        if (!recv || recv === 'this') return null;
        const t = inferType(recv, { ...ctx, receiver: true });
        // a collection's own methods are the language's (Rust: the repository may implement a trait for it, `impl Buf for &[u8]`)
        return t && !deferred(t) && /(\[\]|\{\})$/.test(t) && !(spec.stdMethods && t.endsWith('[]')) ? '!' : t;
    };

    // the queries name the places where a bare name is called, passed, returned…; it is also read anywhere else in an
    // expression (`f || fallback`, `n > MAX`, `${PREFIX}`, `<p>{TITLE}</p>`). Where the names in scope come from the file (its own
    // and what it imports) only those are looked for; elsewhere (`outerNames`: Go's package, Java's class and what it extends)
    // any name that no function around it declares
    if (spec.names) {
        const own = new Set(symbols.filter(x => !['field', 'property', 'method'].includes(x.kind) && !(x.kind === 'constant' && !spec.outerNames && symbols[x.parentIdx]?.kind === 'enum')).map(x => x.name));
        // (what a class body assigns is in scope in the rest of that body, where the language says so)
        const inClass = new Set(spec.classScope ? symbols.filter(x => x.parentIdx >= 0 && CLASS_KINDS.has(symbols[x.parentIdx].kind)).map(x => x.parentIdx + ':' + x.name) : []);
        const bodyOf = (i) => { while (i >= 0 && (symbols[i].kind === 'field' || symbols[i].kind === 'property')) i = symbols[i].parentIdx; return i; };
        const anyName = spec.outerNames || (spec.localNames && imports.some(i => i.wildcard));
        for (const n of globalNodes) if (own.has(n.text)) rawRefs.push({ node: n, nameNode: n, kind: 'value', recvNode: null });
        const seen = new Set([...rawRefs.map(r => r.nameNode), ...defs.map(d => d.nameNode), ...localNodes].map(n => n.startIndex));
        const at = [];
        for (const m of source.matchAll(/[^\x00-\x7f]/.test(source) ? /[\p{L}_$][\p{L}\p{N}_$]*/gu : /[A-Za-z_$][\w$]*/g)) {
            const i = m.index;
            const known = anyName || own.has(m[0]) || imported.has(m[0]) || spec.globalNames?.(m[0]);
            if (seen.has(i) || !(known || inClass.size) || (source[i - 1] === '.' && source[i - 2] !== '.')) continue;
            const ctx = ctxAt(i);
            if (!known && !inClass.has(bodyOf(ctx.sym) + ':' + m[0])) continue;
            if (isLocal(ctx, m[0], i) || (spec.localNames && declaredInFunction(ctx, m[0]))) continue;
            at.push(i);
        }
        identifiersAt(root, at, (node, around, field) => {
            if (!spec.names(around, field, node, imported) || (around === 'assignment' && globals.has(scopeAt(node.startIndex) + ':' + node.text))) rawRefs.push({ node, nameNode: node, kind: 'value', recvNode: null });
        });
    }

    // ── references ─────────────────────────────────────────────────────────────
    const refs = [];
    let scopeNames = null;
    /** The names the file declares or imports. */
    const inScope = () => scopeNames ??= new Set([...symbols.map(s => s.name), ...imported]);
    let next = 0; // (both in the order of the source)
    const importsAt = importNodes.map(n => [n.startIndex, n.endIndex]).sort((a, b) => a[0] - b[0]);
    const inImport = (at) => { if (next && importsAt[next - 1][0] > at) next = 0; while (next < importsAt.length && importsAt[next][0] <= at) next++; return next > 0 && at < importsAt[next - 1][1]; };
    const outerBases = []; // embedded types of packages whose references are not kept (see externalReceivers)
    for (const r of rawRefs) {
        // a definition's own name; except `self.x = …` of a new attribute (Python), which may run a
        // base class's property setter: kept as a read through the bases only (`~base`)
        // (`const { go } = svc` at the top of a file declares `go` and reads `svc.go`)
        const ownAttr = defNameIds.has(r.nameNode.id) && !(r.kind === 'read' && r.nameNode.type === 'shorthand_property_identifier_pattern');
        if (ownAttr && !(spec.hoistMemberFields && r.kind === 'read' && r.recvNode?.text === 'self')) continue;
        let name = r.nameNode.text;
        if (spec.normalizeRefName) name = spec.normalizeRefName(name, r);
        if (!name || name.length > 128) continue;
        const held = heldNames.length && !r.recvNode ? heldNames.find(h => h.name === name && h.from <= r.nameNode.startIndex && r.nameNode.startIndex < h.to) : null;
        if (held?.id === r.nameNode.id) continue;
        if (held) name = held.as;
        // `@x.setter` / `@x.deleter` names the property `x` of the class being defined: a read of `self.x`
        const accessor = r.kind === 'accessor';
        // a key of an object literal written against a type names that type's member; `{ key }` names
        // the member and, below, the value of that name
        const literal = r.kind === 'key' ? r.node : r.nameNode.type === 'shorthand_property_identifier' && r.nameNode.parent?.type === 'object' ? r.nameNode.parent : null;
        if (literal && spec.literalContext && name.length > 1) {
            const at = ctxAt(r.nameNode.startIndex);
            const of = literalType(literal, { ...at, pos: r.nameNode.startIndex });
            if (of && of !== '!' && (deferred(of) || !/(\[\]|\{\})$/.test(of))) refs.push({ name, kind: 'read', line: r.nameNode.startPosition.row + 1, col: r.nameNode.startPosition.column, recv: '{}', recvType: of, symIdx: at.sym, argc: null, argTypes: null });
        }
        if (r.kind === 'key' || (r.kind === 'value' && r.node.type === 'scoped_identifier' && inImport(r.nameNode.startIndex))) continue;
        if (r.kind === 'keyword') {
            // `Point(x=1)` (Python) names the field x where the constructor of Point is made from its fields
            const at = ctxAt(r.nameNode.startIndex), [root, ...rest] = r.recvNode.text.split('.');
            const of = (!rest.length || rest.join('.') === '__class__') && spec.selfNames.includes(root) ? selfType(at.sym)?.name : /^[A-Z]/.test(rest.at(-1) ?? root) && inScope().has(root) ? [root, ...rest].join('.') : null;
            if (of) refs.push({ name, kind: 'read', line: r.nameNode.startPosition.row + 1, col: r.nameNode.startPosition.column, recv: '{}', recvType: `arg:*:${of}`, symIdx: at.sym, argc: null, argTypes: null });
            continue;
        }
        if (r.kind === 'label') {
            // `case RED:` (Java) names a constant of the enum that is switched on; on a number or a string, one in scope
            const d = receiverDescriptor(r.recvNode, spec), at = ctxAt(r.nameNode.startIndex);
            const of = d === 'this' ? d : inferReceiverType(d, { ...at, pos: r.nameNode.startIndex });
            if (of && of !== '!') r.kind = 'read'; else { r.kind = 'value'; r.recvNode = null; }
        }
        const kind = accessor ? 'read' : r.kind;
        let recv = accessor ? 'this' : r.recv ?? (!r.recvNode ? '' : r.elem ? elementOfDescriptor(r.elem === 'entries' ? spec.entriesOf(r.recvNode, (n) => receiverDescriptor(n, spec)) : receiverDescriptor(r.recvNode, spec)) ?? '?' : receiverDescriptor(r.recvNode, spec));
        // (where the queries give only a type's own name: what is written before it, `Models` in C#'s `Models.User`)
        if (!r.recvNode && spec.typeQualifier && (kind === 'type' || kind === 'inherit' || kind === 'new')) recv = spec.typeQualifier(r.nameNode) ?? '';
        const ctx = ctxAt(r.nameNode.startIndex);
        // a trait-path call (Rust `Trait::m(x)`, `<T as Trait>::m(x)`): the type whose impl of the
        // trait runs is the first argument's, or the one named before `as`
        let selfArg = null;
        if (spec.traitPathCalls && kind === 'call' && r.recvNode) {
            const q = r.recvNode.type === 'bracketed_type' ? r.recvNode.namedChildren[0] : null;
            if (q?.type === 'qualified_type') {
                const alias = q.childForFieldName('alias');
                if (alias) recv = receiverDescriptor(alias, spec);
                selfArg = typeText(q.childForFieldName('type')?.text ?? '');
            } else if (/^[A-Z]/.test(recv.split('.').pop() ?? '') && !recv.endsWith('Self')) {
                const arg0 = r.node.childForFieldName('arguments')?.namedChildren.find(c => !/comment/.test(c.type));
                const d = arg0 ? receiverDescriptor(arg0, spec) : null;
                selfArg = d === 'this' ? selfType(ctx.sym)?.name ?? null : d ? inferType(d, { ...ctx, pos: r.nameNode.startIndex, receiver: true }) : null;
            }
            if (selfArg === '!') selfArg = null;
        }
        // (a name the file itself declares as a method is that method: `valueOf(name, settings)` in the class that has it)
        if (kind === 'call' && !recv && spec.builtinCalls?.has(name) && !isDeclared(ctx, name) && !imported.has(name) && (spec.builtinsAreMacros || !ownCallables().has(name))) continue;
        const root = recv.split('.')[0];
        // `module.x()` is the CommonJS global only when no local `module` is in scope
        if (recv && !selfArg && external.has(root) && !isDeclared(ctx, root)) {
            // an embedded type of a well-known package (`struct { sync.Mutex }`) is no reference to
            // anything here, but it is still what the type takes its other members from
            if (kind === 'inherit' && spec.qualifiedTypes && /^[A-Za-z_]\w*$/.test(recv)) outerBases.push({ symIdx: enclosingIdx(r.nameNode.startIndex), base: recv + '.' + name });
            continue;
        }
        if (kind === 'value' && spec.isNoiseValue?.(name)) continue;
        // (in Java a method and a variable may share a name: `check(check)`)
        if (!r.recvNode && !(kind === 'call' && spec.localValues) && /identifier$/.test(r.nameNode.type) && r.nameNode.type !== 'type_identifier' && isLocal(ctx, name, r.nameNode.startIndex)) continue;
        // a value or a call by the name of a local (`stack := stack(3); log(stack)`, `check := func…;
        // check()`) is the local, in languages where no local stands for repository code (Go: no
        // imports bind locals)
        // `localNames`: the same for any local, untyped parameters included (Python: `def send(self,
        // request): … request` is the parameter, never a function named `request` elsewhere)
        if (!recv && kind === 'type' && isTypeParameter(name, r.nameNode.startIndex)) continue;
        if (!recv && (kind === 'value' ? spec.packageValues || spec.localValues || spec.localArgs || spec.localNames : kind === 'call' && (spec.packageValues || spec.localNames)) && isDeclaredLocally(ctx, name, r.nameNode.startIndex)) continue;
        const pos = r.nameNode.startPosition;
        const encl = ctx.sym;
        let recvType = !recv && spec.blockDefinitions ? definitionsAt(name, r.nameNode.startIndex) : ownAttr ? '~base' : withGiven(inferReceiverType(recv, { ...ctx, pos: r.nameNode.startIndex }), r.recvNode && recv.endsWith('()') ? classGiven(r.recvNode, spec) : null);
        if (recv.startsWith(EITHER)) recv = '?';
        else if (/^\$at\d+$/.test(r.recv)) recv = '{}'; // (a parameter taken apart where it stands)
        // `errorMsgs{{Err: e}}`, a collection type by its name: an element of it
        if (r.elem && /type/.test(r.recvNode.type)) recvType = r.recvNode.text + '#[]';
        // `struct { Msg string }{Msg: "a"}`, `for _, tt := range tests { tt.want }`: a field of the type written at those lines
        if (!recvType && r.recvNode && spec.inlineType) {
            const [, name, item] = /^([\w$]+)(\[\])?$/.exec(recv) ?? [], v = name ? lookupLocal({ ...ctx, pos: r.nameNode.startIndex }, name) : null;
            const type = [r.recvNode, r.recvNode.childForFieldName('type')].find(n => n?.type === spec.inlineType);
            const at = type ? rowsOf(type) : !v ? null : item ? v.inlineElem && v.inlineAt : inlineOf(v)?.at;
            if (at) recvType = `~in:${at.join(':')}`;
        }
        // `({ a, b }: { a: A; b: B }) => …`, `(o: { a: A }) => o.a`: the fields of a type written in place are the callable's own
        if (!recvType && kind === 'read' && spec.inlineParam) {
            const [, name, item] = /^([\w$]+)(\[\])?$/.exec(recv) ?? [];
            let v = name ? lookupLocal({ ...ctx, pos: r.nameNode.startIndex }, name) : null, each = !!item;
            // …or of what it was taken from (`for (const o of xs)`, `const o = xs[0]`)
            for (let g = 0; v && !each && !v.inline && !v.inlineElem && g < 4; g++) {
                const m = /^([\w$]+)(\[\])?$/.exec(v.elem ?? v.each ?? v.expr ?? '');
                each = !!m && (v.expr == null || !!m[2]);
                v = m ? lookupLocal(v.expr == null || v.ctx?.pos == null ? v.ctx : { ...v.ctx, pos: v.ctx.pos - 1 }, m[1]) : null;
            }
            if (!(each ? v?.inlineElem : v?.inline)) v = null;
            const at = (r.recvNode ? spec.inlineParam(r.recvNode) : null) ?? v?.inlineParam;
            const fn = at ? symbols.findIndex(s => s.startIndex === at.fn.startIndex && CALLABLE_KINDS.has(s.kind)) : v?.ctx.sym ?? -1; // (a local's are declared where it is)
            if (fn >= 0 && CALLABLE_KINDS.has(symbols[fn].kind)) {
                const cls = classOf(symbols[fn].parentIdx, symbols);
                recv = '{}';
                recvType = `arg:${at?.i ?? '-'}:${cls >= 0 && symbols[fn].parentIdx === cls ? symbols[cls].qname + '::' : ''}${symbols[fn].name}${at && each ? '[]' : ''}`;
            }
        }
        // `function f(api) { api.get() }`, `({ icon: Icon }) => <Icon />`: the local, not what the file imports under that name
        if (!recvType && recv && !spec.localValues && isLocal(ctx, /^[\w$]*/.exec(recv)[0], r.nameNode.startIndex)) recvType = '~local';
        // an object that is a parameter nothing types (`def test_x(app): app.run()`): its class is whatever the caller passes
        if (!recvType && recv && spec.paramReceivers && isUntypedParam(ctx, recv.split('.')[0], r.nameNode.startIndex)) recvType = '~param';
        // a local nothing types (`ifn, fs := o.ifn, o.fs` of an unread type): still the local, not the
        // package the file imports under that name
        if (!recvType && recv && spec.localShadows && isDeclaredLocally(ctx, recv.split('.')[0], r.nameNode.startIndex)) recvType = '~local';
        // arguments passed: tells overloads apart where each one is a method of its own
        const a = spec.distinctOverloads && (kind === 'call' || kind === 'new') ? callArgc(r.node) : null;
        // and, where overloads differ by type (`append(char)` / `append(String)`), what each argument is
        // (a trait-path call keeps the type its trait is implemented for first, marked `=`)
        const typed = spec.argType && (spec.distinctOverloads ? a && !a.open && a.n > 0 : kind === 'call' && r.node.type === 'call_expression') ? argTypesOf(r.node, { ...ctx, pos: r.nameNode.startIndex }) : null;
        const argTypes = selfArg ? ['=' + selfArg, ...(typed ?? [])] : typed;
        refs.push({ name, kind, line: pos.row + 1, col: pos.column, recv, recvType, symIdx: encl, argc: a ? (a.open ? -1 : a.n) : null, argTypes });
    }
    // a call into a package the file shows to be generic (`spec.genericCallers`): marked `call:~pkg.F`, for
    // the index not to hold what the value hands back as declared outside the repository
    if (spec.genericCallers) for (const r of refs) {
        const m = r.recvType ? /^call:([A-Za-z_]\w*)\./.exec(r.recvType) : null;
        if (m && spec.genericCallers.has(m[1])) r.recvType = 'call:~' + r.recvType.slice(5);
    }

    // inheritance: attach base names to the enclosing class symbol
    for (const o of outerBases) {
        const s = o.symIdx >= 0 ? symbols[o.symIdx] : null;
        if (s && ['class', 'interface', 'struct'].includes(s.kind) && !s.bases.includes(o.base)) s.bases.push(o.base);
    }
    for (const r of refs) {
        if (r.kind !== 'inherit' || r.symIdx < 0) continue;
        const s = symbols[r.symIdx];
        if (!['class', 'interface', 'struct', 'trait', 'enum', 'object', 'impl'].includes(s.kind)) continue;
        // where a type keeps its package, so does what it extends: `struct { context.Context }`, `class Client(httpx.Client)`
        // are the library's, whatever the repository's own types are called; `implements Connection.Request`
        const base = withPath(r.recv, r.name, spec);
        if (!s.bases.includes(base)) s.bases.push(base);
    }


    // a name the rewrite of the source removed (a macro whose arguments were read in its place): still a call of it, where it stood
    const placed = (notes ?? []).map(n => ({ ...n, kind: 'call' }));
    // …the names a doc comment refers to (`spec.docRefs`: `{@link Name#member}`, `@param {Type}`), which, as
    // for the compiler, are those in scope in the file (declared at its top or imported) and the
    // members of the class the comment is in (`{@link send}` before a method of the class that has `send`)
    const docs = spec.docRefs?.(source) ?? [];
    if (docs.length) {
        const top = symbols.filter(x => x.parentIdx == null || x.parentIdx < 0);
        const inScope = new Set([...top.map(x => x.name), ...imports.map(x => x.local)]);
        // (a type where the file declares one of that name; else a value: its own function, variable or constant, or what it imports)
        const types = new Set(top.filter(x => ['class', 'interface', 'enum', 'type'].includes(x.kind)).map(x => x.name));
        for (const n of docs) {
            if (inScope.has(n.of ?? n.name)) { placed.push({ ...n, kind: n.of ? 'read' : types.has(n.name) ? 'type' : 'value' }); continue; }
            if (!n.link) continue;
            const cls = classOf(enclosingIdx(n.index), symbols);
            if (cls >= 0 && symbols.some(x => x.parentIdx === cls && x.name === n.name)) placed.push({ ...n, kind: 'read', self: true });
        }
    }
    // …and the uses of a name that stands for a field (`spec.implicitFieldRefs`: a constructor
    // parameter that declares one), in place of the plain value read there
    const implicit = spec.implicitFieldRefs?.(root) ?? [];
    for (const n of implicit) placed.push({ ...n, kind: n.call ? 'call' : 'read' });
    let line = 1, lineStart = 0;
    const fieldAt = new Set();
    for (const n of placed.sort((x, y) => x.index - y.index)) {
        for (let i = source.indexOf('\n', lineStart); i >= 0 && i < n.index; i = source.indexOf('\n', lineStart)) { line++; lineStart = i + 1; }
        if (n.self && n.call !== undefined) fieldAt.add(line + ':' + (n.index - lineStart) + ':' + n.name);
        refs.push({ name: n.name, kind: n.kind, line, col: n.index - lineStart, recv: n.self ? 'this' : n.of ?? '', recvType: n.self ? null : n.of ?? null, symIdx: enclosingIdx(n.index), argc: null, argTypes: null });
    }
    if (fieldAt.size) for (let i = refs.length - 1; i >= 0; i--) { const r = refs[i]; if (!r.recv && fieldAt.has(r.line + ':' + r.col + ':' + r.name)) refs.splice(i, 1); }

    for (const s of symbols) { delete s.startIndex; delete s.endIndex; delete s.lexParent; }
    return { symbols, refs, imports, fields: inferredFields, fileInfo: extra, ...errorRegions(root) };
}

/**
 * The identifiers that start at these offsets (ascending), each with the type of the node around it and its field there. One
 * walk over the tree: asking the root for each offset, or a node for its parent, goes through the list of its siblings every
 * time (a generated file of 50,000 statements).
 */
function identifiersAt(root, offsets, see) {
    const c = root.walk(), around = [];
    for (const at of offsets) {
        while (c.endIndex <= at) if (!c.gotoNextSibling()) { if (!c.gotoParent()) { c.delete(); return; } around.pop(); }
        for (let type = c.nodeType; c.gotoFirstChild(); type = c.nodeType) {
            around.push(type);
            while (c.endIndex <= at && c.gotoNextSibling()) ;
        }
        if (c.nodeType === 'identifier' && c.startIndex === at) see(c.currentNode, around[around.length - 1], c.currentFieldName);
    }
    c.delete();
}

/**
 * Regions the parser could not read (ERROR nodes), and their lines (the first 100). A MISSING node is not counted: the parser
 * inserted a token and kept the structure (tsx `styled.div<T>\`…\`` gets a MISSING `!` and loses
 * nothing), while an ERROR node is source left out of the tree, where declarations can be lost.
 */
function errorRegions(root) {
    const errorLines = [];
    let errors = 0;
    const visit = (node) => {
        if (node.type === 'ERROR') {
            errors++;
            if (errorLines.length < 100) errorLines.push([node.startPosition.row + 1, node.endPosition.row + 1]);
            return;
        }
        for (let i = 0; i < node.childCount; i++) { const c = node.child(i); if (c.hasError) visit(c); }
    };
    if (root.hasError) visit(root);
    return { errors, errorLines };
}

const NULLISH_TYPES = new Set(['null', 'undefined', 'None', 'void', 'nil', 'never', 'NoneType', 'Nothing', 'Unit']);
// declared-by-inference keywords in type position: the initialiser decides
const INFERRED_TYPES = new Set(['var', 'auto', 'let', 'val', 'dynamic', '_', 'implicit_type']);

/** Split at top-level occurrences of `sep` (outside <> [] () {}; `=>` is not a bracket). */
function splitTop(s, sep) {
    const out = [];
    let depth = 0, start = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '<' || c === '[' || c === '(' || c === '{') depth++;
        else if ((c === '>' && s[i - 1] !== '=' && s[i - 1] !== '-') || c === ']' || c === ')' || c === '}') depth--;
        else if (c === sep && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
    }
    out.push(s.slice(start));
    return out;
}

const rowsOf = (node) => [node.startPosition.row + 1, node.endPosition.row + 1];

/** Element `i` of a tuple type string `(A,B)`, or null (`?`, out of range). */
export function tupleElement(t, i) {
    const els = t.slice(1, -1).split(',');
    return els[i] && els[i] !== '?' ? els[i] : null;
}

// (of collections too: `Map<string, Route[]>` is `Route[]{}`, two levels at most)
// (nor of what a descriptor says: `App['scene'][]`, where `App#scene[]` would be an element of the scene)
const arrayOf = (e) => (e && !e.includes('#') && !/(\[\]|\{\}){2}$/.test(e) ? e + '[]' : null);
const mapOf = (v) => (v && !v.includes('#') && !/(\[\]|\{\}){2}$/.test(v) ? v + '{}' : null);

/**
 * Static type text → what member lookup needs: `Foo`, `Foo[]` (a collection of Foo, so `x[i]`
 * and loop variables are Foo), `Foo{}` (a map whose values are Foo: `m[k]`, `m.get(k)`) or null. Optional/nullable unions collapse (`Foo | undefined`,
 * `Optional[Foo]`, `Foo?`), transparent wrappers unwrap per language (`Promise<Foo>`,
 * `Box<Foo>`, `Task<Foo>`), pointers/references/qualifiers are dropped. What is written before a
 * name stays, with dots, where the file says what it is (`spec.typePaths`: `http.Server`, `java.util.Date`,
 * `crate::a::Conf` as `crate.a.Conf`): one writes it because another type of that name is about.
 */
export function normalizeType(t, spec, depth = 0) {
    if (t == null || depth > 5) return null;
    let s = String(t).trim();
    if (spec?.cleanType) { s = spec.cleanType(s); if (!s) return null; }
    s = s.replace(/^["']|["']$/g, '')
        .replace(/^(?:(?:readonly|const|mut|dyn|impl|typeof|unique|volatile|struct|enum|class|final|ref|in|out|inout)\s+|[&*^]\s*|'[A-Za-z_]\w*\s+)+/, '')
        .replace(/(?:\s*(?:[?!*&]|\.\.\.))+$/, '')
        .trim();
    s = s.replace(/^\?\s+(?:extends|super)\s+/, ''); // a wildcard (`? extends E`) is its bound
    if (!s || /^keyof\s/.test(s) || INFERRED_TYPES.has(s)) return null;
    const alts = splitTop(s, '|').map(x => x.trim()).filter(Boolean);
    if (alts.length > 1) {
        const norm = [...new Set(alts.filter(a => !NULLISH_TYPES.has(a) && !spec?.unionTypes?.test(a)).map(a => normalizeType(a, spec, depth + 1)))];
        if (norm.length === 1 || !spec?.unionTypes) return norm.length === 1 ? norm[0] : null;
        // `string | Route`, `Route | Route[]`: what has members of its own there is the Route; `A | B`: one of them (see Resolver)
        const named = norm.filter(n => n && !spec.isPrimitiveType?.(n.replace(/(\[\]|\{\})+$/, '')));
        const plain = named.filter(n => NAMED.test(n));
        return named.length === 1 ? named[0] : plain.length === 1 && named.every(n => n.startsWith(plain[0])) ? plain[0] : plain.length === named.length && plain.length && plain.length <= 12 ? '|' + plain.join('|') : null;
    }
    // Rust bounds (`AsyncWrite + AsyncSeek + Send`, `dyn Error + 'static`): the traits that give the
    // value methods, `A+B` when several do (the resolver looks a member up in each)
    if (spec?.markerTraits) {
        const parts = splitTop(s, '+').map(x => x.trim()).filter(Boolean);
        if (parts.length > 1) {
            const ts = [...new Set(parts.filter(x => !/^['?]/.test(x)).map(x => normalizeType(x, spec, depth + 1)))].filter(x => x && !x.includes('+') && !spec.markerTraits.has(x));
            return ts.length ? ts.join('+') : null;
        }
    }
    // an intersection (`ManagerOptions & SocketOptions`) has the members of each: `A+B`, the named types among its parts
    if (spec?.intersectionTypes) {
        // (also as normalised: a type string is read again where it is used)
        const parts = splitTop(s, s.includes('&') ? '&' : '+').map(x => x.trim()).filter(Boolean);
        if (parts.length > 1) {
            const ts = [...new Set(parts.map(x => normalizeType(x, spec, depth + 1)))].filter(x => x && NAMED.test(x));
            return ts.length ? ts.join('+') : null;
        }
    }
    if (splitTop(s, '&').length > 1 || splitTop(s, ',').length > 1) return null; // intersections / tuples
    // `atomic.Pointer[T]`: a generic type of another package, which a library's may be: what its
    // members hand back is then the caller's own type again (marked `pkg.T<>`, see Resolver)
    const instance = !!spec?.closedTypes && /^[A-Za-z_]\w*\.[A-Za-z_]\w*\s*\[/.test(s);
    let m;
    if ((m = /^\((.*)\)$/s.exec(s))) {
        // a tuple, where the language has them (Rust `(Sender<T>, Receiver<T>)`): `(A,B)`, `?` for an element it cannot type
        const els = splitTop(m[1], ',').map(x => x.trim()).filter(Boolean);
        if (spec?.tupleTypes && els.length > 1) return '(' + els.map(x => { const n = normalizeType(x, spec, depth + 1); return n && !/[(),]/.test(n) ? n : '?'; }).join(',') + ')';
        return normalizeType(m[1], spec, depth + 1);
    }
    if ((m = /^(.+?)\s*\[\s*\]$/s.exec(s))) return arrayOf(normalizeType(m[1], spec, depth + 1));      // T[]
    // `App['scene']`, `App['list'][number]` (TypeScript): the type of that member of App (`App#scene`, `App#list[]`: a descriptor, see extractFile)
    if (spec?.memberTypes && (m = /^(.*?[\w$>])\s*((?:\[[^[\]]+\]\s*)+)$/s.exec(s))) {
        const of = normalizeType(m[1], spec, depth + 1), at = [...m[2].matchAll(/\[\s*(?:(['"])([\w$]+)\1|(number|\d+))\s*\]|\[/g)].map(x => (x[2] ? '#' + x[2] : x[3] ? '[]' : null));
        return of && NAMED.test(of) && at[0]?.startsWith('#') && !at.includes(null) ? of + at.join('') : null;
    }
    if ((m = /^([A-Za-z_$][\w$.]*(?:\[\]|\{\})?)\{\}$/.exec(s))) return mapOf(normalizeType(m[1], spec, depth + 1));  // a map of T, as normalised
    if ((m = /^\[\s*\]\s*(.+)$/s.exec(s))) return arrayOf(normalizeType(m[1], spec, depth + 1));        // Go []T
    if ((m = /^map\s*\[[^\]]*\]\s*(.+)$/s.exec(s))) return mapOf(normalizeType(m[1], spec, depth + 1));  // Go map[K]V
    if ((m = /^\[([^;\]]+?)\s*(?:;[^\]]*)?\]$/s.exec(s))) return arrayOf(normalizeType(m[1], spec, depth + 1)); // Rust [T] / [T; N]
    if ((m = /^([A-Za-z_$][\w$]*(?:(?:\.|::|\\)[A-Za-z_$][\w$]*)*)\s*[<[](.*)[>\]]$/s.exec(s))) {
        const head = m[1].split(/\.|::|\\/).pop();
        const args = splitTop(m[2], ',').map(x => x.trim());
        if (spec?.transparentTypes?.has(head)) return normalizeType(args[0], spec, depth + 1);
        // Python's `tuple[A, B, C]` is positional (`a, b, c = f()` types each name); `tuple[A, ...]` is a collection
        if (spec?.positionalTuples?.has(head) && args.length > 1 && !args.includes('...')) {
            return '(' + args.map(x => { const n = normalizeType(x, spec, depth + 1); return n && !/[(),]/.test(n) ? n : '?'; }).join(',') + ')';
        }
        // a library collection of something the encoding cannot hold (`Deque<Iterator<E>>`) is still the library's: its members are not the repository's
        if (spec?.elementTypes?.has(head)) return arrayOf(normalizeType(args[0], spec, depth + 1)) ?? (spec.opaqueCollections ? '!' : null);
        if (spec?.mapTypes?.has(head)) return mapOf(normalizeType(args[args.length - 1], spec, depth + 1)) ?? (spec.opaqueCollections ? '!' : null);
        if (head === 'Union') return normalizeType(args.join('|'), spec, depth + 1);
        s = m[1];
    }
    s = s.replace(/<.*$/s, '').replace(/\(.*$/s, '').replace(/\[.*$/s, '').trim();
    const segs = s.split(/::|\.|\\/).filter(Boolean);
    // `std::fs::DirEntry` (Rust): a path rooted in the standard library is never a type of the repository
    if (spec?.externalRoots?.has(segs[0]) && segs.length > 1 && /::/.test(s)) return '!';
    // `http.Request`: the package tells a type of the repository from a library's (see Resolver)
    if (spec?.qualifiedTypes && segs.length === 2 && /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/.test(s)) return instance ? s + '<>' : s;
    if (spec?.typePaths && (segs.length > 1 || s.startsWith('\\')) && NAMED.test(segs.join('.'))) return spec.typePaths === '\\' ? s : segs.join('.');
    s = segs.length ? segs[segs.length - 1] : s;
    return /^[A-Za-z_$][\w$]*$/.test(s) ? s : null;
}

/** A type's name, with what is written before it. */
const NAMED = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/** The name of a type with what is written before it (`http` and `Server`: `http.Server`), where the language's types keep it. */
function withPath(before, name, spec) {
    if (!before || !(spec.typePaths || spec.qualifiedTypes)) return name;
    if (spec.typePaths === '\\') return before.replace(/\\$/, '') + '\\' + name; // (PHP: `\Acme\User`, `\DateTime`)
    return NAMED.test(before) && !(spec.qualifiedTypes && before.includes('.')) ? before + '.' + name : name;
}

/** @deprecated nominal head only (kept for callers that need a plain name). */
export function cleanTypeName(t, spec) {
    const n = normalizeType(t, spec);
    return n && n.endsWith('[]') ? n.slice(0, -2) : n;
}

const CLASS_KINDS = new Set(['class', 'struct', 'impl', 'object', 'trait', 'interface', 'enum']);
/** The nearest node of a type around another one. */
const closest = (node, type) => { let p = node.parent; while (p && p.type !== type) p = p.parent; return p; };

const VALUE_KINDS = new Set(['variable', 'constant', 'field', 'property']);
const CALLABLE_KINDS = new Set(['function', 'method']);
const CONSTRUCTOR_NAMES = new Set(['constructor', '__construct']);

/** `get<T extends Foo = Foo>(): T` → the declared return type `T` means `Foo` (bound or default). */
/**
 * Declared type of a definition, with the definition's own type parameters replaced by their
 * bound or default: `create<T extends App = App>(): Promise<T>` is typed `App` (the wrapper is
 * unwrapped first, then `T` looked up).
 */
function declaredType(defNode, typeText, spec) {
    const direct = typeParamBound(defNode, typeText);
    if (direct !== undefined) return direct === null ? null : normalizeType(direct, spec);
    const n = normalizeType(typeText, spec);
    if (!n) return null;
    const elem = n.endsWith('[]') ? '[]' : '';
    const bound = typeParamBound(defNode, elem ? n.slice(0, -2) : n);
    if (bound === undefined) return n;
    const b = bound === null ? null : normalizeType(bound, spec);
    return b ? b + elem : null;
}

function typeParamBound(defNode, typeText) {
    const name = String(typeText).trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return undefined;
    const tps = defNode.childForFieldName?.('type_parameters') ?? defNode.namedChildren?.find(c => c.type === 'type_parameters');
    if (!tps) return undefined;
    for (const p of tps.namedChildren) {
        const m = /^(?:(?:in|out|const|reified)\s+)*([A-Za-z_$][\w$]*)\s*(?:(?:extends|:)\s*([^=]+?))?\s*(?:=\s*(.+))?$/s.exec(p.text);
        if (m && m[1] === name) return (m[3] ?? m[2] ?? '').trim() || null;
    }
    return undefined;
}

/** Static members (`static`, `@staticmethod`/`@classmethod`) never share a family with instance members. */
function isStaticMember(node, nameNode, spec) {
    if (spec.isStatic) return spec.isStatic(node);
    const head = node.text.slice(0, Math.max(0, nameNode.startIndex - node.startIndex));
    return /(^|\s)static\s/.test(head);
}

function classOf(idx, symbols) {
    for (let i = idx; i >= 0; i = symbols[i].parentIdx) {
        const k = symbols[i].kind;
        if (k === 'class' || k === 'struct' || k === 'impl' || k === 'object' || k === 'trait' || k === 'interface' || k === 'enum') return i;
    }
    return -1;
}

/**
 * Parameter and argument counting across languages, from tree-sitter nodes: how many arguments a
 * definition accepts ({ min, max }, max = Infinity for variadics) and how many a call passes
 * ({ n, open }, open = a spread/splat makes n a lower bound). Used by the edit checker to spot
 * call sites that no longer match a changed signature, without compiling anything.
 */
import { escapeRegExp } from '../util/regex.mjs';

const PARAM_LIST_TYPES = new Set(['formal_parameters', 'parameters', 'parameter_list', 'function_value_parameters', 'method_parameters',
    'lambda_parameters', 'block_parameters', 'parameter_clause']);
const SKIP_PARAM = /^(comment|line_comment|block_comment|self_parameter|this|attribute_item|attribute|annotation|marker_annotation|decorator|keyword_separator|positional_separator|type_parameters|block_parameter)$/;
const VARIADIC = /(rest_pattern|rest_parameter|spread|variadic|splat|list_splat_pattern|dictionary_splat_pattern|varargs)/;
const OPTIONAL = /(optional_parameter|default_parameter|typed_default_parameter|optional_parameter_declaration|keyword_parameter)/;
const CALL_TYPES = new Set(['call_expression', 'call', 'method_invocation', 'invocation_expression', 'new_expression', 'object_creation_expression',
    'function_call_expression', 'member_call_expression', 'scoped_call_expression', 'nullsafe_member_call_expression', 'method_call_expression', 'macro_invocation']);
const ARG_LIST_TYPES = new Set(['arguments', 'argument_list', 'value_arguments', 'actual_parameters']);
const SPREAD_ARG = /^(spread_element|list_splat|dictionary_splat|splat_argument|hash_splat_argument|variadic_argument)$/;

function paramsNodeOf(def) {
    const direct = def.childForFieldName('parameters');
    if (direct) return direct;
    const value = def.childForFieldName('value');
    const vp = value?.childForFieldName?.('parameters');
    if (vp) return vp;
    if (value && (value.type === 'arrow_function') && value.childForFieldName('parameter')) return value.childForFieldName('parameter');
    for (const c of def.namedChildren) {
        if (PARAM_LIST_TYPES.has(c.type)) return c;
        // C/C++: declarator → function_declarator → parameters
        if (/declarator$/.test(c.type)) { const p = c.childForFieldName('parameters') ?? c.namedChildren.find(x => PARAM_LIST_TYPES.has(x.type)); if (p) return p; }
    }
    return null;
}

/**
 * Python decorators that turn a def into something other than a plain function: properties, and
 * classes (CapWords by convention, e.g. a caching descriptor). How the result is called is up to
 * that object, so the def's parameters say nothing about its call sites.
 */
function isDescriptorDecorator(d) {
    const last = d.split('.').pop();
    return /(property|setter|getter|deleter)$/i.test(last) || /^_*[A-Z]/.test(last);
}

/**
 * Accepted argument count of a function/method definition node.
 * @param {object} def tree-sitter node of the definition
 * @param {{ method?: boolean, lang?: string, isStatic?: boolean, decorators?: string[] }} ctx
 * @returns {{ min: number, max: number } | null}
 */
export function paramArity(def, { method = false, lang = '', isStatic = false, decorators = [] } = {}) {
    const params = paramsNodeOf(def);
    if (!params) return null;
    if (params.type === 'identifier') return { min: 1, max: 1 }; // `x => …`
    let min = 0, max = 0, first = true, keywordOnly = false;
    const py = lang === 'python';
    if (py && decorators.some(isDescriptorDecorator)) return null;
    for (const p of params.namedChildren) {
        const t = p.type;
        if (t === 'keyword_separator') { keywordOnly = true; continue; }
        if (SKIP_PARAM.test(t)) continue;
        const text = p.text;
        // the receiver: Python self/cls (a classmethod's cls too, though it counts as static), TS `this: T`
        if (first && py && method && !decorators.some(d => /staticmethod/.test(d)) && (!isStatic || /^cls\b/.test(text)) && /^(self|cls)\b/.test(text)) { first = false; continue; }
        first = false;
        if (/^this\s*[:?]/.test(text)) continue;
        if (VARIADIC.test(t) || /^(\.\.\.|\*\*?)/.test(text) || /^params\s/.test(text) || /\bvararg\b/.test(text) || /\.\.\.\s*\w*$/.test(text) && lang === 'go') { max = Infinity; continue; }
        // Go: `a, b int` declares two parameters
        const names = t === 'parameter_declaration' && lang === 'go' ? p.namedChildren.filter(c => c.type === 'identifier').length || 1 : 1;
        const optional = OPTIONAL.test(t) || !!p.childForFieldName('value') || !!p.childForFieldName('default_value')
            || p.namedChildren.some(c => c.type === 'equals_value_clause')
            || (['kotlin', 'scala', 'swift'].includes(lang) && /[^=]=[^=>]/.test(text));
        max += names;
        if (!optional && !(keywordOnly && py && /=/.test(text))) min += names;
    }
    return { min, max };
}

/**
 * The names a Python definition accepts as keyword arguments: { names, open } (open: it takes
 * `**kwargs`), or null when its call sites say nothing about it (a property, a descriptor) or it
 * is not Python. Positional-only parameters (before `/`) are not keywords.
 */
export function paramKeywords(def, { lang = '', decorators = [] } = {}) {
    if (lang !== 'python' || decorators.some(isDescriptorDecorator)) return null;
    const params = paramsNodeOf(def);
    if (!params || params.type === 'identifier') return null;
    let names = new Set(), open = false;
    for (const p of params.namedChildren) {
        const t = p.type;
        if (t === 'positional_separator') { names = new Set(); continue; }
        if (t === 'dictionary_splat_pattern' || /^\*\*/.test(p.text)) { open = true; continue; }
        if (t === 'keyword_separator' || t === 'list_splat_pattern' || /^\*/.test(p.text) || /comment/.test(t)) continue;
        const name = t === 'identifier' ? p : p.childForFieldName('name') ?? p.namedChildren.find(c => c.type === 'identifier');
        if (name) names.add(name.text);
    }
    return { names, open };
}

/** The keyword names a call passes (`f(a, key=1)` → ['key']). */
export function callKeywords(call) {
    const args = call.childForFieldName('arguments') ?? call.namedChildren.find(c => ARG_LIST_TYPES.has(c.type));
    if (!args) return [];
    const out = [];
    for (const c of args.namedChildren) if (c.type === 'keyword_argument') { const n = c.childForFieldName('name'); if (n) out.push(n.text); }
    return out;
}

/** Node of the call whose callee name sits at (row, column), with its argument list. */
export function callAt(tree, row, column) {
    let n = tree.rootNode.descendantForPosition({ row, column });
    for (let g = 0; n && g < 6; g++, n = n.parent) {
        if (CALL_TYPES.has(n.type)) return n;
    }
    return null;
}

/** Arguments passed by a call node: { n, open } or null when they cannot be counted. */
export function callArgc(call) {
    let args = call.childForFieldName('arguments');
    if (!args) args = call.namedChildren.find(c => ARG_LIST_TYPES.has(c.type)) ?? null;
    if (!args) {
        // Kotlin: call_suffix → value_arguments (+ trailing lambda)
        const suffix = call.namedChildren.find(c => c.type === 'call_suffix');
        if (suffix) {
            const va = suffix.namedChildren.find(c => c.type === 'value_arguments');
            const lam = suffix.namedChildren.some(c => c.type === 'annotated_lambda') ? 1 : 0;
            if (!va && !lam) return null;
            const n = (va ? va.namedChildren.filter(c => c.type === 'value_argument').length : 0) + lam;
            return { n, open: va ? va.namedChildren.some(c => /\*/.test(c.text.slice(0, 1))) : false };
        }
        return null;
    }
    // Python `f(x for x in xs)`: the generator is the one argument, not its parts
    if (args.type === 'generator_expression') return { n: 1, open: false };
    let n = 0, open = false;
    for (const c of args.namedChildren) {
        if (/comment/.test(c.type)) continue;
        if (SPREAD_ARG.test(c.type) || /^\.\.\./.test(c.text) || /\.\.\.$/.test(c.text)) { open = true; continue; }
        if (c.type === 'block' || c.type === 'do_block') continue; // Ruby block argument
        n++;
    }
    return { n, open };
}

/**
 * Accepted argument count read from a stored signature (`public List<T> find(String q, T... xs)`):
 * for languages whose overloads are separate methods, to bind a call to the one it can reach.
 * Parameters with a default value are optional; `...`, `vararg` and `params` make it open-ended.
 * @returns {{ min: number, max: number } | null}
 */
export function sigArity(sig, name) {
    if (!sig) return null;
    const m = new RegExp(`(?:^|[^\\w$])${escapeRegExp(name)}\\s*(?:<[^()]*>)?\\s*\\(`).exec(sig);
    if (!m) return null;
    let depth = 0, cur = '', min = 0, max = 0, done = false;
    const param = (p) => {
        p = p.trim();
        if (!p) return;
        if (/\.\.\.|^vararg\s|^params\s/.test(p)) { max = Infinity; return; }
        max++;
        if (!/[^=!<>]=[^=]/.test(p)) min++;
    };
    for (let i = m.index + m[0].length; i < sig.length; i++) {
        const ch = sig[i];
        if (ch === ')' && depth === 0) { param(cur); done = true; break; }
        if ('([{<'.includes(ch)) depth++;
        else if (')]}>'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { param(cur); cur = ''; } else cur += ch;
    }
    return done ? { min, max } : null;
}

const WORD = /\w/;
const SPACE = /\s/;
/**
 * The text without its annotations: `@Name`, its `(arguments)` up to the first `)` when there is
 * one, and the spaces after it. A single pass: the regular expression it replaces took quadratic
 * time on `@0(` repeated with no `)` (CodeQL js/polynomial-redos).
 */
function stripAnnotations(p) {
    let out = '', i = 0, noClose = false;
    while (i < p.length) {
        if (p[i] !== '@' || !WORD.test(p[i + 1] ?? '')) { out += p[i++]; continue; }
        let j = i + 1;
        while (j < p.length && WORD.test(p[j])) j++;
        if (p[j] === '(' && !noClose) {
            // once no `)` is left after one point, none is left after any later one
            const k = p.indexOf(')', j);
            if (k < 0) noClose = true; else j = k + 1;
        }
        while (j < p.length && SPACE.test(p[j])) j++;
        i = j;
    }
    return out;
}

/**
 * Parameter types read from a stored Java-like signature (`final void append(char c, int[] xs)`):
 * the text before each parameter's name, `...` kept as a trailing `...`. Null when unreadable.
 */
export function sigParamTypes(sig, name) {
    if (!sig) return null;
    const m = new RegExp(`(?:^|[^\\w$])${escapeRegExp(name)}\\s*(?:<[^()]*>)?\\s*\\(`).exec(sig);
    if (!m) return null;
    const out = [];
    let depth = 0, cur = '';
    const param = (p) => {
        p = stripAnnotations(p).replace(/\bfinal\s+/g, '').trim();
        if (!p) return;
        const k = p.search(/[\w$]+\s*$/);
        out.push(k > 0 ? p.slice(0, k).trim() : p);
    };
    for (let i = m.index + m[0].length; i < sig.length; i++) {
        const ch = sig[i];
        if (ch === ')' && depth === 0) { param(cur); return out; }
        if ('([{<'.includes(ch)) depth++;
        else if (')]}>'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { param(cur); cur = ''; } else cur += ch;
    }
    return null;
}

/** A Java type as overloads compare it: `final List<String>` → `List`, `java.net.URL` → `URL`, arrays kept (`int[]`). */
export function simpleParamType(t) {
    if (!t) return null;
    let s = String(t).replace(/@\w+(\([^)]*\))?\s*/g, '').replace(/\bfinal\s+/g, '').trim();
    let dims = '';
    s = s.replace(/(\s*\[\s*\])+$/, (m) => { dims = '[]'.repeat((m.match(/\[/g) ?? []).length); return ''; });
    if (/\.\.\.$/.test(s)) { s = s.slice(0, -3); dims += '[]'; }
    s = s.replace(/<.*>$/s, '').trim().split('.').pop();
    return /^[A-Za-z_$][\w$]*$/.test(s) ? s + dims : null;
}

/** Does a call passing `a` arguments fit a definition accepting `r`? */
export function fits(a, r) {
    if (!a || !r) return true;
    if (a.n > r.max) return false;
    if (!a.open && a.n < r.min) return false;
    return true;
}

export function describeArity(r) {
    if (!r) return '?';
    if (r.max === Infinity) return `${r.min}+`;
    return r.min === r.max ? String(r.min) : `${r.min}–${r.max}`;
}

/** What stands at each place of a pattern or a parameter list, up to a `..`: `_` is a place, though no named node. */
export function placesOf(list) {
    const places = list.children.filter(c => (c.isNamed ? !c.type.endsWith('comment') : c.type === '_')), rest = places.findIndex(c => c.type === 'remaining_field_pattern');
    return rest < 0 ? places : places.slice(0, rest);
}

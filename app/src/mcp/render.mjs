/**
 * Compact, agent-oriented text rendering. Conventions:
 *   - locations are `path:line` / `path:start-end` (clickable in most agent UIs);
 *   - code is shown with right-aligned line numbers, like the agents' own file readers;
 *   - every list states its total and what was left out, so truncation is never silent;
 *   - confidence words: exact (scope/import/type proven), high, likely, possible (name-only).
 */
import { confidenceLabel } from '../index/resolver.mjs';

const MAX_LINE = 220;

export function loc(s) {
    return s.start_line === s.end_line ? `${s.path}:${s.start_line}` : `${s.path}:${s.start_line}-${s.end_line}`;
}

export function clip(text, n = MAX_LINE) {
    if (!text) return '';
    return text.length > n ? text.slice(0, n - 1) + '…' : text;
}

export function codeBlock(lines, from, to, { highlight = null, maxLines = 400 } = {}) {
    if (!lines) return '(file not readable)';
    const a = Math.max(1, from), b = Math.min(lines.length, to);
    const w = String(b).length;
    const out = [];
    let shown = 0;
    for (let i = a; i <= b; i++) {
        if (shown >= maxLines) { out.push(`${' '.repeat(w)}  … ${b - i + 1} more lines (${i}-${b})`); break; }
        const mark = highlight?.has(i) ? '›' : ' ';
        // the line as it is in the file, tabs included: an edit has to match it character for character
        out.push(`${String(i).padStart(w)}${mark} ${clip(lines[i - 1])}`);
        shown++;
    }
    return out.join('\n');
}

export function kindTag(s) {
    const bits = [s.kind];
    if (s.is_test) bits.push('test');
    return bits.join(', ');
}

export function symHeader(s) {
    return `${s.qname} (${kindTag(s)}) ${loc(s)}`;
}

export function confWord(c) { return confidenceLabel(c); }

/** Lines of a symbol's body that mention any of the query terms (for search snippets). */
export function matchingLines(lines, s, terms, max = 2) {
    if (!lines || !terms.length) return [];
    const re = new RegExp(terms.filter(t => t.length >= 3).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || '$^', 'i');
    const out = [];
    for (let i = s.start_line + 1; i <= Math.min(s.end_line, lines.length) && out.length < max; i++) {
        const t = lines[i - 1];
        if (t && re.test(t) && t.trim().length > 3) out.push(i);
    }
    return out;
}

export function plural(n, word, pluralWord = word + 's') { return `${n} ${n === 1 ? word : pluralWord}`; }

/** Call sites with their receivers: ``a.py:5 `db.commit` ``. */
export function sitesText(sites, name) { return sites.map(r => `${r.path}:${r.line}${r.recv ? ` \`${r.recv}.${name}\`` : ''}`).join(', '); }

/**
 * The sentence that says a list of calls is complete: the tool's own wording, also shown by the page.
 * `gaps`: files the parser could not fully read; `elsewhere`: other definitions that take same-name calls; `outside`: the calls taken for a
 * library's, `near` the ones among them in files that use this definition's type, where a mistake would show.
 */
export function completeNote(name, { gaps = 0, includeTests = true, elsewhere = false, outside = 0, near = [] } = {}) {
    return `Complete${gaps ? ' in the files the parser read' : ''}: every "${name}(…)" call in the indexed files${includeTests ? ', tests included,' : ' outside tests (include_tests is false)'} is bound${elsewhere ? ', here or to the definitions named above' : ' to this definition'}${outside ? `, or is read as one of a ${name} from outside the repository (${outside}${near.length ? `: ${sitesText(near, name)}${outside > near.length ? ', …' : ''}` : ''})` : ''}; none is left unresolved.`;
}

/**
 * The risk of a change: `level` is high, medium, low or unknown; `text` is the tool's own wording.
 * An unknown is never a low: with nothing bound but blind spots or an exported name, nobody can say.
 */
export function impactRisk({ total, files, blind = 0, exported = 0 }) {
    if (!total && (blind || exported)) {
        return { level: 'unknown', text: `unknown (no bound dependents, but ${blind ? 'the index has blind spots listed above' : 'the code is exported and may be used by callers outside this repository or by a framework'})` };
    }
    const level = total > 40 || files > 15 ? 'high' : total > 8 ? 'medium' : 'low';
    return { level, text: level };
}

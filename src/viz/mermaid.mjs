/**
 * Mermaid flowcharts of the view models (GitHub renders them natively in comments and READMEs).
 * Every label is repository data: it goes through `label()`, which writes each character Mermaid
 * could read as syntax (quotes, brackets, `<`, backticks, `|`, `;`, `#`, backslash, control and
 * bidi characters, newlines) as a Mermaid entity code, and node ids are generated, never taken from data.
 * What the index is not sure of is drawn differently: dashed arrows and the `maybe` class.
 */
import { UNSAFE_CHARS } from '../util/safe-text.mjs';

const MAX_NODES = 40;

const entity = (c) => `#${c.codePointAt(0)};`;

/** Text safe inside a double-quoted Mermaid label (and in a front-matter title). */
export function label(text, max = 70) {
    let t = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (t.length > max) t = t.slice(0, max - 1) + '…';
    t = t.replace(UNSAFE_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    // `#` first, so the entity codes written next are not escaped again
    return t.replace(/#/g, '#35;').replace(/[&"'<>`|;\\[\](){}%@*]/g, entity);
}

const CLASSES = [
    'classDef def fill:#1f2937,stroke:#93c5fd,stroke-width:2px,color:#f9fafb',
    'classDef sure fill:#0f1f3d,stroke:#7ba5ff,color:#eff6ff',
    'classDef review fill:#14203a,stroke:#a9c4ff,color:#eff6ff',
    'classDef maybe fill:#33260a,stroke:#f59e0b,stroke-dasharray:4 3,color:#fffbeb',
    'classDef test fill:#0b2a2e,stroke:#2dd4bf,color:#f0fdfa',
    'classDef over fill:#241b3a,stroke:#a78bfa,color:#f5f3ff',
    'classDef bad fill:#3a1212,stroke:#f87171,color:#fef2f2',
];

/** A full or abbreviated commit id is shown as 7 characters; a branch, tag or HEAD~1 as given. */
export const shortRev = (b) => (/^[0-9a-f]{8,64}$/i.test(String(b)) ? String(b).slice(0, 7) : String(b ?? ''));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const loc = (p, l) => `${p}${l ? `:${l}` : ''}`;

/**
 * The front-matter title is YAML, where Mermaid decodes no entity codes: a double-quoted scalar with
 * backslash and quote escaped, control, bidi and newline characters replaced by a space, and the
 * characters HTML would read (`<`, `>`, backtick) replaced by look-alikes.
 */
export function yamlTitle(text, max = 140) {
    let t = String(text ?? '').replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
    if (t.length > max) t = t.slice(0, max - 1) + '…';
    return '"' + t.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/</g, '‹').replace(/>/g, '›').replace(/`/g, '’') + '"';
}

class Chart {
    constructor(title) { this.lines = ['---', `title: ${yamlTitle(title)}`, '---', 'flowchart LR']; this.n = 0; this.nodes = 0; this.classes = []; this.edges = []; }
    id() { return `n${++this.n}`; }
    node(text, cls, shape = 'rect') {
        const id = this.id();
        const t = `"${text}"`;
        this.lines.push(`  ${id}${{ rect: `[${t}]`, round: `(${t})`, stadium: `([${t}])`, sub: `[[${t}]]` }[shape]}`);
        if (cls) this.classes.push(`  class ${id} ${cls}`);
        this.nodes++;
        return id;
    }
    edge(a, b, { dashed = false, text = '' } = {}) {
        const arrow = dashed ? '-.->' : '-->';
        // after every subgraph: an edge written inside one would pull its endpoints into it
        this.edges.push(`  ${a} ${text ? `${arrow}|"${text}"|` : arrow} ${b}`);
    }
    open(title) { const id = this.id(); this.lines.push(`  subgraph ${id}["${title}"]`); return id; }
    close() { this.lines.push('  end'); }
    toString() { return [...this.lines, ...this.edges, ...CLASSES.map(c => `  ${c}`), ...this.classes].join('\n') + '\n'; }
}

/** The Mermaid source of a reveal, ripple or check model. */
export function toMermaid(model, { maxNodes = MAX_NODES } = {}) {
    if (!model) return 'flowchart LR\n  n1["nothing to show"]\n';
    if (model.type === 'reveal') return reveal(model, maxNodes);
    if (model.type === 'ripple') return ripple(model, maxNodes);
    if (model.type === 'check') return check(model, maxNodes);
    throw new Error(`No Mermaid rendering for a "${model.type}" model`);
}

/** Joins several models' charts: one fenced block each, for a comment. */
export const toMermaidBlocks = (models, opts) => models.map(m => '```mermaid\n' + toMermaid(m, opts) + '```').join('\n\n');

function reveal(m, maxNodes) {
    const s = m.symbol;
    const c = new Chart(`${s.qname}: grep ${plural(m.grep.lines, 'line')} in ${plural(m.grep.files, 'file')}, graph-indexer ${plural(m.graph.refs, 'use')} in ${plural(m.graph.files, 'file')}`);
    const d = c.node(`${label(s.qname)}<br/>${label(loc(s.path, s.line))}`, 'def', 'stadium');
    const refs = m.matches.filter(x => x.cat === 'ref');
    const missed = m.possiblyMissed.sites;
    const byFile = new Map();
    const take = (list, room) => list.slice(0, Math.max(0, room));
    const shownRefs = take(refs, maxNodes - 1);
    const shownMissed = take(missed, maxNodes - 1 - shownRefs.length);
    for (const r of shownRefs) (byFile.get(r.path) ?? byFile.set(r.path, []).get(r.path)).push(r);
    for (const [file, rows] of byFile) {
        c.open(label(file, 60));
        for (const r of rows) {
            // as sure as the word the text answer gives the use
            const sure = r.confidence === 'exact' || r.confidence === 'high';
            const id = c.node(`${label(`L${r.line}${r.encl ? ` ${r.encl}` : ''}`, 56)}<br/>${label(`${r.confidence ?? ''}${r.n > 1 ? `, ${r.n} uses` : ''}`, 24)}`, sure ? 'sure' : 'maybe');
            c.edge(id, d, { dashed: !sure });
        }
        c.close();
    }
    // uses, not lines: a line with two uses is one node
    const drawnUses = shownRefs.reduce((n, r) => n + (r.n ?? 1), 0);
    if (m.graph.refs > drawnUses) c.edge(c.node(`+${m.graph.refs - drawnUses} more uses`, 'sure', 'round'), d);
    if (shownMissed.length) {
        const g = c.open('possibly missed (receiver type unknown)');
        void g;
        for (const x of shownMissed) c.edge(c.node(label(`${loc(x.path, x.line)}${x.recv ? ` ${x.recv}.${s.name}` : ''}`, 60), 'maybe'), d, { dashed: true, text: 'unbound' });
        c.close();
    }
    if (missed.length > shownMissed.length) c.edge(c.node(`+${missed.length - shownMissed.length} more possibly missed`, 'maybe', 'round'), d, { dashed: true });
    return c.toString();
}

function ripple(m, maxNodes) {
    if (m.error) return `flowchart LR\n  n1["${label(m.error, 120)}"]\n`;
    const root = m.symbol;
    const c = new Chart(`Change impact: ${m.label}`);
    const r = c.node(root ? `${label(root.qname)}<br/>${label(loc(root.path, root.line))}` : label(m.label, 80), 'def', 'stadium');
    const ids = new Map();
    for (const x of m.roots) ids.set(x.id, r);
    let shown = 0, cut = 0;
    const room = () => shown < maxNodes - 2;
    // overrides first: the callers of one are drawn calling it, not the base
    for (const n of m.overrides) {
        if (!room()) { cut++; continue; }
        const id = c.node(`${label(n.qname, 50)}<br/>${label(loc(n.path, n.line), 50)}`, 'over', 'round');
        ids.set(n.id, id);
        c.edge(r, id, { text: 'override' });
        shown++;
    }
    for (const lv of m.levels) {
        for (const n of lv.nodes) {
            if (!room()) { cut++; continue; }
            const sure = n.conf >= 0.7;
            const id = c.node(`${label(n.qname, 50)}<br/>${label(loc(n.path, n.line), 50)}`, sure ? 'sure' : 'maybe');
            ids.set(n.id, id);
            // an arrow points from the caller to what it calls
            c.edge(id, n.via != null && ids.has(n.via) ? ids.get(n.via) : r, { dashed: !sure });
            shown++;
        }
    }
    for (const x of m.inheritors ?? []) {
        if (!room()) { cut++; continue; }
        c.edge(r, c.node(`${label(x.qname, 50)}<br/>${label(loc(x.path, x.line), 50)}`, 'over', 'round'), { text: 'subclass' });
        shown++;
    }
    for (const x of m.moduleUses ?? []) {
        if (!room()) { cut++; continue; }
        const sure = x.conf >= 0.7;
        c.edge(c.node(`${label(`module level of ${x.path}`, 56)}<br/>${label(loc(x.path, x.line), 50)}`, sure ? 'sure' : 'maybe'), r, { dashed: !sure });
        shown++;
    }
    for (const t of m.tests) {
        if (!room()) { cut++; continue; }
        const id = c.node(label(t.path, 60), 'test', 'sub');
        c.edge(id, r, { dashed: true, text: 'test' });
        shown++;
    }
    for (const b of m.blind) {
        if (!room()) { cut++; continue; }
        const id = c.node(`${label(`${b.n} ${b.kind === 'string' ? 'named in strings' : 'possibly missed'}: ${b.qname ?? ''}`, 60)}<br/>${label(b.sites.slice(0, 2).map(x => loc(x.path, x.line)).join(', '), 70)}`, 'maybe');
        c.edge(id, r, { dashed: true, text: '?' });
        shown++;
    }
    if (m.notFound?.length) c.edge(c.node(label(`not found: ${m.notFound.join(', ')}`, 70), 'bad'), r, { dashed: true });
    // everything the chart leaves out: what it cut, what the model did not carry, what the analysis did not follow
    const o = m.omitted ?? {};
    const more = cut + (m.truncated ? m.overflow : 0) + (o.nodes ?? 0) + (o.inheritors ?? 0) + (o.modules ?? 0) + Math.max(0, (m.testsTotal ?? 0) - m.tests.length);
    if (more) c.edge(c.node(`+${more} more`, null, 'round'), r, { dashed: true });
    return c.toString();
}

function check(m, maxNodes) {
    if (m.error) return `flowchart LR\n  n1["${label(m.error, 120)}"]\n`;
    // the same words as the page: breaks are red, review is blue, possibly is dashed amber; never green
    const tally = `${m.errors} breaking, ${m.review} to review${m.maybe ? `, ${m.maybe} possibly` : ''}`;
    const c = new Chart(`check_changes against ${shortRev(m.base)}: ${tally}`);
    const r = c.node(`${label(plural(m.files, 'changed file'))}<br/>${label(tally)}`, m.errors ? 'bad' : 'def', 'stadium');
    const shown = m.items.slice(0, maxNodes - 2);
    for (const it of shown) {
        const cls = it.sev === 'error' ? 'bad' : it.sev === 'maybe' ? 'maybe' : 'review';
        const id = c.node(`${label(loc(it.path, it.line), 56)}<br/>${label(it.title, 60)}`, cls);
        c.edge(r, id, { dashed: it.sev === 'maybe' });
    }
    const left = m.items.length - shown.length + m.omitted;
    if (left > 0) c.edge(r, c.node(`+${left} more`, null, 'round'), { dashed: true });
    if (m.tests.length) c.edge(r, c.node(`${label(plural(m.tests.length, 'test file'))}<br/>${label(m.tests.slice(0, 2).join(', '), 70)}`, 'test', 'sub'), { dashed: true, text: 'run' });
    return c.toString();
}

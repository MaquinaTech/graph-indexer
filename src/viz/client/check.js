// ── Check: what check_changes finds in the working tree ─────────────────────────────────────────
VIEWS.check = (() => {
    let m;
    const SEV = { error: ['error', COL.red, 'breaks'], review: ['review', COL.accent, 'review'], maybe: ['maybe', COL.amber, 'possibly'] };
    let turn = 0;
    /** One card; they come in one after another. `tone`: the colour of its edge. */
    const card = (tone, ...kids) => el('div', { class: 'card', style: `--c:${tone};--i:${Math.min(turn++, 14)}` }, ...kids);
    function finding(it) {
        const [cls, , word] = SEV[it.sev];
        return el('div', { class: 'find' }, pill(cls, word), el('div', { class: 'what' }, el('div', null, it.title),
            el('div', { class: 'at' }, loc(it.path, it.line), it.in ? el('span', null, ` in ${it.in}`) : null), it.text ? el('pre', null, it.text) : null));
    }
    /** The verdict as a dial: the share of breaks, reviews and doubts among the findings. */
    function dial(tone) {
        const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), R = 52, C = 2 * Math.PI * R, all = m.errors + m.review + m.maybe;
        svg.setAttribute('viewBox', '0 0 120 120'); svg.setAttribute('aria-hidden', 'true');
        const arc = (color, from, part, cls) => { const c = document.createElementNS(NS, 'circle'); for (const [k, v] of Object.entries({ cx: 60, cy: 60, r: R, stroke: color, class: cls, 'stroke-dasharray': `${Math.max(0, C * part - (part < 1 ? 5 : 0))} ${C}`, 'stroke-dashoffset': -C * from })) c.setAttribute(k, v); svg.append(c); };
        arc('rgba(255,255,255,.07)', 0, 1, 'bed');
        let from = 0;
        for (const [n, color] of all ? [[m.errors, COL.red], [m.review, COL.accent], [m.maybe, COL.amber]] : [[1, tone]]) if (n) { arc(color, from, n / (all || 1), 'arc'); from += n / (all || 1); }
        return el('div', { class: 'dial', style: `--c:${tone}` }, svg, el('div', { class: 'in' }, el('span', { class: 'num' }, String(m.errors)), el('span', { class: 'unit' }, m.errors === 1 ? 'break' : 'breaks')));
    }
    function enter(model) {
        m = model; turn = 0;
        stage.style.display = 'none'; glc.style.display = 'none'; hidePanel();
        listEl.style.display = 'flex';
        setHud(); setLegend([]);
        if (m.error) { listEl.replaceChildren(el('div', { class: 'cards' }, card(COL.red, m.error))); return; }
        // green only when nothing is left unsaid: what nobody looked at takes the green away
        const tone = m.errors ? COL.red : (m.unlooked || []).length ? COL.amber : COL.green, ch = m.changed;
        const count = (n, color, word) => el('div', { class: 'cnt', style: `--c:${color}` }, el('b', null, fmt(n)), el('span', null, word));
        // left: the verdict and what changed; right: what the edits left behind, by file
        const side = el('aside', { class: 'side' },
            el('div', { class: 'cap' }, `check_changes against ${/^[0-9a-f]{8,64}$/i.test(m.base) ? m.base.slice(0, 7) : m.base}`),
            dial(tone),
            el('div', { class: 'cnts' }, count(m.errors, COL.red, m.errors === 1 ? 'break' : 'breaks'), count(m.review, COL.accent, 'to review'), count(m.maybe, COL.amber, 'possibly')),
            el('h4', null, `Changed files (${ch ? ch.filesTotal : m.files})`),
            ...(ch ? ch.files : []).map(f => el('div', { class: 'loc' }, f)),
            ch && ch.filesTotal > ch.files.length ? el('p', null, `… ${ch.filesTotal - ch.files.length} more`) : null,
            ch && ch.symbols.length ? el('h4', null, `Changed definitions (${ch.symbolsTotal})`) : null,
            ...(ch ? ch.symbols : []).map(s => el('div', { class: 'sy' }, el('span', null, s.qname), el('small', null, `${basename(s.path)}:${s.line}`))),
            ch && ch.symbolsTotal > ch.symbols.length ? el('p', null, `… ${ch.symbolsTotal - ch.symbols.length} more`) : null);
        // what nobody looked at goes first: the count beside it does not speak for it
        const cards = m.notes.map(n => { const un = (m.unlooked || []).includes(n); return card(un ? COL.amber : COL.dim, el('div', { class: 'find' }, pill(un ? 'maybe' : 'plain', un ? 'not checked' : 'note'), el('div', { class: 'what' }, n))); });
        const byFile = new Map();
        for (const it of m.items) (byFile.get(it.path) ?? byFile.set(it.path, []).get(it.path)).push(it);
        if (!m.items.length) cards.push(card(m.files ? tone : COL.dim, m.files ? 'No problems found in the changed code. This check does not replace running the tests.' : `No changed source files against ${m.base}.`));
        for (const [file, list] of byFile) {
            const worst = ['error', 'review', 'maybe'].find(s => list.some(it => it.sev === s));
            cards.push(card(SEV[worst][1], el('div', { class: 'file' }, el('b', null, basename(file)), el('span', null, file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''), el('i', null, plural(list.length, 'finding'))), ...list.map(finding)));
        }
        if (m.omitted) cards.push(card(COL.dim, `… ${m.omitted} more not shown`));
        const total = m.testsTotal ?? m.tests.length;
        if (m.tests.length) cards.push(card(COL.teal, el('div', { class: 'file' }, el('b', { style: `color:${COL.teal}` }, `Tests that exercise the change (${total})`)), ...m.tests.map(t => el('div', { class: 'at' }, t)), total > m.tests.length ? el('div', { class: 'at' }, `… ${total - m.tests.length} more`) : null, ...m.commands.map(c => el('pre', { class: 'run' }, c))));
        listEl.replaceChildren(side, el('div', { class: 'cards' }, ...cards));
    }
    function leave() { listEl.style.display = 'none'; stage.style.display = 'block'; }
    return { enter, leave, frame() { return false; }, render() {}, resize() {} };
})();

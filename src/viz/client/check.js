// ── Check: what check_changes finds in the working tree ─────────────────────────────────────────
VIEWS.check = (() => {
    let m;
    const SEV = { error: ['error', COL.red, 'breaks'], review: ['review', COL.accent, 'review'], maybe: ['maybe', COL.amber, 'possibly'] };
    function enter(model) {
        m = model;
        stage.style.display = 'none'; glc.style.display = 'none'; hidePanel();
        listEl.style.display = 'flex';
        if (m.error) { listEl.replaceChildren(el('div', { class: 'cards' }, el('div', { class: 'card' }, m.error))); setHud(); setLegend([]); return; }
        setHud(); setLegend([]);
        // left: the verdict and what changed; right: what the edits left behind, by file
        const side = el('aside', { class: 'side' },
            el('div', { class: 'cap' }, `check_changes against ${/^[0-9a-f]{8,64}$/i.test(m.base) ? m.base.slice(0, 7) : m.base}`),
            el('div', { class: 'big' }, el('span', { class: 'num', style: `color:${m.errors ? COL.red : (m.unlooked || []).length ? COL.amber : COL.green}` }, String(m.errors)), el('span', { class: 'unit' }, m.errors === 1 ? 'break' : 'breaks')),
            el('div', { class: 'sub' }, `${m.review} to review`, m.maybe ? el('span', { class: 'miss' }, `  ·  ${m.maybe} possibly`) : ''),
            el('h4', null, `Changed files (${m.changed ? m.changed.filesTotal : m.files})`),
            ...((m.changed ? m.changed.files : []).map(f => el('div', { class: 'loc' }, f))),
            m.changed && m.changed.filesTotal > m.changed.files.length ? el('p', null, `… ${m.changed.filesTotal - m.changed.files.length} more`) : null,
            m.changed && m.changed.symbols.length ? el('h4', null, `Changed definitions (${m.changed.symbolsTotal})`) : null,
            ...((m.changed ? m.changed.symbols : []).map(s => el('div', { class: 'sy' }, el('span', null, s.qname), el('small', null, `${basename(s.path)}:${s.line}`)))),
            m.changed && m.changed.symbolsTotal > m.changed.symbols.length ? el('p', null, `… ${m.changed.symbolsTotal - m.changed.symbols.length} more`) : null);
        // what nobody looked at goes first: the count beside it does not speak for it
        const cards = m.notes.map(n => el('div', { class: 'card' }, `${(m.unlooked || []).includes(n) ? 'not checked' : 'note'}: ${n}`));
        const byFile = new Map();
        for (const it of m.items) (byFile.get(it.path) ?? byFile.set(it.path, []).get(it.path)).push(it);
        if (!m.items.length) cards.push(el('div', { class: 'card' }, m.files ? 'No problems found in the changed code. This check does not replace running the tests.' : `No changed source files against ${m.base}.`));
        for (const [file, list] of byFile) {
            cards.push(el('div', { class: 'card', style: 'flex-direction:column;gap:8px' },
                el('div', { class: 'loc', style: 'font:600 12px var(--mono);color:var(--text)' }, file),
                ...list.map(it => el('div', { style: 'display:flex;gap:10px;align-items:baseline' }, pill(SEV[it.sev][0], SEV[it.sev][2]),
                    el('div', null, el('div', null, it.title), el('div', { style: 'font:12px var(--mono);color:var(--mut)' }, `${loc(it.path, it.line)}${it.in ? `  in ${it.in}` : ''}`), it.text ? el('div', { style: 'font:12px var(--mono);color:var(--dim)' }, it.text) : null)))));
        }
        if (m.omitted) cards.push(el('div', { class: 'card' }, `… ${m.omitted} more not shown`));
        if (m.tests.length) cards.push(el('div', { class: 'card', style: 'flex-direction:column;gap:6px' }, el('div', { style: `color:${COL.teal};font-weight:600` }, `Tests that exercise the change (${m.testsTotal ?? m.tests.length})`), el('div', { class: 'loc', style: 'font:12px var(--mono);color:var(--mut)' }, m.tests.join('\n') + ((m.testsTotal ?? 0) > m.tests.length ? `\n… ${m.testsTotal - m.tests.length} more` : '')), ...m.commands.map(c => el('div', { style: 'font:12px var(--mono);color:var(--accent2)' }, `run: ${c}`))));
        listEl.replaceChildren(side, el('div', { class: 'cards' }, ...cards));
    }
    function leave() { listEl.style.display = 'none'; stage.style.display = 'block'; }
    return { enter, leave, frame() { return false; }, render() {}, resize() {} };
})();

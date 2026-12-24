/**
 * The figures of the arena, from one row per question and tool: precision and recall over the lines, the share of questions
 * answered exactly right (every use and nothing else), the same by file, and the size and the time of an answer.
 *
 * Each repository counts the same, however many uses its symbols have: a figure is the mean of the repositories'. The
 * intervals (95 %) draw the questions of each repository again, 2,000 times, from a fixed seed.
 */
const median = (xs) => { const s = xs.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };

function figures(list) {
    const s = { tp: 0, fp: 0, fn: 0, ftp: 0, ffp: 0, ffn: 0, whole: 0, wholeUsed: 0, used: 0 };
    for (const x of list) { for (const k of ['tp', 'fp', 'fn', 'ftp', 'ffp', 'ffn']) s[k] += x[k]; if (x.whole) s.whole++; if (x.used) { s.used++; if (x.whole) s.wholeUsed++; } }
    const pr = (tp, fp, fn) => { const p = tp / ((tp + fp) || 1), r = tp / ((tp + fn) || 1); return [p, r, 2 * p * r / ((p + r) || 1)]; };
    const [precision, recall, f1] = pr(s.tp, s.fp, s.fn), [filePrecision, fileRecall, fileF1] = pr(s.ftp, s.ffp, s.ffn);
    return { precision, recall, f1, exact: s.whole / (list.length || 1), exactUsed: s.wholeUsed / (s.used || 1), filePrecision, fileRecall, fileF1 };
}
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const overRepos = (groups) => { const f = groups.map(figures); return Object.fromEntries(Object.keys(f[0]).map(k => [k, mean(f.map(x => x[k]))])); };

export function summary(rows, names) {
    let seed = 20261223;
    const rand = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const repos = [...new Set(rows.map(r => r.repo))], count = Object.fromEntries(repos.map(p => [p, rows.filter(r => r.repo === p && r.system === rows[0].system).length]));
    // the same questions are drawn for every tool, so that two tools can be compared draw by draw
    const draws = Array.from({ length: 2000 }, () => repos.map(p => Array.from({ length: count[p] }, () => Math.floor(rand() * count[p]))));
    const out = [];
    for (const system of names) {
        const mine = rows.filter(r => r.system === system), groups = repos.map(p => mine.filter(r => r.repo === p));
        if (!mine.length) continue;
        const whole = groups.every((g, i) => g.length === count[repos[i]]);
        const sims = whole ? draws.map(d => overRepos(d.map((ix, i) => ix.map(j => groups[i][j])))) : [];
        const interval = (k) => { const v = sims.map(s => s[k]).sort((a, b) => a - b); return v.length ? [v[50], v[1949]] : null; };
        out.push({ system, questions: mine.length, repositories: groups.filter(g => g.length).length, ...overRepos(groups.filter(g => g.length)), f1Interval: interval('f1'), exactInterval: interval('exact'), failed: mine.filter(r => r.failed).length, medianTokens: median(mine.map(r => r.tokens)), medianMs: median(mine.map(r => r.ms)),
            byRepo: Object.fromEntries(repos.map((p, i) => [p, groups[i].length ? figures(groups[i]) : null])) });
    }
    return out;
}

export function table(out) {
    const f = (x) => x.toFixed(3), ci = (i) => i ? ` (${f(i[0])}–${f(i[1])})` : '';
    const repos = Object.keys(out[0]?.byRepo ?? {});
    return ['| tool | precision | recall | F1 (95 %) | exactly right (95 %) | …of the ones used | file F1 | failed | answer | time |', '|---|---|---|---|---|---|---|---|---|---|',
        ...out.map(o => `| ${o.system} | ${f(o.precision)} | ${f(o.recall)} | ${f(o.f1)}${ci(o.f1Interval)} | ${f(o.exact)}${ci(o.exactInterval)} | ${f(o.exactUsed)} | ${f(o.fileF1)} | ${o.failed || ''} | ${o.medianTokens == null ? '' : `${o.medianTokens} tokens`} | ${o.medianMs == null ? '' : `${o.medianMs} ms`} |`),
        '', `| F1 / exactly right | ${repos.join(' | ')} |`, `|---|${repos.map(() => '---|').join('')}`,
        ...out.map(o => `| ${o.system} | ${repos.map(p => o.byRepo[p] ? `${f(o.byRepo[p].f1)} / ${f(o.byRepo[p].exact)}` : '–').join(' | ')} |`)].join('\n');
}

#!/usr/bin/env node
/**
 * The chart of the arena in the README, light and dark, from the figures `arena.mjs score --json` leaves:
 *
 *   node bench/arena/chart.mjs FIGURES.json OUT      writes OUT-light.svg and OUT-dark.svg
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [from, to] = process.argv.slice(2);
const { figures } = JSON.parse(fs.readFileSync(from, 'utf8'));
const repositories = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'repos.json'), 'utf8')).repositories;
const LANGUAGES = { typescript: 'TypeScript', python: 'Python', go: 'Go', java: 'Java', rust: 'Rust' };
// (it keeps no index: it asks the language servers, which are the judges or built on them, so it stands apart)
const ASKS = ['Serena'], APART = 34;
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const rows = figures.map(f => ({ name: f.system.replace(/ \d.*/, ''), asks: ASKS.includes(f.system.replace(/ \d.*/, '')), all: f.exact, each: Object.keys(LANGUAGES).map(l => mean(repositories.filter(r => r.language === l).map(r => f.byRepo[r.name].exact))) }))
    .sort((a, b) => a.asks - b.asks || b.all - a.all);

const INK = {
    light: { surface: '#ffffff', edge: '#e4e4e2', text: '#191919', soft: '#5f5f5c', line: '#d4d4d1', ours: '#257de0', others: '#b4b3ad' },
    dark: { surface: '#191919', edge: '#2e2e2c', text: '#efefef', soft: '#a3a3a0', line: '#3d3d3a', ours: '#338ced', others: '#6b6a65' },
};
const W = 880, TOP = 122, ROW = 34, BAR = 14, NAME = 28, ALL = 200, ALLW = 196, EACH = 470, EACHW = 78, SMALL = 38, H = TOP + rows.length * ROW + APART + 24;
const own = rows.filter(r => !r.asks).length;
const pct = (x) => `${Math.round(x * 100)}`;
/** A bar square at its baseline and round at its end. */
const bar = (x, y, w, fill) => { const r = Math.min(4, w / 2); return `<path d="M${x} ${y}h${(w - r).toFixed(1)}a${r} ${r} 0 0 1 ${r} ${r}v${BAR - 2 * r}a${r} ${r} 0 0 1 -${r} ${r}h-${(w - r).toFixed(1)}z" fill="${fill}"/>`; };

for (const [mode, c] of Object.entries(INK)) {
    const text = (x, y, s, { size = 13, ink = c.text, weight = 400, anchor = 'start' } = {}) => `<text x="${x}" y="${y}" font-size="${size}" fill="${ink}" font-weight="${weight}" text-anchor="${anchor}">${s}</text>`;
    const out = [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Share of questions answered exactly right: ${rows.map(r => `${r.name} ${pct(r.all)} %`).join(', ')}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif">`,
        `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="${c.surface}" stroke="${c.edge}"/>`,
        text(NAME, 40, '“Where is this used?”, answered exactly right', { size: 20, weight: 600 }),
        text(NAME, 62, 'Every use and nothing else, in % of the questions. The compiler or type checker of each language is the judge.', { ink: c.soft }),
        text(ALL, TOP - 18, 'All ten repositories', { weight: 600 }),
        ...Object.values(LANGUAGES).map((l, i) => text(EACH + i * EACHW, TOP - 18, l, { ink: c.soft })),
        ...[ALL, ...Object.keys(LANGUAGES).map((_, i) => EACH + i * EACHW)].flatMap(x => [[0, own], [own * ROW + APART, rows.length - own]].map(([y, n]) => `<path d="M${x} ${TOP - 6 + y}v${n * ROW}" stroke="${c.line}"/>`)),
        text(NAME, TOP + own * ROW + 20, 'No index of its own: asks the language servers, most of them the judges here or built on them', { size: 12, ink: c.soft }),
    ];
    rows.forEach((r, k) => {
        const y = TOP + k * ROW + 4 + (r.asks ? APART : 0), base = y + BAR - 2, ours = r.name === 'graph-indexer', fill = ours ? c.ours : c.others;
        out.push(text(NAME, base, r.name, { weight: ours ? 600 : 400 }));
        out.push(bar(ALL, y, Math.max(2, r.all * ALLW), fill), text(ALL + r.all * ALLW + 8, base, pct(r.all), { size: 14, weight: ours ? 600 : 400 }));
        r.each.forEach((x, i) => out.push(bar(EACH + i * EACHW, y, Math.max(2, x * SMALL), fill), text(EACH + i * EACHW + x * SMALL + 6, base, pct(x), { size: 12, ink: ours ? c.text : c.soft, weight: ours ? 600 : 400 })));
    });
    fs.writeFileSync(`${to}-${mode}.svg`, out.join('\n') + '\n</svg>\n');
}

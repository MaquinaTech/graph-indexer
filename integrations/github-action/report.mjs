/**
 * The GitHub Action's report (action.yml): indexes the checked-out pull request, checks it against the
 * base (check_changes) and charts who depends on the changed files (change_impact), then writes the
 * job summary and keeps one comment on the pull request up to date.
 *
 * Everything quoted from the repository (paths, names, lines) is untrusted text in a comment that
 * GitHub renders as Markdown: it goes through `code()`, which writes every ASCII punctuation
 * character as a numeric entity inside <code> (no tags, no table cells, no emphasis, links, autolinks
 * or @-mentions), or through the Mermaid blocks, which src/viz/mermaid.mjs escapes.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const env = process.env;
const KEY = `${env.GITHUB_WORKFLOW ?? ''}/${env.GITHUB_JOB ?? ''}`.replace(/[^\w./ -]/g, '').slice(0, 120);
const MARKER = `<!-- graph-indexer:impact ${KEY} -->`;
const MAX_ITEMS = 25;
const MAX_BODY = 60000;       // GitHub refuses comments over 65,536 characters
const MAX_IMPACT_FILES = 200; // one chart is capped anyway; this also keeps the argument list small

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
const git = (...args) => { const r = run('git', args); return r.status === 0 ? r.stdout.trim() : null; };
// graph-indexer never sees the token
const childEnv = { ...env }; delete childEnv.GITHUB_TOKEN; delete childEnv.INPUT_GITHUB_TOKEN;
const gi = (...args) => run(process.execPath, [env.GI_BIN, ...args], { env: childEnv });
const out = (k, v) => env.GITHUB_OUTPUT && fs.appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`);
const fail = (msg) => { console.log(`::error::${String(msg).replace(/[\r\n]+/g, ' ')}`); process.exit(1); };

/** Repository text as inert inline code: punctuation as numeric entities, one line, at most 300 characters. */
const code = (s) => `<code>${[...String(s).replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 300)]
    .map(c => (/[!-/:-@[-`{-~]/.test(c) ? `&#${c.charCodeAt(0)};` : c)).join('')}</code>`;
/** A path inside a link: every segment percent-encoded (`#`, `?` and the rest). */
const urlPath = (p) => p.split('/').map(seg => encodeURIComponent(seg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

// The revision to compare with. actions/checkout checks out the pull request's merge commit by default:
// its first parent is then the base branch as merged, so the diff is the pull request's own change.
// On the head commit itself (checkout with `ref: head.sha`), the merge base with the base branch.
const head = git('rev-parse', 'HEAD');
let base = env.GI_BASE || null;
if (!base && env.GI_HEAD_SHA && head !== env.GI_HEAD_SHA && git('rev-parse', '--verify', '-q', 'HEAD^2') === env.GI_HEAD_SHA) base = git('rev-parse', 'HEAD^1');
if (!base) {
    if (!env.GI_BASE_REF) fail('no base revision: run on pull_request, or set the `base` input');
    base = git('merge-base', env.GI_BASE_REF, 'HEAD');
    if (!base) {
        git('fetch', '--no-tags', 'origin', env.GI_BASE_REF);
        base = git('merge-base', env.GI_BASE_REF, 'HEAD');
    }
    if (!base) fail('the base commit is not in the checkout: use actions/checkout with `fetch-depth: 0`');
}
const short = /^[0-9a-f]{40,64}$/i.test(base) ? base.slice(0, 7) : base;

const idx = gi('index');
if (idx.status !== 0) fail(`indexing failed: ${idx.stderr}`);

const changed = (git('diff', '--name-only', '--no-renames', '--diff-filter=AMR', base, 'HEAD') ?? '')
    .split('\n').filter(f => f && !f.includes(',') && fs.existsSync(f));

const checkJson = gi('check', '--base', base, '--format', 'json');
let check = null;
try { check = JSON.parse(checkJson.stdout); } catch { /* reported below */ }
if (check?.error) fail(`check against ${short} failed: ${check.error}`);
if (checkJson.status !== 0 || !check || typeof check.errors !== 'number') fail(`check against ${short} failed: ${checkJson.stderr || 'no result'}`);
const checkChart = check.items?.length ? (gi('check', '--base', base, '--format', 'mermaid').stdout ?? '').trim() : '';
const impactFiles = changed.slice(0, MAX_IMPACT_FILES);
const impact = impactFiles.length
    ? gi('impact', '--files', impactFiles.join(','), '--depth', String(Number(env.GI_DEPTH) || 2), '--format', 'mermaid')
    : null;
const impactChart = impact?.status === 0 ? impact.stdout.trim() : '';
if (impact && impact.status !== 0) console.log(`::warning::the impact chart could not be drawn: ${(impact.stderr || '').replace(/[\r\n]+/g, ' ').slice(0, 300)}`);

// the report, as sections; when it is too long for a comment, the charts go first, then the list is shortened
const sevLabel = { error: '🔴 breaks', review: '🔵 review', maybe: '🟡 possibly' };
const counts = `**${check.errors} breaking** · **${check.review} to review** · ${check.maybe} possibly`;
const repoUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY ?? ''}`;
const linkSha = env.GI_HEAD_SHA || head;
const where = (it) => {
    const label = code(`${it.path}:${it.line}`);
    return env.GITHUB_REPOSITORY && linkSha ? `<a href="${repoUrl}/blob/${linkSha}/${urlPath(it.path)}#L${Number(it.line) || 1}">${label}</a>` : label;
};
function listSection(max) {
    if (!check.items?.length) return 'No caller or use the index sees is broken by this change.\n';
    const rows = ['| | where | what |', '|---|---|---|'];
    for (const it of check.items.slice(0, max)) rows.push(`| ${sevLabel[it.sev] ?? code(it.sev)} | ${where(it)} | ${code(it.title)} |`);
    const more = check.items.length - Math.min(max, check.items.length) + (check.omitted || 0);
    if (more > 0) rows.push('', `… and ${more} more (run \`npx graph-indexer check --base ${short}\` on the branch).`);
    return rows.join('\n') + '\n';
}
const details = (summary, inner, open = false) => `<details${open ? ' open' : ''}><summary>${summary}</summary>\n\n${inner}\n\n</details>\n`;
const sections = {
    head: [MARKER, '### graph-indexer: what this change reaches', '',
        `${counts}, in ${check.files} changed file${check.files === 1 ? '' : 's'} against \`${short.replace(/[^\w./-]/g, '')}\``, ''].join('\n'),
    list: listSection(MAX_ITEMS),
    checkChart: checkChart ? details('Chart of the findings', checkChart) : '',
    impactChart: impactChart ? details(changed.length > MAX_IMPACT_FILES ? `Who depends on the changed files (the first ${MAX_IMPACT_FILES} of ${changed.length})` : 'Who depends on the changed files', impactChart, true) : '',
    tests: check.tests?.length
        ? details('Tests that cover the change', check.tests.slice(0, 40).map(t => `- ${code(typeof t === 'string' ? t : t.path ?? t.file ?? JSON.stringify(t))}`).join('\n'))
        : '',
    foot: '<sub>Exact references from a local index, measured against compilers: <a href="https://github.com/MaquinaTech/graph-indexer">graph-indexer</a>. Not a substitute for tests: it flags what the index can see.</sub>',
};
const join = () => Object.values(sections).filter(Boolean).join('\n');
let body = join();
for (const k of ['checkChart', 'tests', 'impactChart']) if (body.length > MAX_BODY) { sections[k] = ''; body = join(); }
for (let max = MAX_ITEMS; body.length > MAX_BODY && max > 0; max = Math.floor(max / 2)) { sections.list = listSection(max); body = join(); }

if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, body.replace(MARKER, '') + '\n');
out('breaking', check.errors); out('review', check.review);

// one comment per workflow job, updated in place on every push
async function comment() {
    if (env.GI_COMMENT !== 'true' || !env.GI_PR || !env.GITHUB_REPOSITORY || !env.GITHUB_TOKEN) return;
    const api = `${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`;
    const headers = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'graph-indexer-action' };
    // the marker is public, so anyone could post it first: a bot's comment (github-actions, an app)
    // wins; another author's only when no bot has one (a personal token's own earlier comment)
    let bot = null, other = null;
    for (let page = 1; page <= 30 && !bot; page++) {
        const r = await fetch(`${api}/issues/${env.GI_PR}/comments?per_page=100&page=${page}`, { headers });
        if (!r.ok) break;
        const list = await r.json();
        for (const c of list) {
            if (typeof c.body !== 'string' || !c.body.startsWith(MARKER)) continue;
            if (c.user?.type === 'Bot') { bot = c; break; }
            other ??= c;
        }
        if (list.length < 100) break;
    }
    const mine = bot ?? other;
    let r = await fetch(mine ? `${api}/issues/comments/${mine.id}` : `${api}/issues/${env.GI_PR}/comments`,
        { method: mine ? 'PATCH' : 'POST', headers, body: JSON.stringify({ body }) });
    // a comment with the marker that this token may not edit (someone else's): post a new one
    if (mine && (r.status === 403 || r.status === 404)) r = await fetch(`${api}/issues/${env.GI_PR}/comments`, { method: 'POST', headers, body: JSON.stringify({ body }) });
    if (r.status === 403 || r.status === 404) console.log('::notice::no permission to comment (a pull request from a fork, or `pull-requests: write` missing): the report is in the job summary');
    else if (!r.ok) console.log(`::warning::posting the comment failed: HTTP ${r.status}`);
}
await comment();

if (env.GI_FAIL_ON === 'breaks' && check.errors > 0) fail(`${check.errors} breaking use${check.errors === 1 ? '' : 's'} found`);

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
import os from 'node:os';
import path from 'node:path';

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

// inputs with a closed list of values: a mistyped one must not turn the gate or the comment off unseen
for (const [name, value, accepted] of [['fail-on', env.GI_FAIL_ON ?? 'none', ['breaks', 'none']], ['comment', env.GI_COMMENT ?? 'true', ['true', 'false']]]) {
    if (!accepted.includes(value)) fail(`the \`${name}\` input takes ${accepted.map(a => `\`${a}\``).join(' or ')}, not "${String(value).slice(0, 40)}"`);
}

/** Repository text as inert inline code: punctuation as numeric entities, one line, at most 300 characters. */
const code = (s) => `<code>${[...String(s).replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 300)]
    .map(c => (/[!-/:-@[-`{-~]/.test(c) ? `&#${c.charCodeAt(0)};` : c)).join('')}</code>`;
/** A path inside a link: every segment percent-encoded (`#`, `?` and the rest). */
const urlPath = (p) => p.split('/').map(seg => encodeURIComponent(seg).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');

// The revision to compare with. actions/checkout checks out the pull request's merge commit by default:
// its first parent is then the base branch as merged, so the diff is the pull request's own change.
// On the head commit itself (checkout with `ref: head.sha`), the merge base with the base branch.
const inside = run('git', ['rev-parse', '--is-inside-work-tree']);
if (inside.status !== 0 && /dubious ownership|safe\.directory/.test(inside.stderr ?? '')) fail(`git does not read ${process.cwd()}, which another user owns: ${inside.stderr.trim()}`);
if (inside.stdout?.trim() !== 'true') fail(`${process.cwd()} is not a git repository: this action runs at the root of the checkout, so check out the repository into the workspace itself (no \`path:\`)`);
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

// Files an earlier step of the job generated (a build, a download) are not part of the pull request: git is
// told to ignore them for graph-indexer's commands only, so the repository itself is not touched.
const gitZ = (...args) => { const r = run('git', args); return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : null; };
const untracked = gitZ('ls-files', '-z', '--others', '--exclude-standard', '--directory') ?? [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gi-action-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
if (untracked.length) {
    const excludes = path.join(tmp, 'exclude');
    // one anchored pattern per file, or per folder git tracks nothing in; glob characters, and a leading `!` or `#`, are written literally
    fs.writeFileSync(excludes, untracked.filter(f => !/[\n\r]|\s$/.test(f)).map(f => '/' + f.replace(/[\\*?[\]]/g, '\\$&').replace(/^(?=[!#])/, '\\')).join('\n') + '\n');
    childEnv.GIT_CONFIG_COUNT = '1'; childEnv.GIT_CONFIG_KEY_0 = 'core.excludesFile'; childEnv.GIT_CONFIG_VALUE_0 = excludes;
}

const idx = gi('index');
if (idx.status !== 0) fail(`indexing failed: ${idx.stderr}`);

// -z: names are taken as they are (non-ASCII, quotes); `--files` is a comma-separated list, so a name with a comma cannot be passed
const diffNames = gitZ('diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMR', base, 'HEAD');
if (!diffNames) console.log('::warning::the list of changed files could not be read: the impact chart is left out and no comment is posted');
const withComma = (diffNames ?? []).filter(f => f.includes(',') && fs.existsSync(f)).length;

const checkJson = gi('check', '--base', base, '--format', 'json');
let check = null;
try { check = JSON.parse(checkJson.stdout); } catch { /* reported below */ }
if (check?.error) fail(`check against ${short} failed: ${check.error}`);
if (checkJson.status !== 0 || !check || typeof check.errors !== 'number') fail(`check against ${short} failed: ${checkJson.stderr || 'no result'}`);
const checkChart = check.items?.length ? (gi('check', '--base', base, '--format', 'mermaid').stdout ?? '').trim() : '';
// the changed files the index holds: documents and images have nothing to chart
const changed = (check.changed?.files ?? []).filter(f => !f.includes(',') && fs.existsSync(f));
const impactFiles = diffNames ? changed.slice(0, MAX_IMPACT_FILES) : [];
// a pull request that changes no indexed code has nothing to chart
const impact = impactFiles.length && check.files > 0
    ? gi('impact', '--files', impactFiles.join(','), '--depth', String(Number(env.GI_DEPTH) || 2), '--format', 'mermaid')
    : null;
const impactChart = impact?.status === 0 ? impact.stdout.trim() : '';
if (impact && impact.status !== 0) console.log(`::warning::the impact chart could not be drawn: ${(impact.stderr || '').replace(/[\r\n]+/g, ' ').slice(0, 300)}`);

// the report, as sections; when it is too long for a comment, the charts go first, then the list is shortened
const sevLabel = { error: '🔴 breaks', review: '🔵 review', maybe: '🟡 possibly' };
const counts = `**${check.errors} breaking** · **${check.review} to review** · ${check.maybe} possibly`;
const repoUrl = `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY ?? ''}`;
// the commit that was analysed: the lines in the report are the ones of this checkout (on a pull_request event, the merge commit)
const linkSha = head;
const where = (it) => {
    const label = code(`${it.path}:${it.line}`);
    return env.GITHUB_REPOSITORY && linkSha ? `<a href="${repoUrl}/blob/${linkSha}/${urlPath(it.path)}#L${Number(it.line) || 1}">${label}</a>` : label;
};
// what the check says it did not look at: a gate must not pass over it
const notes = (check.notes ?? []).map(String);
const unlooked = (check.unlooked ?? []).map(String);
function listSection(max) {
    if (!check.items?.length) return unlooked.length ? 'No broken caller or use was found in what the index looked at; it did not look at everything (see above).\n' : 'No caller or use the index sees is broken by this change.\n';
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
    notes: [...notes.map(n => `> ${unlooked.includes(n) ? '⚠️ not checked' : 'note'}: ${code(n)}`), ...(withComma ? [`> ${withComma} changed file${withComma === 1 ? ' has' : 's have'} a comma in the name and ${withComma === 1 ? 'is' : 'are'} left out of the impact chart.`] : [])].join('\n\n') + (notes.length || withComma ? '\n' : ''),
    list: listSection(MAX_ITEMS),
    checkChart: checkChart ? details('Chart of the findings', checkChart) : '',
    impactChart: impactFiles.length && !impactChart ? '<sub>The chart of who depends on the changed files could not be drawn; the job log says why.</sub>\n' : impactChart ? details(changed.length > MAX_IMPACT_FILES ? `Who depends on the changed files (the first ${MAX_IMPACT_FILES} of ${changed.length})` : 'Who depends on the changed files', impactChart, true) : '',
    tests: check.tests?.length
        ? details('Tests that cover the change', check.tests.slice(0, 40).map(t => `- ${code(typeof t === 'string' ? t : t.path ?? t.file ?? JSON.stringify(t))}`).join('\n') + ((check.testsTotal ?? 0) > Math.min(40, check.tests.length) ? `\n\n… and ${check.testsTotal - Math.min(40, check.tests.length)} more.` : ''))
        : '',
    foot: '<sub>Exact references from a local index, measured against compilers: <a href="https://github.com/MaquinaTech/graph-indexer">graph-indexer</a>. Not a substitute for tests: it flags what the index can see.</sub>',
};
const join = () => Object.values(sections).filter(Boolean).join('\n');
const whole = join(); // (the job summary has room for all of it)
let body = whole;
const NAMES = { checkChart: 'The chart of the findings', tests: 'The list of tests that cover the change', impactChart: 'The chart of who depends on the changed files' };
for (const k of ['checkChart', 'tests', 'impactChart']) if (sections[k] && body.length > MAX_BODY) { sections[k] = `<sub>${NAMES[k]} is left out: too long for a comment. It is in the job summary.</sub>\n`; body = join(); }
for (let max = MAX_ITEMS; body.length > MAX_BODY && max > 0; max = Math.floor(max / 2)) { sections.list = listSection(max); body = join(); }

if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, (whole.length < 900_000 ? whole : body).replace(MARKER, '') + '\n');
out('breaking', check.errors); out('review', check.review);

// one comment per workflow job, updated in place on every push
async function comment() {
    if (env.GI_COMMENT !== 'true' || !env.GI_PR || !env.GITHUB_REPOSITORY || !env.GITHUB_TOKEN) return;
    const apiRoot = env.GITHUB_API_URL ?? 'https://api.github.com';
    const api = `${apiRoot}/repos/${env.GITHUB_REPOSITORY}`;
    const headers = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'graph-indexer-action' };
    const call = (url, init = {}) => fetch(url, { headers, signal: AbortSignal.timeout(30000), ...init });
    const noPermission = () => console.log('::notice::no permission to comment (a pull request from a fork, or `pull-requests: write` missing): the report is in the job summary');
    // the marker is public, so anyone could post it first: only a bot's comment (github-actions, an app: only
    // an app installed on the repository can be one) or one written by the token's own user is ever edited
    let bot = null; const others = [];
    for (let page = 1; page <= 30 && !bot; page++) {
        const r = await call(`${api}/issues/${env.GI_PR}/comments?per_page=100&page=${page}`);
        if (r.status === 403 || r.status === 404) return noPermission();
        if (!r.ok) { console.log(`::warning::the comments could not be listed (HTTP ${r.status}): no comment was posted, to avoid a duplicate`); return; }
        const list = await r.json();
        for (const c of list) {
            if (typeof c.body !== 'string' || !c.body.startsWith(MARKER)) continue;
            if (c.user?.type === 'Bot') { bot = c; break; }
            others.push(c);
        }
        if (list.length < 100) break;
    }
    let mine = bot;
    if (!mine && others.length) {
        // the token's own user (a personal token; an app's token has none: the request is refused)
        const me = await call(`${apiRoot}/user`).then(r => (r.ok ? r.json() : null)).catch(() => null);
        if (me?.login) mine = others.find(c => c.user?.login === me.login) ?? null;
    }
    // a pull request that changes no indexed code gets no new comment (an earlier one is brought up to date)
    if (!mine && check.files === 0) return;
    const send = (url, method) => call(url, { method, body: JSON.stringify({ body }) });
    let r = await send(mine ? `${api}/issues/comments/${mine.id}` : `${api}/issues/${env.GI_PR}/comments`, mine ? 'PATCH' : 'POST');
    // a comment that this token may not edit: post a new one
    if (mine && (r.status === 403 || r.status === 404)) r = await send(`${api}/issues/${env.GI_PR}/comments`, 'POST');
    if (r.status === 403 || r.status === 404) noPermission();
    else if (!r.ok) console.log(`::warning::posting the comment failed: HTTP ${r.status}`);
}
// the comment is a courtesy: a network error must not fail the job (fail-on decides that)
try { if (diffNames) await comment(); } catch (e) { console.log(`::warning::the comment could not be posted: ${String(e?.cause?.code ?? e?.message ?? e).replace(/[\r\n]+/g, ' ').slice(0, 200)}`); }

if (env.GI_FAIL_ON === 'breaks') {
    const incomplete = unlooked.length ? `the check is incomplete, ${unlooked.length} thing${unlooked.length === 1 ? ' was' : 's were'} not looked at: ${unlooked.join('; ')}` : '';
    if (check.errors > 0) fail(`${check.errors} breaking use${check.errors === 1 ? '' : 's'} found${incomplete ? `; ${incomplete}` : ''}`);
    if (incomplete) fail(incomplete);
}

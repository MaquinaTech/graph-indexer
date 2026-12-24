/**
 * The MCP tool surface: nine read-only tools, each answering one kind of question an agent has, and
 * one that edits (`rename_symbol`)
 * while changing code; descriptions are short because clients re-read them on every turn (`get_symbol`, which `read_code` replaced, stays callable for older clients).
 * Descriptions say when to use the tool (and when grep/read is better);
 * outputs are compact text with file:line locations and explicit totals/truncation notes.
 */
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { analyzeQuery } from '../search/tokenize.mjs';
import { MAX_QUERIES, WANTS_DOCS } from '../search/search.mjs';
import { loc, clip, codeBlock, symHeader, confWord, matchingLines, plural, completeNote, sitesText, impactRisk } from './render.mjs';
import { textSearch, findFiles, identifierOf, markLiterals } from '../query/textsearch.mjs';
import { checkChanges } from '../query/check.mjs';
import { gitSync } from '../util/git.mjs';
import { renameSymbol } from '../query/rename.mjs';
import { definitionsUsed, testsUsing } from '../query/read.mjs';
import { factsForRange, renderFacts } from '../query/facts.mjs';
import { testCommands } from '../query/testcmd.mjs';
import { showcaseText } from '../query/showcase.mjs';
import { collectRoutes, routesInQuery, matchRoutes } from '../query/routes.mjs';
import { collectInjection, providedBy, tokenUses, injectedInto } from '../query/injection.mjs';
import { collectModels, modelOf, prismaModelsNamed } from '../query/orm.mjs';
import { isIssueText, issueSeeds } from '../query/issue.mjs';
import fs from 'node:fs';
import { withinRoot } from '../util/paths.mjs';
import { codeSpecForPath } from '../parse/languages.mjs';
import { familyOf } from '../index/resolver.mjs';

const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'trait', 'type', 'object', 'module', 'impl']);
const VALUE_KINDS = new Set(['field', 'property', 'variable', 'constant']);
const LARGE_TABLE = 100;
/** Does a definition hold so many members (a token enum, a table of keywords) that one entry says little? */
const largeTable = (intel, id) => (intel.store.get('SELECT count(*) AS n FROM symbols WHERE parent_id = ?', id)?.n ?? 0) >= LARGE_TABLE;
const CALLABLE_KINDS = new Set(['function', 'method']);
// examples, docs snippets and sample apps come after the library code they exercise
const EXAMPLE_PATH = /(^|\/)(docs?_src|docs?|examples?|samples?|demos?|tutorials?|benchmarks?|fixtures?|playground)\//i;
const pathRank = (p) => (EXAMPLE_PATH.test(p) ? 1 : 0);

export const TOOLS = [
    {
        name: 'explore',
        title: 'Explore',
        description: 'Start a task in one call: for a question, bug or feature in words ("why are expired tokens accepted"), an issue pasted as written, and/or named symbols, the most relevant definitions with their code, who calls them, overrides and subclasses, where the names they use are defined, and the tests to run with the command. Fits `max_tokens` and says what it left out.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'The task, question or bug in words, or the issue as written (title first); identifiers in it are looked up exactly.' },
                queries: { type: 'array', items: { type: 'string' }, maxItems: 6, description: 'Other phrasings or likely names for the same need, searched with the query and fused.' },
                symbols: { type: 'array', items: { type: 'string' }, description: 'Symbols to centre on (name, Class.method, path:Name).' },
                path: { type: 'string', description: 'Only search under this path prefix, e.g. "src/auth/".' },
                max_tokens: { type: 'integer', minimum: 500, maximum: 6000, default: 2000, description: 'Answer budget (default 2000).' },
            },
        },
    },
    {
        name: 'search_code',
        title: 'Search code',
        description: 'Ranked functions, classes and types for a behaviour described in words ("where are JWT tokens validated") or identifiers, with location, signature and matching lines. Filters: `path`, `kind`. Grep is better for literal strings and config keys.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'What you are looking for: a behaviour description or identifier(s).' },
                queries: { type: 'array', items: { type: 'string' }, maxItems: 6, description: 'Several phrasings or guessed names for one need, in one call; rankings are fused.' },
                path: { type: 'string', description: 'Only results under this path prefix, e.g. "src/auth/".' },
                kind: { type: 'string', description: 'Only this symbol kind (function, method, class, interface, struct, enum, type, field…).' },
                limit: { type: 'integer', minimum: 1, maximum: 30, default: 8, description: 'Max results (default 8).' },
            },
        },
    },
    {
        name: 'search_text',
        title: 'Search text',
        description: 'Grep over every file (regex or literal) that also gives each code match its enclosing function and, for an identifier, what the match is: the definition, a reference bound to a symbol, an unbound one, or a comment/string.',
        inputSchema: {
            type: 'object',
            properties: {
                pattern: { type: 'string', description: 'JavaScript regular expression (or literal text with literal: true).' },
                path: { type: 'string', description: 'Only files under this path prefix, e.g. "src/" or "config/app.yaml".' },
                literal: { type: 'boolean', default: false, description: 'Treat the pattern as plain text.' },
                ignore_case: { type: 'boolean', default: false },
                limit: { type: 'integer', minimum: 1, maximum: 300, default: 60, description: 'Max matching lines shown (totals are always complete).' },
            },
            required: ['pattern'],
        },
    },
    {
        name: 'read_code',
        title: 'Read code',
        description: 'Read functions, methods or classes by name ("Parser.parse"), ranges ("src/app.py:120-180") or files, several per call, with where each name the code uses is defined (file:line, signature) and, for a symbol, its overrides, users and tests. Files over 300 lines come back as an outline unless full: true.',
        inputSchema: {
            type: 'object',
            properties: {
                targets: { type: 'array', items: { type: 'string' }, description: 'Symbols (name, Class.method, path:Name), ranges (path:START-END) or files; up to 12.' },
                full: { type: 'boolean', default: false, description: 'Whole files even when long (up to 2000 lines).' },
                max_lines: { type: 'integer', minimum: 5, maximum: 1000, default: 200, description: 'Truncate a long definition after this many lines (default 200).' },
            },
            required: ['targets'],
        },
    },
    {
        name: 'find_references',
        title: 'Find references',
        description: 'Every use of a symbol (calls, instantiations, types, inheritance, decorators, values) by file with the enclosing function and line. Bound through scopes, imports and receiver types, so same-name methods of other classes are kept apart; calls through a parent type are marked. The footer says whether the list is complete and whether unbound same-name calls are plausible.',
        inputSchema: {
            type: 'object',
            properties: {
                symbol: { type: 'string', description: 'Name, Class.member, path:Name, path:line or path:line:Name.' },
                kind: { type: 'string', enum: ['all', 'call', 'type', 'inherit', 'new', 'value', 'decorator'], default: 'all', description: 'Only this reference kind.' },
                path: { type: 'string', description: 'Only references in files under this path, e.g. "packages/".' },
                include_tests: { type: 'boolean', default: true },
                limit: { type: 'integer', minimum: 1, maximum: 500, default: 80, description: 'Uses shown with their line of code (default 80); the rest are still listed, by file.' },
            },
            required: ['symbol'],
        },
    },
    {
        name: 'call_graph',
        title: 'Call graph',
        description: 'Who calls a function or method, and who calls those callers, in one call: with direction `callers`, the tree of callers `depth` levels up (2 = callers and their callers), each with the lines it is declared at. With `callees`, what it calls. Says when the tree is complete, so the callers need not be looked up one by one.',
        inputSchema: {
            type: 'object',
            properties: {
                symbol: { type: 'string', description: 'Name, Class.member, path:Name or path:line.' },
                direction: { type: 'string', enum: ['callers', 'callees', 'both'], default: 'both' },
                depth: { type: 'integer', minimum: 1, maximum: 4, default: 2 },
                limit: { type: 'integer', minimum: 5, maximum: 200, default: 40, description: 'Max nodes per direction.' },
                include_tests: { type: 'boolean', default: true, description: 'Include callers in test files.' },
            },
            required: ['symbol'],
        },
    },
    {
        name: 'change_impact',
        title: 'Change impact',
        description: 'What changing some symbols or files (or `diff: true`, your uncommitted changes) affects: call sites to update, overrides and subclasses, callers of callers, tests that exercise it, files that change together, and what the index cannot see.',
        inputSchema: {
            type: 'object',
            properties: {
                symbols: { type: 'array', items: { type: 'string' }, description: 'Symbols you are changing.' },
                files: { type: 'array', items: { type: 'string' }, description: 'Files you are changing (all their symbols).' },
                diff: { type: 'boolean', default: false, description: 'Use the uncommitted git diff as the change set.' },
                depth: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
            },
        },
    },
    {
        name: 'check_changes',
        title: 'Check changes',
        description: 'Checks your uncommitted edits without building: syntax errors, calls whose argument count no longer fits, removed or renamed names still in use, callers in files you did not touch, subclasses that inherit changed methods, and the closest tests with the command to run them.',
        inputSchema: {
            type: 'object',
            properties: {
                files: { type: 'array', items: { type: 'string' }, description: 'Only check these changed files/directories (default: all changes).' },
                base: { type: 'string', default: 'HEAD', description: 'Git revision to compare with.' },
                by_name: { type: 'boolean', default: false, description: 'Also list the test files that name a changed module in a string (a dialect, plugin or backend picked by name): more of the affected tests, many more files to run.' },
            },
        },
    },
    {
        name: 'outline',
        title: 'Outline',
        description: 'Definitions without bodies: for a file, signatures and line ranges; for a directory or the repository (empty path), a map within a token budget: every indexed file that holds code with its main definitions when they all fit, otherwise the most central symbols. `focus` centres the map on a task.',
        inputSchema: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'File or directory; empty = whole repository.' },
                focus: { type: 'string', description: 'Optional task/query to center the repository map on.' },
                max_tokens: { type: 'integer', minimum: 200, maximum: 8000, default: 1500 },
            },
        },
    },
    {
        name: 'rename_symbol',
        title: 'Rename symbol',
        description: 'Renames a definition and everything bound to it across the repository, as an IDE rename does: its uses, its imports and exports, and the overrides and implementations that must keep matching. Lists the edits first; with `apply: true` it writes them, all or none. Refuses when the new name is taken where the symbol lives or is used, and leaves out (and lists) the uses it cannot bind for sure.',
        inputSchema: {
            type: 'object',
            properties: {
                symbol: { type: 'string', description: 'The definition to rename: name, Class.member or path:Name.' },
                new_name: { type: 'string', description: 'Its new name (an identifier, not a qualified name).' },
                apply: { type: 'boolean', default: false, description: 'Write the edits. Default false: list them without changing any file.' },
                min_confidence: { type: 'string', enum: ['exact', 'high'], default: 'exact', description: 'Which uses are edited: exact = bound for sure; high = also the likely ones (a receiver typed by inference).' },
            },
            required: ['symbol', 'new_name'],
        },
    },
];

// the tools that change files: every other one only reads
const WRITING_TOOLS = new Set(['rename_symbol']);

// `get_symbol` predates read_code: still callable by clients configured for it, no longer listed
export const LEGACY_TOOLS = [
    {
        name: 'get_symbol',
        title: 'Get symbol',
        description: 'Read one definition instead of a whole file: source code with line numbers, signature, doc comment, members (for classes/structs/interfaces) and a summary of what it calls and who calls it. Accepts a name ("handleRequest"), qualified name ("Router.handle"), "path/file.ts:Name" or "path/file.ts:42" (the symbol enclosing that line). When a name is ambiguous, shows the most central definition and lists the others. Use it after search_code, or directly when you know the name. Set include_code=false to get only the signature and relationships.',
        inputSchema: {
            type: 'object',
            properties: {
                symbol: { type: 'string', description: 'Name, Class.member, path:Name or path:line.' },
                include_code: { type: 'boolean', default: true, description: 'Include the source (default true).' },
                max_lines: { type: 'integer', minimum: 5, maximum: 1000, default: 200, description: 'Truncate long bodies after this many lines (default 200).' },
            },
            required: ['symbol'],
        },
    },
];

// loaded up front even when the client defers MCP tools behind a tool search: the one tool agents
// called in real sessions (docs/AGENTIC-BENCHMARK.md, rt1–rt2); every loaded definition is re-read
// on every turn, so the others wait behind the client's tool search. `explore` was here too, as the call
// that opens a task: agents that opened their tasks with it read less of the code around and changed it less correctly.
const ALWAYS_LOAD = new Set(['find_references']);
for (const t of [...TOOLS, ...LEGACY_TOOLS]) {
    // a rename rewrites existing lines: not read-only, and not merely additive
    t.annotations = WRITING_TOOLS.has(t.name)
        ? { title: t.title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
        : { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    if (ALWAYS_LOAD.has(t.name)) t._meta = { 'anthropic/alwaysLoad': true };
}

/** The tool as a read-only server lists it: `rename_symbol` still lists the edits there, and writes none. */
export function readOnlyTool(t) {
    if (!WRITING_TOOLS.has(t.name)) return t;
    const { apply, ...properties } = t.inputSchema.properties;
    return { ...t, description: t.description.replace(/ Lists the edits first; with `apply: true` it writes them, all or none\./, ' Lists the edits without writing them (this server is read-only).'),
        inputSchema: { ...t.inputSchema, properties },
        annotations: { title: t.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
}

export const READ_ONLY_INSTRUCTIONS = (s) => s.replace('rename_symbol lists the edits and, with apply, writes them', 'rename_symbol lists the edits (this server is read-only: it writes none)');

export const SERVER_INSTRUCTIONS = `An exact, live index of this repository's structure (definitions, references bound through scopes, imports and receiver types, call graph, tests), re-synced before every answer. Read and search the code with your own tools, above all to write a change; ask this for what a text search cannot answer exactly: every use of a symbol, also when other code shares its name (find_references), callers of callers (call_graph), what a signature change reaches (change_impact), what an edit broke (check_changes). To rename a definition with its uses, imports and overrides in one step, rename_symbol lists the edits and, with apply, writes them. Answers state what the index cannot see.`;

// ── handlers ─────────────────────────────────────────────────────────────────────

const SELF_DESCRIBING = /^(export\s+|pub(\([^)]*\))?\s+|public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|abstract\s+|final\s+|override\s+|default\s+)*(function|func|def|fn|class|interface|struct|enum|trait|type|impl|module|namespace|object|record|macro_rules!|val|var|let|const|@)/;

/** A signature line that says what the symbol is without repeating the kind ("function function f"). */
function describe(r, max = 140) {
    const sig = r.sig || r.qname || r.name;
    return SELF_DESCRIBING.test(sig) ? clip(sig, max) : `${r.kind} ${clip(sig, max)}`;
}

/** Matches for a target, with overloads of one method collapsed (they are one definition to an agent). */
export function pickSymbol(intel, target) {
    const { matches, sameName } = intel.findSymbols(target);
    const seen = new Set();
    const out = matches.filter(m => { const k = `${m.file_id}|${m.qname}|${m.kind}|${m.is_static}`; return !seen.has(k) && seen.add(k); });
    if (sameName) out.sameName = sameName; // `Owner.name` where no `Owner` declares `name` (see notFound)
    return out;
}

/** Files of the symbol's language that mention its name but have regions the parser could not read. */
function parseGaps(intel, s) {
    return intel.filesWithParseErrors(s.name, { lang: s.lang, max: 20 });
}

/** Where uses of `s` may be missing because the parser could not read part of a file. */
function parseGapNote(gaps, s, max = 5) {
    if (!gaps.length) return [];
    const one = gaps.length === 1;
    return [`Not fully parsed: ${gaps.length}${gaps.length >= 20 ? '+' : ''} file${one ? '' : 's'} that mention${one ? 's' : ''} "${s.name}" ${one ? 'has' : 'have'} code the parser could not read, where uses can be missing or bound to another "${s.name}" — read ${one ? 'it' : 'them'}:`,
        ...gaps.slice(0, max).map(g => `  ${g.path}:${g.line}`),
        ...(gaps.length > max ? [`  … ${gaps.length - max} more`] : [])];
}

/** "other definitions" note: each alternative as a ready-to-use qualified target with its use count. */
function otherDefinitions(intel, matches, max = 5) {
    // `path:Name` is ambiguous when one file declares the name twice (static + instance, overloads
    // of different classes with the same qualified name): point at the line instead
    const key = (m) => `${m.path}:${m.qname}`;
    const dup = new Set(matches.map(key).filter((k, i, a) => a.indexOf(k) !== i));
    const alts = matches.slice(1, 1 + max).map(m => `${dup.has(key(m)) ? `${m.path}:${m.start_line}` : key(m)}${m.is_static ? ' (static' : ' ('}${m.is_static ? ', ' : ''}${plural(refSummary(intel, m.id).n, 'ref')})`);
    return alts.join(', ') + (matches.length > 1 + max ? `, … ${matches.length - 1 - max} more` : '');
}
/** Which of several same-name definitions is shown: `Logger.error (static) in path:209`. */
const shownAs = (s, matches) => `${s.qname}${s.is_static ? ' (static)' : ''} in ${matches.filter(m => m.path === s.path && m.qname === s.qname).length > 1 ? `${s.path}:${s.start_line}` : s.path}`;

function notFound(intel, target, matches = null) {
    if (matches?.sameName?.length) {
        const parts = String(target).trim().replace(/\(\)$/, '').replace(/::|#|->/g, '.').split('.');
        const name = parts.pop(), owner = parts[parts.length - 1];
        const out = [`No definition of "${name}" in "${owner}": nothing indexed as "${owner}" declares it, so the uses of another "${name}" are not shown in its place.`];
        out.push(`Definitions named "${name}" (pass one as symbol):`);
        for (const m of matches.sameName.slice(0, 8)) out.push(`  ${m.path}:${m.qname}  ${m.kind} line ${m.start_line} (${plural(refSummary(intel, m.id).n, 'ref')})`);
        if (matches.sameName.length > 8) out.push(`  … ${matches.sameName.length - 8} more`);
        const broken = intel.filesWithParseErrors(owner);
        if (broken.length) out.push(`"${owner}" appears in ${plural(broken.length, 'file')} the parser could not fully read, so its declaration may be missing from the index: ${broken.slice(0, 5).map(b => `${b.path}:${b.line}`).join(', ')}${broken.length > 5 ? ', …' : ''}. Read ${broken.length === 1 ? 'it' : 'them'} directly.`);
        return out.join('\n');
    }
    const unread = intel.filesWithParseErrors(String(target).split(/[.:#/]+/).pop(), { max: 6 });
    const unreadText = unread.length ? `\nThe name is in code the parser could not read, so it may be defined there: ${unread.map(b => `${b.path}:${b.line}`).join(', ')}.` : '';
    const { results } = intel.search.search(String(target), { limit: 5 });
    const sugg = results.map(r => intel.sym(r.id)).filter(Boolean).map(s => `  ${symHeader(s)}`);
    return `No symbol named "${target}".${unreadText}` + (sugg.length ? `\nClosest matches:\n${sugg.join('\n')}` : `\nTry ${tn('search_code')} with a description of what it does.`);
}

/**
 * Footer for same-name call sites whose receiver type is unknown: list the plausible ones (their
 * file mentions the declaring type, or the receiver is named after it) and say why the rest can
 * be ignored, so the agent does not have to grep hundreds of unrelated calls.
 */
function unboundNote(u, s, max = 8) {
    if (!u?.total) return [];
    const others = u.total - u.plausible.length;
    const what = `"${s.name}(…)" call${u.total === 1 ? '' : 's'}`;
    const typeText = u.typeNames.length ? typeList(u.typeNames, true) : null;
    if (!u.plausible.length) {
        const sites = (u.rest ?? []).slice(0, 6).map(r => `${r.path}:${r.line}${r.recv ? ` (${r.recv}.${s.name})` : ''}`);
        return [`Unbound: ${u.total} other ${what} with receivers of unknown type; ${typeText ? `none is in a file that mentions ${typeText}${s.lang === 'go' ? ' or imports its package' : ''}` : 'none is in a file that imports this one or sits next to it'}, so none is likely to be a call to it${sites.length ? `: ${sites.join(', ')}${u.total > sites.length ? `, … ${u.total - sites.length} more` : ''}` : ''}.`];
    }
    const one = u.plausible.length === 1;
    const where = typeText ? `${one ? 'is in a file that mentions' : 'are in files that mention'} ${typeText}${u.byImport ? ' or import its package' : ''}` : `${one ? 'is in a file that imports' : 'are in files that import'} this one or next to it`;
    const out = [`Possibly missed: ${u.plausible.length} "${s.name}(…)" call${one ? '' : 's'} with ${one ? 'a receiver' : 'receivers'} of unknown type ${where} — check ${one ? 'it' : 'them'}:`];
    for (const r of u.plausible.slice(0, max)) out.push(`  ${r.path}:${r.line}${r.recv ? `  (${r.recv}.${s.name})` : ''}`);
    if (u.plausible.length > max) out.push(`  … ${u.plausible.length - max} more`);
    if (others) out.push(`The other ${others} unbound "${s.name}(…)" call${others === 1 ? ' is in a file' : 's are in files'} that never mention${others === 1 ? 's' : ''} ${typeText ?? 'it'}.`);
    return out;
}

/**
 * What a `via T` row is: a call on the supertype T (an interface it implements, a class it
 * extends) that reaches this method only when the value is of this type — the same call sites are
 * listed for every other implementation. Said once, with the counts, so that such a row is neither
 * taken for a call that names this method nor checked again by hand.
 */
function dispatchNote(intel, s, res, whole = null, { includeTests = true } = {}) {
    const by = new Map(), outside = new Map(); // (`outside`: the calls on what comes from outside the repository)
    let direct = 0;
    for (const rows of res.groups.values()) for (const r of rows) { if (r.via) { const to = r.outside ? outside : by; to.set(r.via, (to.get(r.via) ?? 0) + 1); } }
    // "no call is on the type itself" is said of every use, not of the ones a path filter kept
    for (const rows of (whole ?? res).groups.values()) for (const r of rows) if (!r.via && r.kind === 'call') direct++;
    const ownerOf = (m) => (m.parent_id != null ? intel.sym(m.parent_id)?.name : null) ?? (m.qname.includes('.') ? m.qname.split('.').slice(-2, -1)[0] : null);
    // the declaring type: the parent, or the receiver type of a method declared outside it (Go, Rust)
    const ownerName = (s.parent_id != null ? intel.sym(s.parent_id)?.name : null) ?? (s.qname.includes('.') ? s.qname.split('.').slice(-2, -1)[0] : null);
    if (!(by.size || outside.size) || !ownerName) return [];
    const owner = { name: ownerName };
    const out = [];
    if (outside.size) {
        const n = [...outside.values()].reduce((a, b) => a + b, 0), names = [...outside].map(([via, k]) => (outside.size > 1 ? `${via} (${k})` : via));
        out.push(`${n} of these ${n === 1 ? 'is a call' : 'are calls'} on ${names.join(', ')}, whose ${s.name} is declared outside the repository and which ${owner.name} satisfies: ${n === 1 ? 'it runs' : 'they run'} ${s.qname} only when the value is a ${owner.name}.`);
    }
    const fam = intel.methodFamily(s);
    for (const [via, n] of by) {
        const up = fam.up.find(m => ownerOf(m) === via);
        // the other types that declare the member for the same supertype
        const siblings = up ? intel.methodFamily(up).down.filter(m => m.id !== s.id).length : 0;
        out.push(up
            ? `${n} of these ${n === 1 ? 'is a call' : 'are calls'} on ${via} (\`via ${via}\`), which ${owner.name} ${up.kind === 'method' && intel.sym(up.parent_id)?.kind === 'interface' ? 'implements' : 'extends'}: ${n === 1 ? 'it runs' : 'they run'} ${s.qname} only when the value is a ${owner.name}${siblings ? ` — ${plural(siblings, 'other type')} ${siblings === 1 ? 'declares' : 'declare'} ${s.name} for ${via} and ${siblings === 1 ? 'is' : 'are'} reached by the same ${n === 1 ? 'call' : 'calls'}` : ''}. ${direct ? `${plural(direct, 'call')} ${direct === 1 ? 'is' : 'are'} on a ${owner.name} itself${includeTests ? '' : ' (outside tests)'}.` : `No call${includeTests ? '' : ' outside tests'} is on a value typed ${owner.name} itself.`}`
            : fam.down.some(m => ownerOf(m) === via)
                // the subtype has its own: the call runs that one, and is listed as a use of what it implements
                ? `${n} of these ${n === 1 ? 'is a call' : 'are calls'} on ${via} (\`via ${via}\`), which declares its own ${s.name}: ${n === 1 ? 'it runs' : 'they run'} ${via}.${s.name}, listed here because it implements or overrides ${s.qname}.`
                : `${n} of these ${n === 1 ? 'is a call' : 'are calls'} on ${via} (\`via ${via}\`), a subtype of ${owner.name} that inherits ${s.name}.`);
    }
    return out;
}

/**
 * Where the name is written as a call and is not one: inside a string (a program kept as text, a
 * template) or a comment. A text search finds these lines; said here, they are not added to the answer.
 */
// what keeps the note cheap whatever the repository's size (it parses the files it reads), so it says "at least"; the time is a last
// resort, far above what these take, for the answer not to depend on how busy the machine is
const TEXT_NOTE_MAX_FILES = 250, TEXT_NOTE_LINES = 24, TEXT_NOTE_PARSED = 8, TEXT_NOTE_MS = 250;
const PROSE_FILE = /\.(md|mdx|markdown|rst|txt|adoc|html?)$/i;
async function textOnlyNote(intel, s, { includeTests = true, max = 6 } = {}) {
    if (!CALLABLE_KINDS.has(s.kind) || !/^[A-Za-z_$][\w$]*$/.test(s.name) || s.name.length < 3) return [];
    let r;
    // source files only, and in a large repository only the ones that already use the name: the note
    // says where a search would mislead, it does not claim to list every string
    let files = intel.store.all('SELECT path FROM files').map(f => f.path).filter(f => !PROSE_FILE.test(f));
    if (files.length > TEXT_NOTE_MAX_FILES) {
        files = intel.store.all(`SELECT DISTINCT f.path FROM refs r JOIN files f ON f.id = r.file_id WHERE r.name = ?
            UNION SELECT DISTINCT f.path FROM refs_unbound r JOIN files f ON f.id = r.file_id WHERE r.name = ?`, s.name, s.name).map(f => f.path).filter(f => !PROSE_FILE.test(f)).slice(0, TEXT_NOTE_MAX_FILES);
    }
    try { r = await textSearch(intel, { pattern: `(?:^|[^\\w$])${s.name.replace(/[$]/g, '\\$&')}\\s*\\(`, limit: 1, onlyFiles: files, contains: s.name, deadlineMs: TEXT_NOTE_MS }); } catch { return []; }
    if (!r || r.error || !r.all) return [];
    // lines of source files that read like code and are not: a comment line is seen for what it is, and
    // prose files (README) are not where calls are looked for
    const cand = r.all.filter(m => m.what === 'text' && m.code && !PROSE_FILE.test(m.path) && (includeTests || !m.isTest) && callLike(m.text, s.name) && !/^\s*(\*|\/\/|#|--|<!--)/.test(m.text)).slice(0, TEXT_NOTE_LINES);
    await markLiterals(intel, cand, { ident: s.name, maxFiles: TEXT_NOTE_PARSED });
    const hits = cand.filter(m => m.literal);
    if (!hits.length) return [];
    const sites = hits.slice(0, max).map((m, i, a) => (i && a[i - 1].path === m.path ? `:${m.line}` : `${m.path}:${m.line}`));
    return [`Not calls: "${s.name}(" is also written inside ${hits.length === 1 ? 'a string or comment' : 'strings or comments'} at ${sites.join(', ')}${hits.length > max ? `, … at least ${hits.length - max} more` : ''} — text, which a search for the name also finds.`];
}

/**
 * Nothing is bound to it: where the name is written in code all the same (not inside a string or a comment). The index does not
 * read every kind of use in every language, and a use it does not read must not pass for no use at all.
 */
const UNREAD_FILES = 5000, UNREAD_LINES = 60, UNREAD_MS = 3000;
async function unreadNote(intel, s, { includeTests = true, max = 8 } = {}) {
    const files = intel.store.all('SELECT path, lang FROM files').filter(f => familyOf(f.lang) === familyOf(s.lang) && !PROSE_FILE.test(f.path)).map(f => f.path);
    // the nearest files first: the ones left out of a very large repository are the ones least likely to use it
    const near = (p) => { let i = 0; while (i < p.length && p[i] === s.path[i]) i++; return i; };
    if (files.length > UNREAD_FILES) files.sort((a, b) => near(b) - near(a) || (a < b ? -1 : 1));
    const r = await textSearch(intel, { word: s.name, contains: s.name, onlyFiles: files.slice(0, UNREAD_FILES), limit: 1, deadlineMs: UNREAD_MS });
    const all = (r.all ?? []).filter(m => m.what !== 'def' && m.what !== 'comment' && (includeTests || !m.isTest));
    // (a call on a receiver of unknown type is told apart below, and a use bound to another definition is listed as that)
    const open = all.filter(m => m.what === 'text' || ((m.what === 'unbound' || m.what === 'external') && !callLike(m.text, s.name)));
    const cand = open.slice(0, UNREAD_LINES);
    await markLiterals(intel, cand, { ident: s.name, maxFiles: 20 });
    const at = cand.filter(m => !m.literal), more = open.length - cand.length;
    const part = r.partial || files.length > UNREAD_FILES ? ' (not every file was looked at)' : '';
    // the calls taken for a library's: where that is wrong, the definition has a use
    const outside = CALLABLE_KINDS.has(s.kind) ? intel.outsideNamed(s, null, { includeTests }) : { n: 0 };
    const taken = outside.n ? [`${outside.n === 1 ? 'One call' : `${outside.n} calls`} of that name ${outside.n === 1 ? 'is' : 'are'} read as ${outside.n === 1 ? 'one' : 'calls'} of something outside the repository${outside.near.length ? `; in files that use this one's: ${sitesText(outside.near, s.name)}` : ', none in a file that uses this one\'s'}.`] : [];
    if (!at.length) {
        const quoted = [...new Set(cand.map(m => `${m.path}:${m.line}`))];
        return [quoted.length ? `No bound references${part}. The name is written only inside strings or comments: ${quoted.slice(0, max).join(', ')}${quoted.length + more > max ? ', …' : ''} — a program that reaches it by its name does so there.`
            : all.length || part ? `No bound references${part}.`
            : `No bound references, and "${s.name}" is written nowhere else in the indexed ${s.lang} code${includeTests ? '' : ' outside tests'}, strings and comments aside: unused, unless something outside that code reaches it (an entry point, a framework, reflection).`, ...taken];
    }
    const out = [`No bound references, but the name is written in code the index does not read as a use of it${part}: a use it cannot follow, or something else of that name. Look here before concluding that it is unused:`];
    for (const m of at.slice(0, max)) out.push(`  ${m.path}:${m.line}  │ ${clip(m.text.trim(), 110)}`);
    if (at.length + more > max) out.push(`  … ${more ? 'at least ' : ''}${at.length + more - max} more`);
    return [...out, ...taken];
}

/** Some uses of a field, a constant or a type are bound: the places near them where the name is written and nothing is bound. */
function unreadNamedNote(intel, s, res, { includeTests = true, max = 6 } = {}) {
    const known = new Set([...res.groups].flatMap(([p, rows]) => rows.map(r => `${p}:${r.line}`)));
    const sites = intel.unreadNamed(s, { includeTests }).filter((r, i, all) => !known.has(`${r.path}:${r.line}`) && all.findIndex(x => x.path === r.path && x.line === r.line) === i);
    if (!sites.length) return [];
    return [`Written there too and not bound, on a value of unknown type (check before counting them out): ${sitesText(sites.slice(0, max), s.name)}${sites.length > max ? `, … ${sites.length - max} more` : ''}`];
}

/**
 * After the definition's file has been edited: the call sites listed above that no longer fit its
 * parameters, as check_changes would report them. The list of uses is where an agent looks after
 * changing a signature, and the one call it left as it was reads the same as the ones it updated.
 */
async function signatureNote(intel, s) {
    if (!CALLABLE_KINDS.has(s.kind)) return [];
    const st = gitSync(intel.root, ['status', '--porcelain', '--', s.path]);
    if (st.status !== 0 || !String(st.stdout ?? '').trim()) return [];
    let r;
    try { r = await checkChanges(intel, { files: [s.path], tests: false }); } catch { return []; }
    if (!r || r.error) return [];
    const out = [];
    for (const a of r.arity.filter(x => !x.newCall && !x.keyword && x.target === s.qname && x.path === s.path)) {
        out.push(`✗ ${s.path} has uncommitted changes and ${a.sites.length} of the ${plural(a.total, 'call site')} no longer fit${a.sites.length === 1 ? 's' : ''} ${s.qname} (now takes ${a.is}, was ${a.was}) — still to update:`);
        for (const x of a.sites.slice(0, 12)) out.push(`    ${x.path}:${x.line}${x.src_qname ? `  in ${x.src_qname}` : ''}  passes ${x.argc.n}${x.argc.open ? '+' : ''}  │ ${clip(x.text ?? '', 110)}`);
        if (a.sites.length > 12) out.push(`    … ${a.sites.length - 12} more (${tn('check_changes')} lists them)`);
    }
    return out;
}

/**
 * Where the other uses of the name went: the definitions they are bound to, each with its lines.
 * A use listed here is NOT a use of the symbol asked about — the lines are there so that it can be
 * recognised when it turns up in a search, not to be added to the answer.
 */
function elsewhereNote(intel, res, s) {
    if (!res.elsewhere?.length) return [];
    const shownN = res.elsewhere.reduce((n, e) => n + e.n, 0);
    const more = res.elsewhereTotal ? { n: res.elsewhereTotal.n - shownN, d: res.elsewhereTotal.d - res.elsewhere.length } : { n: 0, d: 0 };
    // where a language lets one definition stand in two places — a header and its source file, the parts of a partial class, a Go
    // function written once per platform — the index keeps two symbols, and the uses bound to the other one may be uses of this one.
    // Anywhere else, two of a name in two files are two definitions
    const dirOf = (p) => p.slice(0, p.lastIndexOf('/') + 1);
    const split = (e) => /^(c|cpp|csharp)$/.test(s.lang) || (s.lang === 'go' && dirOf(e.path) === dirOf(s.path));
    const same = (e) => split(e) && e.qname === s.qname && e.kind === s.kind && e.path !== s.path && familyOf(e.lang) === familyOf(s.lang);
    const line = (e) => {
        const sites = (e.sites ?? []).map((x, i, a) => (i && a[i - 1].path === x.path ? `:${x.line}` : `${x.path}:${x.line}`));
        return `  ${e.n} → ${e.qname} (${e.path}:${e.line})${sites.length ? `: ${sites.join(', ')}${e.n > sites.length ? ', …' : ''}` : ''}`;
    };
    const out = [];
    const twins = res.elsewhere.filter(same), shapes = res.elsewhere.filter(e => !same(e) && intel.fitsShape(s, intel.sym(e.id))), others = res.elsewhere.filter(e => !same(e) && !shapes.includes(e));
    if (twins.length) {
        out.push(`Possibly the same definition: ${plural(twins.length, 'other declaration')} of ${s.qname} (same name and kind: a declaration and its definition, the parts of a partial class, or one per platform) hold${twins.length === 1 ? 's' : ''} uses the index bound there, not here. They may be uses of ${s.qname} too — count them in after a look:`);
        out.push(...twins.map(line));
    }
    if (shapes.length) {
        const owner = intel.sym(s.parent_id).name;
        out.push(`Through a type that only describes a shape, which ${owner} has without saying so: these run ${s.qname} when the value is ${owner}'s:`);
        out.push(...shapes.map(line));
    }
    if (others.length) {
        out.push(`Other uses of the name "${s.name}" are bound to other definitions — not uses of ${s.qname}, leave them out:`);
        out.push(...others.map(line));
    }
    if (more.n > 0) out.push(`  … ${more.n} more to ${plural(more.d, 'other definition')}${twins.length ? ' (not looked at one by one: some may be the same definition)' : ''}`);
    return out;
}

function typeList(names, code = false, max = 3) {
    const q = (n) => code ? `\`${n}\`` : n;
    return names.slice(0, max).map(q).join('/') + (names.length > max ? ` (+${names.length - max} related types)` : '');
}

function refSummary(intel, id) {
    const c = intel.store.get(`SELECT COUNT(*) AS n, COUNT(DISTINCT file_id) AS f FROM refs WHERE dst_id = ?`, id);
    return c ?? { n: 0, f: 0 };
}

/**
 * Hints inside tool output name the next tool to call; through the CLI they must name the
 * equivalent command instead (`symbol <target>`, not `get_symbol(…)`).
 */
const CLI_NAMES = { rename_symbol: 'rename', explore: 'explore', search_code: 'search', search_text: 'grep', get_symbol: 'symbol', read_code: 'read', find_references: 'refs', call_graph: 'callgraph', change_impact: 'impact', check_changes: 'check', outline: 'outline', find_files: 'files' };
// per call, not module state: a CLI query through the resident can run while an MCP call waits
const callContext = new AsyncLocalStorage();
const viaCli = () => callContext.getStore()?.cli === true;
const writes = () => callContext.getStore()?.writes ?? true; // false for the tools of a server started read-only
const tn = (name) => (viaCli() ? `\`${CLI_NAMES[name]}\`` : name);

/**
 * Agents often pass absolute paths (`/work/repo/src`, `./src/`): path arguments are relative to
 * the repository root everywhere else, so normalise them once here.
 */
function relativePaths(intel, args) {
    const root = String(intel.root ?? '').replace(/\/+$/, '');
    const rel = (p) => {
        if (typeof p !== 'string') return p;
        let r = p.trim();
        if (root && (r === root || r.startsWith(root + '/'))) r = r.slice(root.length + 1);
        r = r.replace(/^\.\/+/, '');
        return r === '.' ? '' : r;
    };
    const out = { ...args };
    if ('path' in out) out.path = rel(out.path);
    if (Array.isArray(out.files)) out.files = out.files.map(rel);
    else if (typeof out.files === 'string') out.files = out.files.split(',').map(rel);
    return out;
}

/**
 * Other names agents send for an argument, by the name the tools declare. A model that calls a tool
 * before it has read its schema (deferred tools) guesses: `query` for `pattern`, `symbols` for
 * `targets`. A guess with one possible meaning is taken as meant, and the answer says so.
 */
const ARG_ALIASES = {
    symbol: ['name', 'target', 'symbol_name', 'identifier', 'symbols', 'targets', 'query'],
    targets: ['target', 'symbols', 'symbol', 'names', 'name', 'queries', 'query', 'paths', 'path', 'files', 'file', 'file_path'],
    pattern: ['query', 'regex', 'regexp', 'text', 'search', 'q'],
    query: ['q', 'question', 'task', 'prompt', 'pattern', 'text', 'description'],
    symbols: ['symbol', 'targets', 'target', 'names', 'name'],
    // not `file`: on find_references and call_graph it would mean the declaring file, and path keeps the files that use the symbol
    path: ['dir', 'directory', 'folder', 'scope', 'under'],
    new_name: ['to', 'new', 'replacement', 'rename_to', 'newname'],
    limit: ['max', 'max_results', 'top_k', 'n', 'count'],
    depth: ['max_depth', 'levels', 'level'],
    include_tests: ['tests', 'with_tests'],
    ignore_case: ['case_insensitive', 'insensitive', 'i'],
    max_tokens: ['budget', 'tokens'],
    base: ['ref', 'revision', 'since', 'against'],
};
/** A tool that answers about one symbol, given several: one answer after another. */
const WHOLE_REPO_ARGS = new Set(['path', 'dir', 'directory', 'folder', 'root', 'repo', 'repository', 'cwd', 'scope', 'project']);
const PER_SYMBOL = new Set(['find_references', 'call_graph']);
// one more of a list the call already gives (`targets: [...]` and `target: "x"`): added to it
const ADDS_TO = { target: 'targets', symbol: 'symbols', query: 'queries' };
const CODE_TOOLS = new Set(['read_code', 'explore', 'get_symbol']);
const MAX_SYMBOLS = 6;

const snake = (k) => String(k).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();

/**
 * The arguments under the names the tool declares: other spellings (`includeTests`), and the
 * names of ARG_ALIASES when the declared argument is not given, are read as it; what is left
 * unknown is dropped. `notes` says each thing done, for the answer.
 */
export function normalizeArgs(name, raw, { root = null } = {}) {
    const tool = TOOLS.find(t => t.name === name) ?? LEGACY_TOOLS.find(t => t.name === name);
    const props = tool?.inputSchema?.properties;
    if (!props || !raw || typeof raw !== 'object' || Array.isArray(raw)) return { args: raw ?? {}, notes: [] };
    const args = {}, notes = [], unknown = [];
    const has = (k) => Object.hasOwn(props, k);
    for (const [k, v] of Object.entries(raw)) {
        if (has(k)) args[k] = v;
        else if (has(snake(k)) && !Object.hasOwn(raw, snake(k))) args[snake(k)] = v;
        else unknown.push([k, v]);
    }
    // a list given as one string is that list: read one character at a time it would be several nonsense names
    for (const k of Object.keys(args)) {
        if (props[k].type !== 'array' || typeof args[k] !== 'string' || k === 'queries') continue; // a phrasing is a sentence, not a name
        const text = args[k].trim();
        const names = /[<>()\[\]{}]/.test(text) ? [text] : text.includes(',') ? text.split(/[\s,]+/) : /^[\w$.:#@-]+(\s+[\w$.:#@-]+)+$/.test(text) ? text.split(/\s+/) : [text];
        args[k] = names.filter(Boolean);
        notes.push(`note: "${k}" is a list; read the text as ${args[k].length === 1 ? 'one entry' : `${args[k].length} entries`}.`);
    }
    const given = (k) => args[k] !== undefined && args[k] !== null && args[k] !== '' && !(Array.isArray(args[k]) && !args[k].length);
    for (const [k, v] of unknown) {
        const to = v == null ? null : Object.keys(props).find(c => !given(c) && ARG_ALIASES[c]?.includes(snake(k)));
        const more = v != null && !to ? ADDS_TO[snake(k)] : null;
        if (more && has(more) && props[more].type === 'array' && Array.isArray(args[more])) {
            args[more] = [...(Array.isArray(v) ? v : [v]), ...args[more]];
            notes.push(`note: "${k}" added to ${more}.`);
            continue;
        }
        // the repository itself, given to a tool that has no scope to set: nothing was asked that the answer lacks
        if (!to && root && typeof v === 'string' && WHOLE_REPO_ARGS.has(snake(k)) && path.resolve(root, v) === path.resolve(root)) continue;
        if (!to) { notes.push(`note: ${name} has no argument "${k}" (ignored); it takes ${Object.keys(props).join(', ')}.`); continue; }
        const list = props[to].type === 'array';
        const several = !list && Array.isArray(v) && !(to === 'symbol' && PER_SYMBOL.has(name));
        // several names in one string (`files: "a.ts, b.ts"`) are several; a sentence is one
        const split = (x) => (typeof x === 'string' && x.includes(',') && to !== 'queries' ? x.split(/\s*,\s*/).filter(Boolean) : [x]);
        args[to] = list ? (Array.isArray(v) ? v : split(v)) : several ? v[0] : v;
        notes.push(`note: "${k}" read as ${to}${several && v.length > 1 ? ` (the first of ${v.length}: one per call)` : ''}.`);
    }
    return { args, notes };
}

export async function callTool(intel, name, args = {}, { cli = false, readOnly = false } = {}) {
    const n = normalizeArgs(name, args ?? {}, { root: intel?.root });
    const run = async (a) => {
        try { return await dispatchTool(intel, name, relativePaths(intel, a)); }
        catch (e) { if (!await intel?.mend?.(e)) throw e; return dispatchTool(intel, name, relativePaths(intel, a)); }
    };
    return callContext.run({ cli, writes: !readOnly }, async () => {
        let text;
        if (PER_SYMBOL.has(name) && Array.isArray(n.args.symbol)) {
            const list = [...new Set(n.args.symbol.map(x => String(x ?? '').trim()).filter(Boolean))];
            if (!list.length) return [...n.notes, `${name} needs a symbol: a name, Class.member, path:Name or path:line.`].join('\n');
            const parts = [];
            for (const symbol of list.slice(0, MAX_SYMBOLS)) parts.push(await run({ ...n.args, symbol }));
            if (list.length > MAX_SYMBOLS) parts.push(`… ${list.length - MAX_SYMBOLS} more symbols not answered (${MAX_SYMBOLS} per call): ${list.slice(MAX_SYMBOLS).join(', ')}`);
            text = parts.join('\n\n────────\n\n');
        } else text = await run(n.args);
        // code is shown as it is in the file; where that is with tabs, say so once (they look like spaces)
        if (CODE_TOOLS.has(name) && typeof text === 'string' && /^ *\d+[ ›] \t/m.test(text)) text += '\n(code lines above are indented with tabs, as in the files)';
        return n.notes.length && typeof text === 'string' ? `${n.notes.join('\n')}\n${text}` : text;
    });
}

async function dispatchTool(intel, name, args) {
    switch (name) {
        case 'explore': return toolExplore(intel, args);
        case 'search_code': return toolSearch(intel, args);
        case 'search_text': return toolText(intel, args);
        case 'read_code': return toolRead(intel, args);
        case 'get_symbol': return toolSymbol(intel, args); // predates read_code; no longer listed
        case 'find_references': return toolReferences(intel, args);
        case 'call_graph': return toolCallGraph(intel, args);
        case 'change_impact': return toolImpact(intel, args);
        case 'outline': return toolOutline(intel, args);
        case 'check_changes': return toolCheck(intel, args);
        case 'rename_symbol': return toolRename(intel, args);
        case 'find_files': return toolFiles(intel, args); // CLI helper (`files`): MCP hosts have their own file finder
        case 'demo': return showcaseText(intel);
        case 'inject': return toolInject(intel, args); // CLI helper (`inject`): dependency-injection tokens, their providers and where they are injected
        case 'models': return toolModels(intel, args); // CLI helper (`models`): ORM models, their tables, migrations and Prisma client calls
        case 'routes': return toolRoutes(intel, args); // CLI helper (`routes`); explore finds the handler of a route named in its query // CLI helper (`demo`, end of `init`): grep versus exact uses, on this repository
        default: throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
    }
}

function toolFiles(intel, { pattern, path: p = null, limit = 100 }) {
    const pat = String(pattern ?? '').trim();
    if (!pat) return 'Provide part of a file path or name, or a glob (*.toml, tests/test_*.py, docs/**).';
    const glob = /[*?[{]/.test(pat);
    const all = findFiles(intel.root, pat, { path: p });
    const under = p ? ` under ${p}` : '';
    if (!all.length) return `No file path ${glob ? 'matches' : 'contains'} "${pat}"${under}. Text without wildcards is matched anywhere in the path, ignoring case; a glob without a slash is matched against file names. To search inside files use ${tn('search_text')}.`;
    const tests = new Set(intel.store.all('SELECT path FROM files WHERE is_test = 1').map(f => f.path));
    const n = Math.min(Math.max(1, limit), 1000);
    const out = [`${plural(all.length, 'file')} ${glob ? `matching "${pat}"` : `with "${pat}" in the path`}${under}:`];
    for (const f of all.slice(0, n)) out.push(f + (tests.has(f) ? '  (test)' : ''));
    if (all.length > n) out.push(`… ${all.length - n} more (narrow the pattern, or pass a path or a higher limit)`);
    return out.join('\n');
}

function queryList(query, queries) {
    const extra = Array.isArray(queries) ? queries : queries ? [queries] : [];
    return [...new Set([query, ...extra].map(q => String(q ?? '').trim()).filter(Boolean))].slice(0, MAX_QUERIES);
}

async function toolSearch(intel, { query, queries = null, path: p = null, kind = null, limit = 8 }) {
    const qs = queryList(query, queries);
    if (!qs.length) return 'Provide a query: a behaviour description or an identifier.';
    const shown = qs.length > 1 ? qs.map(q => `"${clip(q, 50)}"`).join(' + ') : `"${clip(qs[0], 80)}"`;
    const { results, total } = intel.search.searchMany(qs, { limit: Math.min(Math.max(1, limit), 30), path: p || null, kinds: kind ? [kind] : null });
    if (!results.length) return `No matches for ${shown}${p ? ` under ${p}` : ''}. Try other words for the behaviour, an identifier fragment, or outline for a map of the repository.`;
    const syms = results.map(r => intel.sym(r.id)).filter(Boolean);
    await intel.revalidate([...new Set(syms.map(s => s.path))]);
    const terms = [...new Set(qs.flatMap(q => { const a = analyzeQuery(q); return [...a.terms, ...a.identifiers.map(x => x.toLowerCase())]; }))];
    const out = [`${plural(syms.length, 'result')} for ${shown}${total > syms.length ? ` (of ${total} candidates)` : ''}:`];
    syms.forEach((s, i) => {
        out.push(`${i + 1}. ${s.qname} — ${s.kind}${s.is_test ? ', test' : ''} · ${loc(s)}`);
        if (s.sig) out.push(`   ${clip(s.sig, 180)}`);
        if (s.doc) out.push(`   ${clip(s.doc, 160)}`);
        if (i < 5 && !TYPE_KINDS.has(s.kind)) {
            const lines = intel.fileLines(s.path);
            for (const ln of matchingLines(lines, s, terms, 2)) out.push(`   ${ln}: ${clip(lines[ln - 1].trim(), 150)}`);
        }
    });
    out.push(viaCli() ? 'Next: `read <name | path:START-END>…` to read them (several at once); `refs` / `callgraph` for usages.' : 'Next: read_code with the names you want (several at once); find_references / call_graph for usages.');
    return out.join('\n');
}

async function toolText(intel, { pattern, path: p = null, literal = false, ignore_case = false, limit = 60 }) {
    if (!pattern) return 'Provide a pattern.';
    const r = await textSearch(intel, { pattern: String(pattern), path: p, literal, ignoreCase: ignore_case, limit: Math.min(Math.max(1, limit), 300) });
    if (r.error) return r.error;
    const shownPat = literal ? `"${clip(pattern, 60)}"` : `/${clip(pattern, 60)}/${ignore_case ? 'i' : ''}`;
    if (!r.total) return [`No matches for ${shownPat}${p ? ` under ${p}` : ''}.`, ...definitionRescue(intel, pattern, literal, r)].join('\n');
    const out = [`${plural(r.total, 'match', 'matches')} in ${plural(r.files, 'file')} for ${shownPat}${p ? ` under ${p}` : ''}${r.truncated ? ` (showing ${r.shown.length}; code first, then tests, examples and other files)` : ''}:`];
    let cur = null;
    const sm = r.summary;
    if (sm) await markLiterals(intel, r.shown, { ident: sm.ident });
    for (const m of r.shown) {
        if (m.path !== cur) { cur = m.path; out.push(m.path + (m.isTest ? '  (test)' : '')); }
        // compact: the enclosing definition is the context; tags only where they add something
        // `external`: a use of something outside the repository (a library's, the language's); `text`: the
        // name where the code has no reference — inside a string or a comment that spans lines
        const tag = m.what === 'def' ? 'def' : m.what === 'ref' ? `→ ${m.target}` : m.what === 'unbound' ? 'unbound' : m.what === 'comment' ? 'comment' : m.what === 'external' ? 'external' : m.what === 'text' && m.literal ? 'in a string/comment' : '';
        const where = m.encl && m.what !== 'def' ? `(${m.encl})` : '';
        const label = [tag, where].filter(Boolean).join(' ');
        out.push(`${String(m.line).padStart(6)} ${label ? label + ' ' : ''}│ ${clip(m.text.trim(), 120)}`);
    }
    if (r.truncated) out.push(`… ${r.total - r.shown.length} more matching lines (narrow with path, or raise limit)`);
    if (sm) {
        const parts = [...sm.targets].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => { const [q, fp] = k.split('\u0000'); return `${n} → ${q} (${fp})`; });
        if (sm.targets.size > 6) parts.push(`${sm.targets.size - 6} more targets`);
        if (sm.defs) parts.push(`${sm.defs} definition${sm.defs === 1 ? '' : 's'}`);
        if (sm.unbound) parts.push(`${sm.unbound} unbound`);
        if (sm.external) parts.push(`${sm.external} of a "${sm.ident}" outside the repository (a library's or the language's)`);
        if (sm.text) parts.push(`${sm.text} with no reference in the index (comments, strings, import lines, uses of other packages' names)`);
        if (sm.nonCode) parts.push(`${sm.nonCode} in non-code files`);
        out.push(`"${sm.ident}" across ${r.annotated < r.total ? `the first ${r.annotated} of` : 'all'} ${r.total} matches: ${parts.join(', ')}${[...sm.targets.values()].some(n => n > r.total) ? ' (uses: a line can hold several)' : ''}.`);
    }
    out.push(...definitionRescue(intel, pattern, literal, r));
    return out.join('\n');
}

/** Is the name written as a call on this line (`x.name(`, `name(`)? Where the index has no reference for it, it is not code. */
const callLike = (text, ident) => !!ident && new RegExp(`(?:^|[^\\w$])${ident.replace(/[$]/g, '\\$&')}\\s*\\(`).test(text);

/**
 * A search for a name whose definition it did not match — wrong file or directory, a pattern that
 * misses the definition line, a name defined in another module — says where the definition is,
 * so the next call is a read instead of another search.
 */
function definitionRescue(intel, pattern, literal, r) {
    if (r.summary?.defs) return [];
    const ident = identifierOf(String(pattern), literal);
    if (!ident || ident.length < 3) return [];
    const defs = intel.store.all(`SELECT s.id, s.qname, s.kind, s.start_line, s.sig, f.path FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE s.name = ? AND s.kind NOT IN ('variable', 'parameter') ORDER BY f.is_test, (SELECT COUNT(*) FROM refs x WHERE x.dst_id = s.id) DESC LIMIT 4`, ident);
    if (!defs.length) return [];
    const shown = defs.slice(0, 3).map(d => `${d.qname}  ${d.path}:${d.start_line}  ${clip(String(d.sig || d.kind).replace(/\s+/g, ' '), 100)}`);
    return [`${r.total ? 'None of these matches is where' : 'Not found here, but'} "${ident}" is defined${defs.length > 3 ? ' (first 3 of several)' : ''}:`, ...shown.map(x => `  ${x}`)];
}

/**
 * "Defined elsewhere" card for lines [from, to] of a file: one line per definition the code uses that
 * lives outside those lines — qualified name, location, signature (and the first doc line for the top
 * few) — so a read also answers where the names it contains are defined. Definitions already listed
 * in this answer (`seen`) are not repeated.
 */
function definitionsCard(intel, file, from, to, { seen = new Set(), skipAncestorsOf = null, max = 10, docs = 1 } = {}) {
    const { rows, more } = definitionsUsed(intel, file, from, to, { max, skipIds: seen, skipAncestorsOf });
    if (!rows.length) return [];
    const out = ['Defined elsewhere (used above):'];
    rows.forEach((s, i) => {
        seen.add(s.id);
        const sig = clip(String(s.sig || `${s.kind} ${s.name}${s.type ? `: ${s.type}` : ''}`).replace(/\s+/g, ' ').replace(/([([{])\s+/g, '$1').replace(/,?\s+([)\]}])/g, '$1').replace(/:\s+#.*$/, ':').replace(/\s+#.*$/, ''), 90);
        const doc = i < docs && s.doc ? ` — ${clip(s.doc.split('\n').map(l => l.trim()).find(Boolean) ?? '', 80)}` : '';
        out.push(`  ${s.qname}  ${s.path}:${s.start_line}${s.byName ? ' (by name)' : ''}  ${sig}${doc}`);
    });
    // the rest in one line, by name: reading any of them by name finds it
    if (more.length) out.push(`  … ${more.length} more: ${more.slice(0, 10).map(s => s.qname).join(', ')}${more.length > 10 ? ', …' : ''}`);
    return out;
}

/**
 * "Resolved" block for lines [from, to]: the indirection the lines involve, as conclusions with their
 * location — which override runs, which table entry handles a key, what reaches a method by a name
 * built at run time, what a decorator is (src/query/facts.mjs). Nothing when there is none; facts
 * already given in this answer (`seen`, by key) are not repeated.
 */
function factsBlock(intel, file, from, to, { seen = new Set(), max = 6, skip = null } = {}) {
    const facts = factsForRange(intel, file, from, to, { max, shown: seen }).filter(f => !skip || !skip.has(f.kind));
    if (!facts.length) return [];
    for (const f of facts) seen.add(f.key);
    return ['Resolved (what runs, what reaches it):', ...renderFacts(facts).map(l => `  ${l}`)];
}

/** Card rows for a read of n lines: about one per 20 lines read, between 5 and 12. */
const cardRows = (n) => Math.min(12, Math.max(5, Math.round(n / 20)));

// whole-file reads return files up to this many lines; longer ones come back as their outline
const READ_WHOLE_MAX = 300;

const READ_ANSWER_MAX = 32000; // characters, ~8k tokens: under what agent hosts accept as one tool result

async function toolRead(intel, { targets = [], target = null, full = false, max_lines = 200 }) {
    let list = Array.isArray(targets) ? [...targets] : typeof targets === 'string' ? targets.split(/[\s,]+/) : [];
    if (target) list.unshift(target);
    list = list.map(t => String(t).trim()).filter(Boolean);
    if (!list.length) return 'Provide one or more targets: a symbol (Class.method), a file, or file:START-END.';
    const seen = new Set();
    const sections = [];
    // an answer a host cuts or moves to a file is worth less than a shorter one that says what is
    // left: once the answer is this long, the remaining targets are named, not read
    let size = 0;
    const left = [];
    for (const t of list.slice(0, 12)) {
        if (size > READ_ANSWER_MAX) { left.push(t); continue; }
        const text = await readOne(intel, t, { full, maxLines: max_lines, seen });
        sections.push(text);
        size += text.length;
    }
    if (left.length) sections.push(`(not read, this answer is already long: ${left.join(', ')} — ask for ${left.length === 1 ? 'it' : 'them'} in another call)`);
    if (list.length > 12) sections.push(`(${list.length - 12} more targets not read: at most 12 per call)`);
    return sections.join('\n\n');
}

function isFile(intel, rel) {
    try { return withinRoot(intel.root, rel) && fs.statSync(path.join(intel.root, rel)).isFile(); } catch { return false; }
}

async function readOne(intel, raw, { full, maxLines, seen }) {
    const root = String(intel.root ?? '').replace(/\/+$/, '');
    const t = raw.startsWith(root + '/') ? raw.slice(root.length + 1) : raw.replace(/^\.\/+/, '');
    const m = /^(.+?):(\d+)-(\d+)$/.exec(t);
    if (m && isFile(intel, m[1])) return readRange(intel, m[1], Number(m[2]), Number(m[3]), { maxLines, seen });
    if (isFile(intel, t)) return readFile(intel, t, { full, seen });
    // a file named without its directory (`leaffileloader.go`, `tls/values.go:10-40`): the one indexed file that ends so
    const bare = /^([\w@.+-]+(?:\/[\w@.+-]+)*\.[A-Za-z0-9]{1,8})(?::(\d+)-(\d+))?$/.exec(t);
    if (bare) {
        // LIKE ignores the case of ASCII letters: the path has to end so as written, or `WaitGroup.Go`
        // (a method) would read as the file waitgroup.go
        const hits = intel.store.all("SELECT path FROM files WHERE path = ? OR path LIKE ? ESCAPE '\\' LIMIT 40", bare[1], '%/' + bare[1].replace(/[\\%_]/g, '\\$&'))
            .filter(h => h.path === bare[1] || h.path.endsWith('/' + bare[1])).slice(0, 6);
        if (hits.length === 1) {
            const body = bare[2] ? await readRange(intel, hits[0].path, Number(bare[2]), Number(bare[3]), { maxLines, seen }) : await readFile(intel, hits[0].path, { full, seen });
            return bare[2] ? body : `(${bare[1]} is ${hits[0].path})\n${body}`;
        }
        if (hits.length > 1) return `"${bare[1]}" names ${hits.length === 6 ? 'several' : hits.length} files: ${hits.map(h => h.path).join(', ')}${hits.length === 6 ? ', …' : ''}. Pass one with its path.`;
    }
    // anything else names a definition: name, Class.member, path:Name, path:LINE
    return toolSymbol(intel, { symbol: t, include_code: true, max_lines: maxLines, seen });
}

async function readFile(intel, rel, { full, seen }) {
    const indexed = intel.store.get('SELECT id FROM files WHERE path = ?', rel);
    if (indexed) await intel.revalidate([rel]);
    const lines = intel.fileLines(rel);
    if (!lines) return `Cannot read ${rel}.`;
    const n = lines.length && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    if (!full && indexed && n > READ_WHOLE_MAX) {
        return fileOutline(intel, rel, 1500) + `\n(${n} lines, so this is the outline. Read the parts you need by range or name — ${viaCli() ? `\`read ${rel}:START-END Name …\`` : 'read_code with several targets'} — or the whole file with ${viaCli() ? '`--full`' : 'full: true'}.)`;
    }
    const cap = full ? 2000 : READ_WHOLE_MAX;
    const out = [`${rel} — ${plural(n, 'line')}`, codeBlock(lines, 1, n, { maxLines: cap })];
    if (n > cap) out.push(`(${n - cap} more lines: read ${rel}:${cap + 1}-${n})`);
    if (indexed) out.push(...factsBlock(intel, rel, 1, Math.min(n, cap), { seen }), ...definitionsCard(intel, rel, 1, Math.min(n, cap), { seen, max: cardRows(Math.min(n, cap)) }));
    return out.join('\n');
}

async function readRange(intel, rel, a, b, { maxLines, seen }) {
    const indexed = intel.store.get('SELECT id FROM files WHERE path = ?', rel);
    if (indexed) await intel.revalidate([rel]);
    const lines = intel.fileLines(rel);
    if (!lines) return `Cannot read ${rel}.`;
    if (a > b) [a, b] = [b, a];
    a = Math.max(1, a); b = Math.min(b, lines.length);
    if (a > b) return `${rel} has ${plural(lines.length, 'line')}; nothing at ${a}-${b}.`;
    const encl = intel.store.get(`SELECT s.qname, s.kind, s.start_line, s.end_line FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE f.path = ? AND s.start_line <= ? AND s.end_line >= ? ORDER BY (s.end_line - s.start_line) ASC LIMIT 1`, rel, a, b);
    const cap = Math.max(maxLines, 400);
    const out = [`${rel}:${a}-${b}${encl ? ` — in ${encl.qname} (${encl.kind}, ${encl.start_line}-${encl.end_line})` : ''}`, codeBlock(lines, a, b, { maxLines: cap })];
    if (b - a + 1 > cap) out.push(`(${b - a + 1 - cap} more lines: read ${rel}:${a + cap}-${b})`);
    if (indexed) out.push(...factsBlock(intel, rel, a, Math.min(b, a + cap - 1), { seen }), ...definitionsCard(intel, rel, a, Math.min(b, a + cap - 1), { seen, max: cardRows(Math.min(b - a + 1, cap)) }));
    return out.join('\n');
}

async function toolSymbol(intel, { symbol, include_code = true, max_lines = 200, seen = new Set() }) {
    const matches = pickSymbol(intel, symbol);
    if (!matches.length) return notFound(intel, symbol, matches);
    const s = matches[0];
    await intel.revalidate([s.path]);
    const fresh = intel.sym(s.id) ?? s;
    const out = [`${fresh.qname} — ${fresh.kind}${fresh.exported ? ', exported' : ''}${fresh.is_test ? ', test' : ''} · ${loc(fresh)}`];
    // with the code shown, its signature and docstring are in it
    const span = fresh.end_line - fresh.start_line + 1;
    const codeCap = TYPE_KINDS.has(fresh.kind) && span > max_lines ? Math.min(max_lines, 40) : max_lines;
    if (fresh.sig && !include_code) out.push(`signature: ${clip(fresh.sig, 300)}`);
    if (fresh.doc && !include_code) out.push(`doc: ${clip(fresh.doc, 400)}`);
    if (fresh.parent_id) { const p = intel.sym(fresh.parent_id); if (p) out.push(`member of: ${p.qname} (${p.kind}) ${loc(p)}`); }
    const bases = fresh.bases ? JSON.parse(fresh.bases) : [];
    if (bases.length) out.push(`extends/implements: ${bases.join(', ')}`);
    if (TYPE_KINDS.has(fresh.kind)) {
        const mem = [...intel.members(fresh.id), ...intel.ownedMembers(fresh)];
        // listed when the class body is not shown whole (members defined elsewhere always)
        const shownWhole = include_code && span <= codeCap;
        if (shownWhole) mem.splice(0, mem.length, ...mem.filter(m => m.path && m.path !== fresh.path));
        if (mem.length) {
            out.push(`members (${mem.length}):`);
            for (const m of mem.slice(0, 60)) out.push(`  ${String(m.start_line).padStart(5)}  ${m.kind.padEnd(9)} ${clip(m.sig || m.name, 150)}${m.path && m.path !== fresh.path ? `  (${m.path})` : ''}`);
            if (mem.length > 60) out.push(`  … ${mem.length - 60} more`);
        }
        const { direct, indirect } = subtypeTree(intel, fresh.id);
        if (direct.length) out.push(`subtypes/implementations (${direct.length}${direct.length > 20 ? ', showing 20' : ''}): ${direct.slice(0, 20).map(x => `${x.qname} (${x.path}:${x.start_line})`).join(', ')}`);
        if (indirect.length) out.push(`indirect, through one of those (${indirect.length}${indirect.length > 20 ? ', showing 20' : ''}): ${indirect.slice(0, 20).map(x => `${x.qname} via ${x.via} (${x.path}:${x.start_line})`).join(', ')}`);
    }
    if (fresh.kind === 'method' && !fresh.is_static) {
        const fam = intel.methodFamily(fresh);
        const order = (a, b) => (a.is_test - b.is_test) || pathRank(a.path) - pathRank(b.path) || a.path.localeCompare(b.path);
        fam.up.sort(order); fam.down.sort(order);
        if (fam.up.length) out.push(`overrides/implements: ${fam.up.slice(0, 6).map(m => `${m.qname} (${m.path}:${m.start_line})`).join(', ')}`);
        if (fam.down.length) out.push(`overridden by (${fam.down.length}): ${fam.down.slice(0, 12).map(m => `${m.qname} (${m.path}:${m.start_line})`).join(', ')}${fam.down.length > 12 ? ', …' : ''}`);
        const all = intel.inheritance(fresh.id, { max: 60 });
        const inh = all.inherit.filter(x => !x.is_test), ext = all.extend.filter(x => !x.is_test);
        if (inh.length) out.push(`inherited unchanged by (${inh.length}, they run this code): ${inh.slice(0, 10).map(x => x.qname).join(', ')}${inh.length > 10 ? ', …' : ''}`);
        if (ext.length) out.push(`extended by (${ext.length}, their own version uses this one): ${ext.slice(0, 10).map(x => x.qname).join(', ')}${ext.length > 10 ? ', …' : ''}`);
    }
    // what the body uses that is defined elsewhere, with signatures (read the listed targets rather
    // than searching for them); the bare callee list only when there is no card to show
    seen.add(fresh.id);
    const card = definitionsCard(intel, fresh.path, fresh.start_line, fresh.end_line, { seen, skipAncestorsOf: fresh.id, max: cardRows(Math.min(fresh.end_line - fresh.start_line + 1, max_lines)) });
    const callees = card.length ? [] : intel.callees(fresh.id).filter(c => c.dst_id != null);
    if (callees.length && !TYPE_KINDS.has(fresh.kind)) {
        const uniq = new Map();
        for (const c of callees) if (!uniq.has(c.dst_id)) uniq.set(c.dst_id, c);
        out.push(`calls (${uniq.size}): ${[...uniq.values()].slice(0, 12).map(c => `${c.dst_qname} (${c.dst_path}:${c.dst_line})`).join(', ')}${uniq.size > 12 ? ', …' : ''}`);
    }
    // same counting as find_references (overloads and the method family included)
    const refs = intel.references(fresh.id, { minConf: 0.4 });
    if (refs.total) {
        const top = [...refs.groups.values()].flat().slice(0, 4);
        out.push(`used by: ${plural(refs.total, 'reference')} in ${plural(refs.groups.size, 'file')} — e.g. ${top.map(t => `${t.src_qname ?? '(module)'} ${t.path}:${t.line}`).join(', ')}${refs.total > 4 ? ` … (${tn('find_references')} for all)` : ''}`);
    } else out.push(`used by: no bound references${VALUE_KINDS.has(fresh.kind) ? ' (field/attribute uses through untyped receivers are not all indexed — grep the name before concluding it is unused)' : ' (may be an entry point, framework-invoked, or called dynamically)'}.`);
    if (refs.unbound?.plausible.length) out.push(`also possibly used at: ${refs.unbound.plausible.slice(0, 3).map(r => `${r.path}:${r.line}`).join(', ')}${refs.unbound.plausible.length > 3 ? ', …' : ''} (unknown receiver type, file mentions ${typeList(refs.unbound.typeNames) || 'it'})`);
    const tests = fresh.is_test ? [] : testsUsing(intel, fresh.id);
    if (tests.length) out.push(`tested in: ${tests.slice(0, 3).map(t => `${t.qname} (${t.path}:${t.line})`).join(', ')}${tests.length > 3 ? ', …' : ''}`);
    if (include_code) {
        const lines = intel.fileLines(fresh.path);
        const cap = codeCap;
        out.push('');
        out.push(codeBlock(lines, fresh.start_line, fresh.end_line, { maxLines: cap }));
        if (span > cap) out.push(`(${span - cap} more lines — read ${fresh.path}:${fresh.start_line + cap}-${fresh.end_line} or ${tn('read_code')} on a member)`);
    }
    out.push(...factsBlock(intel, fresh.path, fresh.start_line, fresh.end_line, { seen, skip: new Set(['overrides']) }));
    if (card.length) out.push(...card);
    if (matches.length > 1) {
        out.push('');
        out.push(`${matches.length - 1} other definition${matches.length > 2 ? 's' : ''} named "${symbol}":`);
        for (const m of matches.slice(1, 8)) out.push(`  ${symHeader(m)}`);
    }
    return out.join('\n');
}

const REST_CHARS = 8000, REST_CHARS_PER_USE = 40;

/**
 * The uses past `limit`, so that a long list is cut in detail and never in extent: an agent handed
 * "… 663 more" rarely asks for them, and works on from a list it takes for whole. As much as fits
 * in about 2,000 tokens (more when the caller raised `limit`: that says how much it means to
 * read): each file with the lines of its uses; or each file with how many it holds; or, for a name
 * used all over the repository, each directory with how many. A line bound with less than exact
 * confidence carries a `?`.
 */
function restOfReferences(rest, n, limit) {
    if (!n) return [];
    const budget = Math.max(REST_CHARS, limit * REST_CHARS_PER_USE);
    const how = 'for their code raise limit, or filter with kind / path / include_tests=false';
    const fits = (rows) => rows.reduce((len, r) => len + r.length + 1, 0) <= budget;
    const files = [...rest].map(([file, rows]) => ({ file, rows, tag: rows[0].is_test ? '  (test)' : '' }));
    const lines = files.map(f => `  ${f.file}:${[...new Set(f.rows.map(r => `${r.line}${r.confidence === 'exact' ? '' : '?'}`))].join(',')}${f.tag}`);
    if (fits(lines)) {
        const unsure = files.some(f => f.rows.some(r => r.confidence !== 'exact'));
        return [`… ${n} more, as file:lines (${how}${unsure ? '; `?` marks a use bound with less than exact confidence' : ''}):`, ...lines];
    }
    const counts = files.map(f => `  ${f.file}  ×${f.rows.length}${f.tag}`);
    if (fits(counts)) return [`… ${n} more in ${plural(files.length, 'file')}, as the number in each (${how}):`, ...counts];
    // two directories below the longest one all the files share (a path given is shared by all of them), and a file right in that one by itself:
    // each is narrower than the list, so passing one as path always shortens it
    const folders = files.map(f => f.file.split('/').slice(0, -1));
    let shared = folders[0] ?? [];
    for (const d of folders) { let i = 0; while (i < shared.length && i < d.length && shared[i] === d[i]) i++; shared = shared.slice(0, i); }
    const root = shared.length ? `${shared.join('/')}/` : '';
    const dirs = new Map();
    for (const f of files) {
        const below = f.file.slice(root.length).split('/').slice(0, -1);
        const dir = below.length ? `${root}${below.slice(0, 2).join('/')}/` : f.file;
        const d = dirs.get(dir) ?? dirs.set(dir, { uses: 0, files: 0 }).get(dir);
        d.uses += f.rows.length; d.files++;
    }
    const top = [...dirs].sort((x, y) => y[1].uses - x[1].uses);
    const out = [`… ${n} more in ${plural(files.length, 'file')}, too many to list: the number under each directory (pass one as path to list its uses; ${how}):`];
    for (const [dir, d] of top.slice(0, 40)) out.push(`  ${dir}  ×${d.uses}${d.files > 1 ? ` in ${d.files} files` : ''}`);
    if (top.length > 40) out.push(`  … ${plural(top.length - 40, 'more path')} with ${top.slice(40).reduce((s, [, d]) => s + d.uses, 0)}`);
    return out;
}

async function toolReferences(intel, args, again = false) {
    const { symbol, kind = 'all', include_tests = true, limit = 80, path: p = null } = args;
    const matches = pickSymbol(intel, symbol);
    // a Prisma model is no indexed symbol: its uses are the client's calls (unless a definition has its exact name)
    if (!matches.some(m => m.name === symbol)) {
        const pm = prismaModelsNamed(intel, symbol).filter(m => m.name === symbol || !matches.length);
        if (pm.length) return pm.map(m => modelText(m, { max: limit })).join('\n\n');
    }
    if (!matches.length) return notFound(intel, symbol, matches);
    const s = matches[0];
    const all = intel.references(s.id, { kinds: kind && kind !== 'all' ? [kind] : null, includeTests: include_tests });
    const inPath = pathFilter(p);
    // the project's own code first, then its tests, then examples and documentation snippets: what is
    // shown in full when the list is long is what a change has to get right
    const order = ([file, rows]) => (pathRank(file) ? 2 : rows[0].is_test ? 1 : 0);
    const kept = (p ? [...all.groups].filter(([f]) => inPath(f)) : [...all.groups]).map((g, i) => [order(g), i, g]);
    const groups = new Map(kept.sort((x, y) => x[0] - y[0] || x[1] - y[1]).map(([, , g]) => g));
    const res = { ...all, groups, total: p ? [...groups.values()].reduce((n, rows) => n + rows.length, 0) : all.total };
    const files = [...res.groups.keys()];
    // a file edited since the index read it is read again, and the answer is worked out again from what was read: the lines
    // above were the old file's, and the code printed under them is the new one's
    if ((await intel.revalidate(files)).length && !again) return toolReferences(intel, args, true);
    const counts = {};
    for (const rows of res.groups.values()) for (const r of rows) counts[r.confidence] = (counts[r.confidence] ?? 0) + 1;
    const cstr = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
    const scope = p ? ` under ${p}${all.total !== res.total ? ` (of ${all.total})` : ''}` : '';
    const out = [`References to ${s.qname} (${s.kind}) ${loc(s)} — ${res.total} in ${plural(files.length, 'file')}${scope}${cstr ? ` (${cstr})` : ''}`];
    if (matches.length > 1) out.push(`note: "${symbol}" matches ${matches.length} definitions; showing ${shownAs(s, matches)}. Others (pass one as symbol): ${otherDefinitions(intel, matches)}.`);
    let shown = 0;
    const rest = new Map(); // file → the uses past `limit`
    for (const [file, rows] of res.groups) {
        const head = rows.slice(0, Math.max(0, limit - shown));
        if (head.length < rows.length) rest.set(file, rows.slice(head.length));
        if (!head.length) continue;
        const lines = intel.fileLines(file);
        out.push(file + (rows[0].is_test ? '  (test)' : ''));
        for (const r of head) {
            // an `implements`/`extends` clause may sit lines below the declaration it belongs to
            const decl = r.kind === 'inherit' && r.src_line && r.src_line !== r.line ? ` (${r.src_kind} at line ${r.src_line})` : '';
            // the enclosing definition with the line it is declared at (the one that holds this use: of
            // overloads, the implementation), so "which function calls it, and where is it" is one answer
            const at = !decl && r.src_qname && r.src_line && r.src_line !== r.line ? `:${r.src_line}` : '';
            const src = r.src_qname ? `in ${r.src_qname}${at}${decl}` : 'module level';
            const via = r.via ? ` via ${r.via}` : '';
            const conf = r.confidence === 'exact' ? '' : ` [${r.confidence}${r.ncand > 1 ? `, ${r.ncand} candidates` : ''}]`;
            out.push(`  ${String(r.line).padStart(5)}  ${r.kind.padEnd(9)} ${src}${via}${conf}  │ ${clip((lines?.[r.line - 1] ?? '').trim(), 120)}`);
            shown++;
        }
    }
    out.push(...restOfReferences(rest, res.total - shown, limit));
    out.push(...dispatchNote(intel, s, res, p ? all : null, { includeTests: include_tests }));
    if (TYPE_KINDS.has(s.kind) && (!kind || kind === 'all' || kind === 'inherit')) out.push(...indirectNote(intel, s, { includeTests: include_tests, inPath, p }));
    const allKinds = !res.total && !all.total && kind && kind !== 'all' ? intel.references(s.id, { includeTests: include_tests }).total : 0;
    if (!res.total && all.total) {
        // the path filter, not the index, left nothing: say where the references are
        const where = [...all.groups.keys()].slice(0, 4);
        out.push(`None of the ${plural(all.total, 'reference')} is in a file under "${p}"${p === s.path ? ' (the file that declares it)' : ''}: path keeps the files that USE the symbol. They are in ${where.join(', ')}${all.groups.size > where.length ? ` and ${all.groups.size - where.length} more files` : ''} — call again without path.`);
    } else if (allKinds) out.push(`No references of kind "${kind}"; ${plural(allKinds, 'reference')} of other kinds exist (use kind: "all").`);
    else if (!res.total) out.push(...await unreadNote(intel, s, { includeTests: include_tests }));
    const filteredOut = !res.total && all.total; // the path filter left nothing: the notes below would be about other files
    const elsewhere = filteredOut ? [] : elsewhereNote(intel, res, s);
    out.push(...elsewhere);
    if (!filteredOut) out.push(...unboundNote(res.unbound, s));
    if (!filteredOut && res.total && !CALLABLE_KINDS.has(s.kind)) out.push(...unreadNamedNote(intel, s, all, { includeTests: include_tests }));
    const gaps = parseGaps(intel, s);
    if (CALLABLE_KINDS.has(s.kind) && (!kind || kind === 'all' || kind === 'call') && all.total && !res.unbound?.total) {
        const outside = intel.outsideNamed(s, all, { includeTests: include_tests });
        out.push(completeNote(s.name, { gaps: gaps.length, includeTests: include_tests, elsewhere: elsewhere.length > 0, outside: outside.n, near: outside.near }));
    }
    if (!filteredOut && (!kind || kind === 'all' || kind === 'call')) out.push(...await textOnlyNote(intel, s, { includeTests: include_tests }));
    out.push(...await signatureNote(intel, s));
    out.push(...parseGapNote(gaps, s));
    out.push(...stringMentionNote(intel, s));
    out.push(...injectionNote(intel, s));
    const model = modelOf(intel, s.id);
    if (model) out.push(modelText(model, { max: 12, header: false }));
    return out.join('\n');
}

/** An ORM model: its table, the migrations that touch it and, for Prisma, the client's calls. */
function modelText(m, { max = 30, header = true } = {}) {
    const table = `${m.schema ? `${m.schema}.` : ''}${m.table}`;
    const out = [header
        ? `${m.orm} model ${m.name} (${m.file}:${m.line}) — table ${table}${m.defaultName ? ' (TypeORM\'s default name)' : ''}${m.proxyName ? ` (proxy of ${m.proxyName})` : ''}`
        : `ORM (${m.orm}): table ${table}${m.defaultName ? ' (TypeORM\'s default name)' : ''}${m.proxyName ? ` (proxy of ${m.proxyName})` : ''}.`];
    if (m.orm === 'Prisma') {
        const files = new Set(m.calls.map(c => c.file));
        out.push(`Client calls (${m.calls.length} in ${plural(files.size, 'file')}; \`<client>.${m.name[0].toLowerCase() + m.name.slice(1)}.<operation>(…)\`, typed only by the generated client):`);
        for (const c of m.calls.slice(0, max)) out.push(`  ${c.file}:${c.line}  ${c.op}${c.owner ? `  in ${c.owner}` : ''}`);
        if (m.calls.length > max) out.push(`  … ${m.calls.length - max} more`);
    }
    if (m.migrations.length) {
        out.push(`Migrations that touch it (${m.migrations.length} statements in ${plural(new Set(m.migrations.map(x => x.file)).size, 'file')}):`);
        for (const x of m.migrations.slice(-max)) out.push(`  ${x.file}:${x.line}  ${x.op}`);
        if (m.migrations.length > max) out.push(`  (the last ${max}; ${m.migrations.length - max} earlier)`);
    } else out.push('No migration in the repository names its table.');
    return out.join('\n');
}

function toolModels(intel, { filter = '' }) {
    const all = collectModels(intel);
    if (!all.length) return 'No ORM models recognised (Prisma, Django, SQLAlchemy/SQLModel, TypeORM).';
    const f = String(filter ?? '').trim().toLowerCase();
    const ms = f ? all.filter(m => m.name.toLowerCase().includes(f) || m.table.toLowerCase().includes(f)) : all;
    if (!ms.length) return `No model or table matches "${filter}" (${plural(all.length, 'model')}; \`models\` lists them all).`;
    if (ms.length <= 3) return ms.map(m => modelText(m)).join('\n\n');
    const out = [`${plural(ms.length, 'model')}${f ? ` matching "${filter}"` : ''}:`];
    for (const m of ms.slice(0, 200)) out.push(`  ${m.orm.padEnd(10)} ${m.name.padEnd(28)} table ${(m.schema ? `${m.schema}.` : '') + m.table}   ${m.file}:${m.line}   ${plural(m.migrations.length, 'migration statement')}${m.orm === 'Prisma' ? `, ${plural(m.calls.length, 'client call')}` : ''}`);
    if (ms.length > 200) out.push(`  … ${ms.length - 200} more (pass part of a name)`);
    return out.join('\n');
}

/** Dependency injection around a definition: what it provides and to whom, or, for a token or an injected type, its providers. */
function injectionNote(intel, s, max = 8) {
    const out = [];
    const into = (js) => js.map(j => `${j.owner?.qname ?? 'module level'}${j.param ? `.${j.param}` : ''} ${j.file}:${j.line}`);
    for (const p of providedBy(intel, s.id)) {
        const xs = into(p.into);
        const to = xs.length ? ` and injected into ${xs.slice(0, max).join(', ')}${xs.length > max ? ', …' : ''}` : ', injected nowhere in the indexed code';
        if (p.types) {
            // a bean that loses to another at some points (@Primary, a name) is said so, not "injected nowhere"
            const lost = p.into.length ? [] : collectInjection(intel).injections.filter(j => j.others?.some(o => o.target === p.target));
            const to2 = lost.length ? `, not chosen at ${into(lost).slice(0, max).join(', ')} (${lost[0].from[0]?.target?.name ?? '?'} is: ${lost[0].why.split(',')[0]})` : to;
            out.push(`Dependency injection: a Spring bean (${p.how}${p.how === '@Bean' ? '' : ` ${p.name}`}, ${p.file}:${p.line})${p.primary ? ', @Primary,' : ''}${to2}${p.exact ? '' : ' [type matched by its name]'}.`);
        }
        else out.push(`Dependency injection: provided as ${p.token} (${p.how}, ${p.file}:${p.line})${to}${p.exact ? '' : ' [token matched by its text]'}.`);
    }
    const t = tokenUses(intel, s.id);
    const spring = t.injections.some(j => j.framework === 'spring');
    const by = (p) => `${p.how} ${p.target?.qname ?? clip(p.targetText, 40)} (${p.file}:${p.line})`;
    if (spring) {
        const points = t.injections.slice(0, max).map(j => `${j.owner?.qname ?? '?'}.${j.param} ${j.file}:${j.line} ← ${j.from.length ? j.from.map(p => p.target?.name ?? p.targetText).join(' / ') : 'no bean in the indexed code'}${j.why && j.why !== 'by type' ? ` (${j.why})` : ''}`);
        out.push(`Dependency injection (Spring): ${plural(t.injections.length, 'injection point')} of type ${s.name}${t.providers.length ? `, filled by ${t.providers.slice(0, max).map(by).join(', ')}` : ', no bean of it in the indexed code (a library or auto-configured bean)'}: ${points.join('; ')}${t.injections.length > max ? '; …' : ''}.`);
    } else if (t.providers.length) out.push(`Dependency injection: ${s.name} is a token, provided by ${t.providers.slice(0, max).map(by).join(', ')}; ${plural(t.injections.length, 'injection point')}.`);
    return out;
}

function toolInject(intel, { filter = '' }) {
    const { providers, injections } = collectInjection(intel);
    const f = String(filter ?? '').trim().toLowerCase();
    // rows: what is asked for (a NestJS token, a Spring type), with what provides it and where it is injected;
    // a Spring bean nobody injects (a controller, a configuration class) is counted, not listed
    const nest = providers.filter(p => !p.types);
    const keys = [...new Set([...nest, ...injections].map(x => x.key))];
    const named = (p) => (p.target?.qname ?? p.targetText).toLowerCase();
    const rows = keys.map(key => {
        const js = injections.filter(j => j.key === key);
        return { key, token: (nest.find(p => p.key === key) ?? js[0]).token, ps: [...new Set([...nest.filter(p => p.key === key), ...js.flatMap(j => j.from)])], js };
    }).filter(r => !f || r.token.toLowerCase().includes(f) || r.ps.some(p => named(p).includes(f)) || r.js.some(j => (j.owner?.qname ?? '').toLowerCase().includes(f)));
    const frameworks = [nest.length || injections.some(j => !j.framework) ? 'NestJS: provide/use… and @Inject' : null, providers.some(p => p.types) ? 'Spring: beans and their injection points' : null].filter(Boolean);
    if (!keys.length) return providers.length ? `${plural(providers.length, 'Spring bean')} and no injection point recognised.` : 'No dependency-injection providers or injection points recognised (NestJS, Spring).';
    if (!rows.length) return `Nothing matches "${filter}" (${plural(keys.length, 'injected type or token', 'injected types or tokens')} in the repository; \`inject\` lists them all).`;
    const out = [`${plural(rows.length, 'injected type or token', 'injected types or tokens')}${f ? ` matching "${filter}"` : ''} (${frameworks.join('; ')}):`];
    const where = (p) => p.target ? `${p.target.qname}  ${p.target.path}:${p.target.start_line}` : clip(p.targetText, 60);
    for (const r of rows.slice(0, 100)) {
        out.push(`  ${r.token}${r.ps.some(p => !p.exact) || r.js.some(j => !j.exact) ? '  [matched by its text]' : ''}`);
        for (const p of r.ps) out.push(`    provided  ${p.how.padEnd(11)} ${where(p)}${p.primary && p.types ? '  @Primary' : ''}${p.conditions?.length ? `  ${p.conditions.join(' ')}` : ''}${!p.types ? `   (${p.file}:${p.line})` : ''}`);
        if (!r.ps.length) out.push(`    provided  ${injectionSource(intel, r.key, r.js[0])}`);
        for (const j of r.js) out.push(`    injected  ${j.owner?.qname ?? 'module level'}${j.param ? `.${j.param}` : ''}${j.type ? `: ${clip(j.type, 40)}` : ''}   (${j.file}:${j.line})${j.why && (j.from.length !== 1 || j.why !== 'by type') ? `  ← ${j.from.length === 1 ? `${j.from[0].target?.name ?? j.from[0].targetText}, ` : ''}${j.why}` : ''}`);
    }
    if (rows.length > 100) out.push(`  … ${rows.length - 100} more (pass part of a name to narrow)`);
    const idle = providers.filter(p => p.types && !injections.some(j => j.from.includes(p)));
    if (idle.length && !f) out.push(`${plural(idle.length, 'Spring bean')} injected nowhere by type in the indexed code (controllers, configuration, beans used by the framework or a library): \`inject <name>\` shows one.`);
    return out.join('\n');
}

/** Where a token with no `provide:` comes from: a class provides itself; otherwise a library or dynamic module. */
function injectionSource(intel, key, j = null) {
    if (j?.framework === 'spring') return j.why.startsWith('@Qualifier') ? `no bean of this type named so in the indexed code (${j.why}): a library or auto-configured bean` : 'no bean of this type in the indexed code: a library or auto-configured bean, or one declared in XML';
    const id = key.startsWith('id:') ? Number(key.slice(3)) : null;
    const s = id != null ? intel.sym(id) : null;
    if (s && TYPE_KINDS.has(s.kind)) return `the class itself (a class is its own token when a module lists it)  ${loc(s)}`;
    return 'not in the indexed code (a library token such as REQUEST or CACHE_MANAGER, or a dynamic module)';
}

/** `path` argument → predicate on repository-relative paths (a directory prefix or one file). */
function pathFilter(p) {
    if (!p) return () => true;
    const dir = p.replace(/\/+$/, '') + '/';
    return (f) => f === p || f.startsWith(dir);
}

/** Types that extend or implement a type: direct, and indirect through one of those (named in `via`). */
function subtypeTree(intel, id, maxDepth = 8) {
    const q = `SELECT DISTINCT src.id, src.qname, src.kind, src.start_line, f.path, f.is_test FROM refs r JOIN symbols src ON src.id = r.src_id JOIN files f ON f.id = src.file_id WHERE r.dst_id = ? AND r.kind = 'inherit' ORDER BY f.is_test, f.path, src.start_line`;
    const direct = intel.store.all(q, id);
    const seen = new Set([id, ...direct.map(x => x.id)]);
    const indirect = [];
    let frontier = direct;
    for (let depth = 2; depth <= maxDepth && frontier.length; depth++) {
        const next = [];
        for (const parent of frontier) {
            for (const x of intel.store.all(q, parent.id)) {
                if (seen.has(x.id)) continue;
                seen.add(x.id);
                next.push(x);
                indirect.push({ ...x, via: parent.qname });
            }
        }
        frontier = next;
    }
    indirect.sort((a, b) => (a.is_test - b.is_test) || a.path.localeCompare(b.path) || a.start_line - b.start_line);
    return { direct, indirect };
}

/** For a type: what inherits it through its direct subtypes, so "every implementation" is one answer. */
function indirectNote(intel, s, { includeTests, inPath, p, max = 30 }) {
    const { direct, indirect } = subtypeTree(intel, s.id);
    if (!direct.length) return [];
    const shown = indirect.filter(x => (includeTests || !x.is_test) && inPath(x.path));
    if (!shown.length) {
        const where = [p && `under ${p}`, !includeTests && 'outside tests'].filter(Boolean).join(' ');
        return [indirect.length
            ? `No indirect subtypes ${where} (${indirect.length} elsewhere).`
            : `No indirect subtypes: nothing extends or implements the types that inherit ${s.name} directly.`];
    }
    return [`Indirect subtypes (${shown.length}) — inherit ${s.name} through the type after "via":`,
        ...shown.slice(0, max).map(x => `  ${x.path}:${x.start_line}  ${x.kind} ${x.qname}  via ${x.via}${x.is_test ? '  (test)' : ''}`),
        ...(shown.length > max ? [`  … ${shown.length - max} more`] : [])];
}

/** Stubs/spies/getattr naming a member by string: a rename must update them, the index cannot bind them. */
function stringMentionNote(intel, s, max = 8) {
    const sm = intel.stringMentions(s.id);
    if (!sm.length) return [];
    const nf = new Set(sm.map(m => m.path)).size;
    return [`Also named as a string in ${plural(nf, 'file')} that use${nf === 1 ? 's' : ''} this class (stubs, spies, getattr — not bound by the index; a rename must update them):`,
        ...sm.slice(0, max).map(m => `  ${m.path}:${m.line}  │ ${clip(m.text, 110)}`),
        ...(sm.length > max ? [`  … ${sm.length - max} more`] : [])];
}

/** Every module-level line of a file that uses a symbol (the index keeps up to 20 per file), or how many are left out. */
const MODULE_SITES_KEPT = 20;
function moduleSites(file, sites, max = 6) {
    const lines = [...new Set(sites)].sort((a, b) => a - b);
    const left = lines.length - max;
    return `${file}:${lines.slice(0, max).join(', :')}${left > 0 ? ` (${lines.length >= MODULE_SITES_KEPT ? 'at least ' : ''}+${left} more at module level)` : ''}`;
}

/** Calls with a receiver of unknown type that may reach a caller of the graph; `complete`: the symbol whose own callers are all listed. */
function deeperNote(deeper, complete, max = 6) {
    const total = deeper.reduce((n, x) => n + x.sites.length, 0), one = total === 1;
    const out = complete ? [`  Complete at the first level: every call to ${complete.name} the index binds is listed, and no same-name call with a receiver of unknown type could reach it.`] : [];
    out.push(`  Possibly missed further up: ${total} call${one ? '' : 's'} with ${one ? 'a receiver' : 'receivers'} of unknown type may reach ${deeper.length === 1 ? 'a caller' : 'callers'} above — check ${one ? 'it' : 'them'}:`);
    // one site of each caller before a second of any
    const sites = [];
    for (let i = 0; sites.length < Math.min(max, total); i++) for (const x of deeper) if (x.sites[i] && sites.length < max) sites.push([x.sites[i], x.s]);
    for (const [r, s] of sites) out.push(`    ${r.path}:${r.line}${r.recv ? `  (${r.recv}.${s.name})` : ''} → ${s.qname}`);
    if (total > max) out.push(`    … ${total - max} more`);
    return out;
}

async function toolCallGraph(intel, { symbol, direction = 'both', depth = 2, limit = 40, include_tests = true }) {
    const matches = pickSymbol(intel, symbol);
    if (!matches.length) return notFound(intel, symbol, matches);
    const s = matches[0];
    const out = [`Call graph of ${s.qname} (${s.kind}) ${loc(s)}`];
    if (direction === 'callers' || direction === 'both') {
        const kinds = ['call', 'new', 'value', 'decorator'];
        const isTestFile = (p) => Boolean(intel.store.get('SELECT is_test FROM files WHERE path = ?', p)?.is_test);
        // every direct caller of every node shown, so a function called from two places appears under
        // both; one reached again is marked instead of expanded twice
        const direct = (id) => {
            const { nodes, fileLevel, overflow } = intel.dependents([id], { depth: 1, maxNodes: 400, kinds });
            // more than 400 direct callers: the rest were counted, not listed, so the list is not complete
            if (overflow) overflowed += overflow;
            const callers = [...nodes].map(([k, info]) => ({ id: k, ...info, s: intel.sym(k) }))
                .filter(k => k.s && (include_tests || !k.s.is_test))
                .sort((a, b) => (a.s.is_test - b.s.is_test) || pathRank(a.s.path) - pathRank(b.s.path) || (b.conf - a.conf) || a.s.path.localeCompare(b.s.path) || a.s.start_line - b.s.start_line);
            const modules = [...fileLevel].filter(([f]) => include_tests || !isTestFile(f));
            return { callers, modules };
        };
        // levels first (breadth-first), so a function reachable at two depths is expanded at the
        // shallower one; then print every edge, a node's callers under its first appearance at its level
        let overflowed = 0;
        const level = new Map([[s.id, 0]]), kids = new Map();
        let frontier = [s.id];
        for (let d = 1; d <= depth && frontier.length; d++) {
            const next = [];
            for (const id of frontier) {
                const got = direct(id);
                kids.set(id, got);
                for (const k of got.callers) if (!level.has(k.id)) { level.set(k.id, d); next.push(k.id); }
            }
            frontier = next;
        }
        const lines = [];
        const expanded = new Set([s.id]);
        let count = 0, cut = false;
        const shownIds = new Set();
        const walk = (id, indent, d) => {
            const { callers, modules } = kids.get(id) ?? { callers: [], modules: [] };
            for (const k of callers) {
                if (count >= limit) { cut = true; return; }
                const ks = k.s, here = level.get(k.id) === d && !expanded.has(k.id);
                count++;
                shownIds.add(k.id);
                lines.push(`${'  '.repeat(indent)}← ${ks.qname}  ${loc(ks)}${ks.is_test ? '  (test)' : ''}${k.kind === 'override' ? '  (override)' : ''}${k.conf < 0.9 ? `  [${confWord(k.conf)}]` : ''}${here ? '' : '  (also listed elsewhere)'}`);
                if (here) { expanded.add(k.id); if (d < depth) walk(k.id, indent + 1, d + 1); }
            }
            // module-level code (scripts, describe blocks) calling this node, placed under it
            for (const [file, m] of modules) {
                if (count >= limit) { cut = true; return; }
                count++;
                shownIds.add(`module:${file}`);
                lines.push(`${'  '.repeat(indent)}← module level of ${moduleSites(file, m.sites)}${isTestFile(file) ? '  (test)' : ''}${m.conf < 0.9 ? `  [${confWord(m.conf)}]` : ''}`);
            }
        };
        // a recursive function is one of its own direct callers
        const recursive = Boolean(intel.store.get(`SELECT 1 AS x FROM refs WHERE src_id = ? AND dst_id = ? AND kind = 'call' LIMIT 1`, s.id, s.id));
        if (recursive) { lines.push(`  ← ${s.qname}  ${loc(s)}  (itself: recursive)`); count++; }
        walk(s.id, 1, 1);
        const distinct = level.size - 1 + (recursive ? 1 : 0) + new Set([...kids.values()].flatMap(g => g.modules.map(([f]) => f))).size;
        out.push(`callers (${cut ? `${shownIds.size + (recursive ? 1 : 0)} shown of ${distinct}` : distinct} distinct, depth ≤ ${depth}${include_tests ? '' : ', tests left out'}; indentation = one call level):`);
        out.push(...lines);
        if (!lines.length) out.push('  (no bound callers — entry point, framework-invoked, or dynamic dispatch)');
        if (cut) out.push(`  … more callers not shown (raise limit or lower depth)`);
        if (overflowed) out.push(`  … ${overflowed} more caller(s) past the first 400 of a function were counted, not listed: not complete`);
        const unbound = unboundNote(intel.unboundFor(s.id), s, 5);
        const gaps = parseGaps(intel, s);
        if (unbound.length) out.push(...unbound.map(l => '  ' + l));
        // the callers of a caller shown can be missed too: said of each, or the graph would call itself complete past the first level
        const deeper = [...expanded].filter(id => id !== s.id && level.get(id) < depth)
            .map(id => ({ s: intel.sym(id), sites: intel.unboundFor(id)?.plausible ?? [] })).filter(x => x.sites.length);
        if (deeper.length) out.push(...deeperNote(deeper, unbound.length > 0 || cut || overflowed > 0 ? null : s));
        else if (!unbound.length && !cut && !overflowed) out.push(`  Complete${gaps.length ? ' in the files the parser read' : ''}: every call the index binds is listed${depth > 1 ? ' at each level' : ''}, and no same-name call with a receiver of unknown type could reach ${s.name}${depth > 1 && level.size > 1 ? ' or a caller expanded above' : ''}.`);
        out.push(...parseGapNote(gaps, s).map(l => '  ' + l));
    }
    if (direction === 'callees' || direction === 'both') {
        out.push('callees:');
        let count = 0, left = 0;
        const seen = new Set([s.id]);
        const walk = (id, indent, d) => {
            const uniq = new Map();
            for (const c of intel.callees(id)) if (c.dst_id != null && !uniq.has(c.dst_id)) uniq.set(c.dst_id, c);
            for (const c of uniq.values()) {
                if (count >= limit) { left++; continue; }
                count++;
                const again = seen.has(c.dst_id);
                seen.add(c.dst_id);
                out.push(`${'  '.repeat(indent)}→ ${c.dst_qname}  ${c.dst_path}:${c.dst_line}${c.conf < 0.9 ? `  [${confWord(c.conf)}]` : ''}${again ? '  (seen)' : ''}`);
                if (!again && d < depth) walk(c.dst_id, indent + 1, d + 1);
            }
        };
        walk(s.id, 1, 1);
        if (count === 0) out.push('  (calls nothing inside this repository)');
        if (left) out.push(`  … at least ${plural(left, 'more callee')} not shown (raise limit or lower depth)`);
        const external = intel.callees(s.id).filter(c => c.dst_id == null).map(c => (c.recv ? `${c.recv}.` : '') + c.name);
        if (external.length) out.push(`  external/unbound: ${[...new Set(external)].slice(0, 12).join(', ')}${external.length > 12 ? ', …' : ''}`);
    }
    if (matches.length > 1) out.push(`note: "${symbol}" matches ${matches.length} definitions; showing ${shownAs(s, matches)}. Others (pass one as symbol): ${otherDefinitions(intel, matches)}.`);
    return out.join('\n');
}

/** How many changed definitions change_impact looks for unseen uses of. */
export const BLIND_LOOKED = 60;

async function toolImpact(intel, { symbols = [], files = [], diff = false, depth = 3 }) {
    const seeds = new Set();
    const labels = [];
    const seedFiles = new Set(files);
    if (diff) {
        const d = intel.diffSeeds();
        if (d.error) return `Could not read the git diff: ${d.error}`;
        for (const id of d.seeds) seeds.add(id);
        for (const f of d.files) seedFiles.add(f);
        labels.push(`uncommitted diff (${plural(d.files.length, 'file')}, ${plural(d.seeds.length, 'changed symbol')})`);
    }
    for (const t of symbols) {
        const m = pickSymbol(intel, t);
        if (!m.length) { labels.push(`"${t}" (not found)`); continue; }
        seeds.add(m[0].id);
        seedFiles.add(m[0].path);
        labels.push(`${m[0].qname}`);
    }
    for (const f of files) {
        const rows = intel.store.all(`SELECT s.id FROM symbols s JOIN files fl ON fl.id = s.file_id WHERE fl.path = ? AND (s.parent_id IS NULL OR s.kind IN ('method','function'))`, f.replace(/^\.\//, ''));
        for (const r of rows) seeds.add(r.id);
        labels.push(rows.length ? f : `${f} (not in the index, or without definitions)`);
    }
    const missing = files.filter(f => !intel.store.get('SELECT 1 FROM files WHERE path = ?', f.replace(/^\.\//, '')));
    // what the diff takes away is no longer in the index: whether something still uses it is what check_changes finds
    const gone = diff ? await checkChanges(intel, { tests: false }) : null;
    const goneText = [...(gone?.removed ?? []).map(m => `    ${m.qname} (${m.path})${m.unexported ? ', no longer exported' : ''}: ${plural(m.total + m.imports.length, 'use')} left, the first at ${[...m.uses, ...m.imports].slice(0, 3).map(u => `${u.path}:${u.line}`).join(', ')}`),
        ...(gone?.imports ?? []).map(m => `    ${m.path}: ${plural(m.total, 'import')} left, the first at ${m.sites.slice(0, 3).map(u => `${u.path}:${u.line}`).join(', ')}`)];
    if (goneText.length) goneText.splice(0, goneText.length, `taken away by the diff and still used (${tn('check_changes')} lists it all):`, ...goneText.slice(0, 12), ...(goneText.length > 12 ? [`    … ${goneText.length - 12} more`] : []));
    if (!seeds.size) {
        if (goneText.length) return [`Impact of changing ${labels.join(', ')}`, ...goneText].join('\n');
        return missing.length ? `Not in the index: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''} (no such file here, or not one it reads).` : diff && gone?.files ? 'The uncommitted changes touch no definition, and nothing they take away is still used.' : 'Nothing to analyse: pass symbols, files, or diff:true (with uncommitted changes).';
    }
    const { nodes, fileLevel, truncated, overflow } = intel.dependents([...seeds], { depth, maxNodes: 400 });
    const direct = [], overrides = [], transitive = new Map();
    const tests = new Map();
    const affectedFiles = new Set();
    const addTest = (file, what) => { const a = tests.get(file) ?? tests.set(file, []).get(file); if (!a.includes(what)) a.push(what); };
    for (const [id, info] of nodes) {
        const s = intel.sym(id);
        if (!s) continue;
        affectedFiles.add(s.path);
        if (s.is_test) { addTest(s.path, s.name); continue; }
        if (info.kind === 'override') overrides.push({ s, info });
        else if (info.depth === 1) direct.push({ s, info });
        else (transitive.get(info.depth) ?? transitive.set(info.depth, []).get(info.depth)).push({ s, info });
    }
    const moduleUses = [];
    for (const [file, info] of fileLevel) {
        const isTest = intel.store.get('SELECT is_test FROM files WHERE path = ?', file)?.is_test;
        if (isTest) addTest(file, '(test code at module level / describe blocks)');
        else moduleUses.push([file, info]);
    }
    moduleUses.sort((a, b) => pathRank(a[0]) - pathRank(b[0]) || a[0].localeCompare(b[0]));
    overrides.sort((a, b) => pathRank(a.s.path) - pathRank(b.s.path) || a.s.path.localeCompare(b.s.path));
    // subclasses that inherit a changed member without redeclaring it run the changed code too
    const inheritors = new Map();
    for (const id of seeds) { const h = intel.inheritance(id); for (const x of [...h.inherit, ...h.extend]) inheritors.set(x.id, x); }
    for (const t of intel.conventionTests([...seedFiles])) if (!tests.has(t)) tests.set(t, ['(by naming convention)']);
    for (const t of intel.conventionTests([...new Set([...inheritors.values()].map(x => x.path))])) if (!tests.has(t)) tests.set(t, ['(tests a subclass that inherits it)']);
    for (const x of inheritors.values()) if (x.is_test) { addTest(x.path, x.name); inheritors.delete(x.id); }

    const out = [`Impact of changing ${labels.join(', ')}`];
    const seedSyms = [...seeds].map(id => intel.sym(id)).filter(Boolean);
    const exported = seedSyms.filter(s => s.exported && !s.is_test);
    if (exported.length) out.push(`public surface: ${exported.slice(0, 8).map(s => s.qname).join(', ')}${exported.length > 8 ? ', …' : ''} ${exported.length === 1 ? 'is' : 'are'} exported`);

    // 1. what has to change with a signature change: direct call sites and overrides
    const siteCount = direct.reduce((n, x) => n + Math.max(1, x.info.sites?.length ?? 0), 0);
    const examples = direct.filter(x => pathRank(x.s.path)).length;
    const atModule = moduleUses.filter(([, info]) => info.depth === 1), moduleCount = atModule.reduce((n, [, info]) => n + Math.max(1, info.sites?.length ?? 0), 0);
    out.push(...goneText);
    out.push(`direct uses (update these if the signature or contract changes): ${plural(siteCount + moduleCount, 'site')}${direct.length || !moduleCount ? ` in ${plural(direct.length, 'function')}` : ''}${moduleCount ? `${direct.length ? ' and' : ''} at module level in ${plural(atModule.length, 'file')}` : ''}${examples ? ` (${examples} in examples/docs)` : ''}${truncated ? `; ${overflow} more dependents beyond the analysis limit (examples/docs first to be cut)` : ''}`);
    direct.sort((a, b) => pathRank(a.s.path) - pathRank(b.s.path) || b.info.conf - a.info.conf || a.s.path.localeCompare(b.s.path));
    let shown = 0;
    for (const { s, info } of direct) {
        if (shown >= 30) break;
        const sites = info.sites?.length ? info.sites : [{ path: s.path, line: s.start_line }];
        for (const site of sites.slice(0, 3)) {
            if (shown >= 30) break;
            out.push(`    ${site.path}:${site.line}  in ${s.qname}${info.conf < 0.9 ? `  [${confWord(info.conf)}]` : ''}`);
            shown++;
        }
    }
    if (siteCount > shown) out.push(`    … ${siteCount - shown} more (${tn('find_references')} on the symbol lists them all)`);
    for (const [file, info] of moduleUses.slice(0, 8)) out.push(`    ${moduleSites(file, info.sites)}  (module level)${info.conf < 0.9 ? `  [${confWord(info.conf)}]` : ''}`);
    if (moduleUses.length > 8) out.push(`    … ${moduleUses.length - 8} more files with module-level uses`);
    if (overrides.length) {
        out.push(`overrides / implementations (keep them in line with the change): ${overrides.length}`);
        for (const { s } of overrides.slice(0, 15)) out.push(`    ${s.qname}  ${loc(s)}`);
        if (overrides.length > 15) out.push(`    … ${overrides.length - 15} more`);
    }
    if (inheritors.size) {
        out.push(`inherited or extended by (these subclasses run the changed code too): ${inheritors.size}`);
        for (const x of [...inheritors.values()].slice(0, 15)) out.push(`    ${x.qname}  ${loc(x)}`);
        if (inheritors.size > 15) out.push(`    … ${inheritors.size - 15} more`);
    }
    // 2. what is affected further away
    const transTotal = [...transitive.values()].reduce((n, a) => n + a.length, 0);
    if (transTotal) {
        out.push(`transitively affected (callers of callers): ${transTotal} symbols${truncated ? ' — truncated, narrow the change set for the full list' : ''}`);
        for (const d of [...transitive.keys()].sort()) {
            const arr = transitive.get(d).sort((a, b) => b.info.conf - a.info.conf);
            out.push(`  distance ${d} (${arr.length}):`);
            for (const { s, info } of arr.slice(0, 12)) out.push(`    ${s.qname}  ${loc(s)}${info.conf < 0.9 ? `  [${confWord(info.conf)}]` : ''}`);
            if (arr.length > 12) {
                const byFile = new Map();
                for (const { s } of arr.slice(12)) byFile.set(s.path, (byFile.get(s.path) ?? 0) + 1);
                out.push(`    … ${arr.length - 12} more in ${[...byFile].slice(0, 6).map(([f, n]) => `${f} (${n})`).join(', ')}${byFile.size > 6 ? ', …' : ''}`);
            }
        }
    }
    // 3. tests
    if (tests.size) {
        out.push(`tests to run (${tests.size} file${tests.size === 1 ? '' : 's'}):`);
        for (const [f, names] of [...tests].slice(0, 15)) out.push(`    ${f}: ${names.slice(0, 6).join(', ')}${names.length > 6 ? ', …' : ''}`);
        if (tests.size > 15) out.push(`    … ${tests.size - 15} more test files`);
    } else out.push('tests: none found that reference the changed code (consider adding one).');
    // 4. what the index cannot see
    const blind = [];
    for (const s of seedSyms.slice(0, BLIND_LOOKED)) {
        if (s.kind === 'field' || s.kind === 'property') blind.push(`${s.qname}: field/attribute uses are only partly indexed (untyped receivers) — grep "${s.name}"`);
        const u = intel.unboundFor(s.id);
        if (u.plausible.length) blind.push(`${s.qname}: ${u.plausible.length} same-name call site${u.plausible.length === 1 ? '' : 's'} with unknown receiver type in files that mention ${u.typeNames.length ? u.typeNames.join('/') : 'it'} — ${u.plausible.slice(0, 4).map(r => `${r.path}:${r.line}`).join(', ')}${u.plausible.length > 4 ? ', …' : ''}`);
        const sm = intel.stringMentions(s.id);
        if (sm.length) blind.push(`${s.qname}: named as a string (stub/spy/getattr) at ${sm.slice(0, 4).map(m => `${m.path}:${m.line}`).join(', ')}${sm.length > 4 ? `, … ${sm.length - 4} more` : ''}`);
    }
    if (blind.length) { out.push('not visible to the index (check by hand):'); for (const b of blind.slice(0, 20)) out.push(`    ${b}`); if (blind.length > 20) out.push(`    … ${blind.length - 20} more (ask about fewer symbols at a time)`); }
    if (seedSyms.length > BLIND_LOOKED) out.push(`what the index cannot see was looked for in the first ${BLIND_LOOKED} of the ${seedSyms.length} definitions, not in the rest`);
    const co = intel.coChange([...seedFiles]);
    if (co.length) out.push(`often changed together (git): ${co.map(c => `${c.file} (${c.together}/${c.of})`).join(', ')}`);
    // functions the history changed with these ones, wherever they are: a ranking of where else to look, not a finding
    const coSyms = intel.coChangedSymbols(seedSyms.map(s => s.id));
    if (coSyms.length) out.push(`past commits also changed, with ${seedSyms.length === 1 ? 'it' : 'these'} (likeliest first; a place to look, not a rule): ${coSyms.map(c => `${c.qname} ${c.path}:${c.start_line} (${c.together} of its ${plural(c.commits, 'commit')})`).join(', ')}`);
    const total = direct.length + overrides.length + inheritors.size + transTotal + moduleUses.length;
    const risk = impactRisk({ total, files: affectedFiles.size, blind: blind.length, exported: exported.length }).text;
    out.push(`risk: ${risk} (${direct.length + atModule.length} direct, ${overrides.length} overrides, ${inheritors.size ? `${inheritors.size} inheriting subclasses, ` : ""}${transTotal} transitive, ${tests.size} test files)`);
    return out.join('\n');
}

async function toolCheck(intel, { files = null, base = 'HEAD', by_name: byName = false }) {
    return formatCheck(await checkChanges(intel, { base, files: files?.length ? files : null, byName }), { base, files });
}

async function toolRename(intel, { symbol, new_name: newName, apply = false, min_confidence: min = 'exact' }) {
    if (!symbol || !newName) return 'rename_symbol needs `symbol` and `new_name`.';
    // a server started read-only lists the edits whatever it is asked; and only `true` asks for them
    // to be written (the string "false" a careless client sends is not a yes)
    const r = await renameSymbol(intel, { symbol: String(symbol), newName: String(newName), apply: apply === true && writes(), minConf: min === 'high' ? 0.7 : 0.9 });
    if (r.error) return r.error;
    const out = [];
    const what = `${r.sym.qname} → ${r.newName}`;
    const taken = r.conflicts.filter(c => !c.why), reasons = r.conflicts.filter(c => c.why);
    const needed = `${plural(r.edits.length, 'edit')} in ${plural(r.files, 'file')} would be needed:`;
    const quote = (x) => (/^[\w.:/@-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`);
    const command = `\`graph-indexer rename ${quote(String(symbol))} ${quote(r.newName)} --write\``;
    const toWrite = !writes() ? (viaCli() ? 'the MCP server that answers for this repository was started read-only, so nothing was written; stop it, or run this with GRAPH_INDEXER_RESIDENT=0 to write from this process' : `this server is read-only${apply ? ', so nothing was written' : ''}`)
        : viaCli() ? `${command} writes them`
            : 'call rename_symbol again with apply: true to write them';
    if (r.conflicts.length) out.push(`Not renamed: ${[taken.length ? `${r.newName} is already taken where ${r.sym.qname} lives or is used (${taken.slice(0, 4).map(c => `${c.qname}, ${c.path}:${c.line}`).join('; ')})` : '', ...reasons.slice(0, 4).map(c => c.why)].filter(Boolean).join('; ')}. ${needed}`);
    else if (r.notWritten) out.push(`Not written: ${r.notWritten}. Nothing was changed; ${needed}`);
    else out.push(r.applied ? `Renamed ${what}: ${plural(r.edits.length, 'edit')} written in ${plural(r.written, 'file')}.` : `Rename ${what}: ${plural(r.edits.length, 'edit')} in ${plural(r.files, 'file')}, not written (${toWrite}).`);
    const together = r.family.filter(f => f.how !== 'the definition');
    if (together.length) out.push(`renamed with it, so overrides keep matching: ${together.slice(0, 8).map(f => `${f.qname} (${f.path}:${f.line}, ${f.how})`).join(', ')}${together.length > 8 ? `, … ${together.length - 8} more` : ''}`);
    const byFile = new Map();
    for (const e of r.edits) (byFile.get(e.path) ?? byFile.set(e.path, []).get(e.path)).push(e);
    let shown = 0;
    for (const [p, es] of byFile) {
        if (shown >= 40) { out.push(`… ${r.edits.length - shown} more edits in ${byFile.size - [...byFile.keys()].indexOf(p)} more files`); break; }
        out.push(`${p} (${es.length})`);
        for (const e of es.slice(0, 6)) { out.push(`  ${e.line}  ${e.what}  │ ${clip(e.after, 110)}`); shown++; }
        if (es.length > 6) { out.push(`  … ${es.length - 6} more on lines ${es.slice(6, 14).map(e => e.line).join(', ')}${es.length > 14 ? ', …' : ''}`); shown += es.length - 6; }
    }
    const left = [];
    for (const s of r.skipped.slice(0, 10)) left.push(`  ${s.path}:${s.line}  ${s.why}${s.text ? `  │ ${clip(s.text, 100)}` : ''}`);
    if (r.skipped.length > 10) left.push(`  … ${r.skipped.length - 10} more references bound less surely`);
    if (r.unbound.plausible.length) left.push(`  ${plural(r.unbound.plausible.length, 'call')} of that name on a receiver whose type the index does not know, in files that use ${r.unbound.typeNames.slice(0, 3).join(', ') || 'its module'}: ${r.unbound.plausible.slice(0, 8).map(u => `${u.path}:${u.line}`).join(', ')}${r.unbound.plausible.length > 8 ? ', …' : ''}`);
    for (const s of r.strings.slice(0, 6)) left.push(`  ${s.path}:${s.line}  names it in a string  │ ${clip(s.text, 100)}`);
    for (const u of r.unreadable.slice(0, 6)) left.push(`  ${u.path}:${u.line}  the name occurs in code the parser could not read`);
    for (const m of r.mentions.slice(0, 12)) left.push(`  ${m.path}:${m.line}  the name, where the index binds nothing (a value, a namespace or method reference?)  │ ${clip(m.text, 100)}`);
    if (r.mentions.length > 12) left.push(`  … ${r.mentions.length - 12} more such mentions`);
    if (r.mentionsCut) left.push(`  the name was looked for in the first 400 of the ${r.mentionsCut} files that use the definition, not the rest`);
    // calls of the name the index could not bind, beyond those listed above: how many, so that the list does not read as all of them
    if (r.unbound.other) left.push(`  ${plural(r.unbound.other, 'more call')} of that name on a receiver whose type the index does not know, in files that do not name ${r.sym.owner ?? 'its type'}`);
    if (left.length) out.push(`not edited — check these by hand:`, ...left);
    else out.push('Every use of the name the index or the text shows in the files that use it was bound and is in the edits.');
    if (r.bare.total) out.push(`${plural(r.bare.total, 'line')} of those files hold${r.bare.total === 1 ? 's' : ''} the word ${r.old} on its own, read as a variable of that name and left alone: ${r.bare.first.join(', ')}${r.bare.total > 3 ? ', …' : ''}`);
    if (r.byShape) out.push(`An object literal passed where ${r.sym.owner ?? 'the type'} is expected, without naming it, is not seen here: the type checker finds those.`);
    if (r.applied) out.push(`Next: ${tn('check_changes')} verifies the result.`);
    return out.join('\n');
}

/** The reply of `check_changes` for a report of query/check.mjs (also what bench/eval-check.mjs measures). */
export function formatCheck(r, { base = 'HEAD', files = null } = {}) {
    if (r.error) return r.error;
    if (!r.files) return `No changed source files against ${base}${files?.length ? ` under ${files.join(', ')}` : ''}.`;
    const out = [`Checked ${plural(r.files, 'changed file')} against ${base}.`];
    let problems = 0;
    if (r.syntax.length) {
        problems += r.syntax.length;
        out.push(`✗ syntax errors introduced (${r.syntax.length}):`);
        for (const e of r.syntax.slice(0, 8)) out.push(`    ${e.path}:${e.line}${e.missing ? ` (missing ${e.missing})` : ''}  │ ${clip(e.text, 120)}`);
    }
    for (const a of r.arity) {
        problems += a.sites.length;
        out.push(a.newCall
            ? `✗ call does not fit ${a.target} (${a.path}; takes ${a.is} argument${a.is === '1' ? '' : 's'}):`
            : a.keyword
                ? `✗ ${a.sites.length} of ${a.total} call site${a.total === 1 ? '' : 's'} pass${a.sites.length === 1 ? 'es' : ''} a keyword ${a.target} (${a.path}) no longer takes:`
                : `✗ ${a.sites.length} of ${a.total} call site${a.total === 1 ? '' : 's'} no longer fit${a.sites.length === 1 ? 's' : ''} ${a.target} (${a.path}; now takes ${a.is}, was ${a.was}):`);
        for (const x of a.sites.slice(0, 10)) out.push(`    ${x.path}:${x.line}${x.src_qname ? `  in ${x.src_qname}` : ''}  passes ${x.keyword ? `${x.keyword}=` : `${x.argc.n}${x.argc.open ? '+' : ''}`}  │ ${clip(x.text ?? '', 110)}`);
        if (a.sites.length > 10) out.push(`    … ${a.sites.length - 10} more`);
    }
    for (const m of r.imports ?? []) {
        problems += m.total;
        out.push(`✗ ${m.path} was ${m.movedTo ? `moved to ${m.movedTo}` : 'deleted'} but is still imported by its old path (${m.total}):`);
        for (const x of m.sites) out.push(`    ${x.path}:${x.line}  │ ${clip(x.text || x.source, 110)}`);
        if (m.total > m.sites.length) out.push(`    … ${m.total - m.sites.length} more`);
    }
    for (const m of r.removed) {
        problems += m.total + m.imports.length;
        if (m.unexported) out.push(`✗ ${m.qname} of ${m.path} is no longer exported but still ${m.imports.every(i => i.used) ? 'used' : 'imported'}:`);
        else out.push(`✗ ${m.qname} (${m.kind}, ${m.path}) was removed or renamed but is still used (${m.total}${m.imports.length ? ` + ${plural(m.imports.length, 'import')}` : ''}):`);
        for (const u of m.uses) out.push(`    ${u.path}:${u.line}${u.src_qname ? `  in ${u.src_qname}` : ''}${u.recv ? `  (${u.recv}.${m.qname.split('.').pop()})` : ''}`);
        if (m.total > m.uses.length) out.push(`    … ${m.total - m.uses.length} more`);
        for (const i of m.imports.slice(0, 6)) out.push(`    ${i.used ? 'used' : 'imported'} at ${i.path}:${i.line}`);
    }
    for (const m of (r.maybeRemoved ?? []).slice(0, 4)) {
        out.push(`• ${m.qname} (${m.path}) was removed or renamed; ${plural(m.total, 'call')} of that name on a receiver whose type the index does not know may be to it:`);
        for (const u of m.uses.slice(0, 6)) out.push(`    ${u.path}:${u.line}${u.src_qname ? `  in ${u.src_qname}` : ''}${u.recv ? `  (${u.recv}.${m.qname.split('.').pop()})` : ''}`);
        if (m.total > 6) out.push(`    … ${m.total - 6} more`);
    }
    for (const u of r.loose ?? []) {
        out.push(`• ${u.target} (${u.path}) now declares ${u.is} parameter${u.is === '1' ? '' : 's'} (was ${u.was}); ${plural(u.sites.length, 'call site')} of ${u.total} pass${u.sites.length === 1 ? 'es' : ''} another count — legal in JavaScript (missing ones are undefined), so check they mean it:`);
        for (const x of u.sites.slice(0, 4)) out.push(`    ${x.path}:${x.line}${x.src_qname ? `  in ${x.src_qname}` : ''}  passes ${x.argc.n}${x.argc.open ? '+' : ''}  │ ${clip(x.text ?? '', 110)}`);
        if (u.sites.length > 4) out.push(`    … ${u.sites.length - 4} more`);
    }
    for (const u of r.untouched) {
        out.push(`• ${u.target} changed signature (${u.was} → ${u.is} arguments); ${plural(u.sites.length, 'call site')} in files you did not modify still fit — review them if the meaning changed:`);
        for (const x of u.sites.slice(0, 8)) out.push(`    ${x.path}:${x.line}${x.src_qname ? `  in ${x.src_qname}` : ''}  │ ${clip(x.text ?? '', 110)}`);
        if (u.sites.length > 8) out.push(`    … ${u.sites.length - 8} more`);
    }
    // one line each: the agent wrote the change and knows what it was; what it may not know is who calls it
    for (const u of (r.changed ?? []).slice(0, 4)) {
        out.push(`• ${u.target} changed its signature, not its argument count; ${plural(u.total, 'call site')} in files you did not modify (review if a parameter or the result means something else now): ${u.sites.map(x => `${x.path}:${x.line}`).join(', ')}${u.total > u.sites.length ? ', …' : ''}`);
    }
    if ((r.changed ?? []).length > 4) out.push(`• so did ${r.changed.length - 4} more with callers in files you did not modify: ${r.changed.slice(4, 12).map(u => u.target).join(', ')}${r.changed.length > 12 ? ', …' : ''}`);
    for (const f of (r.family ?? []).slice(0, 8)) {
        out.push(`• ${f.target} ${f.change === 'removed' ? 'was removed or renamed' : 'changed its signature'}; the same method is still declared as it was in ${f.sites.length === 1 ? 'a file' : 'files'} you did not modify: ${f.sites.slice(0, 6).map(x => `${x.qname} (${x.path}:${x.line}, ${x.how})`).join(', ')}${f.sites.length > 6 ? `, … ${f.sites.length - 6} more` : ''}`);
    }
    for (const h of r.inherited ?? []) {
        const members = h.members.join(', ');
        if (h.inherit.length) out.push(`• subclasses of ${h.type} that inherit ${members} run the changed code too (${h.inherit.length}): ${h.inherit.slice(0, 8).map(x => `${x.qname} (${x.path})`).join(', ')}${h.inherit.length > 8 ? `, … ${h.inherit.length - 8} more` : ''}`);
        if (h.extend?.length) out.push(`• subclasses of ${h.type} whose own ${members} uses this one run the changed code too (${h.extend.length}): ${h.extend.slice(0, 8).map(x => `${x.qname} (${x.path})`).join(', ')}${h.extend.length > 8 ? `, … ${h.extend.length - 8} more` : ''}`);
        if (h.override.length) out.push(`• overridden, so not reached by the change: ${h.override.slice(0, 8).map(x => `${x.qname} (${x.path})`).join(', ')}${h.override.length > 8 ? `, … ${h.override.length - 8} more` : ''}`);
    }
    if (r.cases.length) {
        const name = (c) => `${c.path}::${c.cls ? `${c.cls}::` : ''}${c.name}`;
        out.push(`test functions that reach the changed code through calls the index sees, or that you changed (${r.casesTotal}${r.casesTotal > r.cases.length ? `, first ${r.cases.length}` : ''}): ${r.cases.map(name).join(', ')}`);
        for (const c of r.caseCommands) out.push(`    run these first: ${clip(c, 600)}`);
    }
    if (r.tests.length) {
        out.push(`test files that exercise the change (${r.tests.length}): ${r.tests.slice(0, 12).join(', ')}${r.tests.length > 12 ? ', …' : ''}`);
        for (const c of r.commands) out.push(`    run: ${clip(c, 400)}`);
    } else out.push('tests: none found that exercise the changed code.');
    if (r.byName?.length) {
        out.push(`test files that name a changed module in a string (they may reach it by a lookup the index does not see; run them for more certainty) (${r.byName.length}): ${r.byName.slice(0, 12).join(', ')}${r.byName.length > 12 ? ', …' : ''}`);
        for (const c of r.byNameCommands) out.push(`    run: ${clip(c, 400)}`);
    }
    for (const n of r.notes ?? []) out.push(`not checked: ${n}`);
    out.push(problems ? `${plural(problems, 'problem')} found.` : 'No problems found in the changed code (this check does not replace running the tests).');
    return out.join('\n');
}

// explore: code is denser than prose, so the budget counts fewer characters per token than outline's 4
const EXPLORE_CHARS_PER_TOKEN = 3.5;
const EXPLORE_PRIMARY = 3;
const EXPLORE_SECONDARY = 5;
const CALLER_KINDS = ['call', 'new', 'value', 'decorator'];

/**
 * The definitions an identifier of a query (analyzeQuery) names, best first, or none. Shared by
 * explore and the prompt hook (src/cli/prompt.mjs).
 */
export function namedInQuery(intel, id, { natural = false } = {}) {
    if (id.length < 3) return [];
    // a bare word that happens to name something (`user`, `config`) is not a lookup
    if (natural && /^[a-z]+$/.test(id)) return [];
    // the definition must carry the name as written: `CLAUDE.md` is a file, not a variable `md`
    const norm = id.replace(/::|#|->/g, '.');
    let m = pickSymbol(intel, id).filter(x => x.name === norm || x.qname === norm || x.qname.endsWith('.' + norm));
    // a keyword in capitals (`ALTER`, `PIVOT`) that names an entry of a large table of values (a
    // token enum) is the language being talked about, not a definition to look at
    if (/^[A-Z][A-Z0-9_]*$/.test(id)) m = m.filter(x => !(VALUE_KINDS.has(x.kind) && x.parent_id != null && largeTable(intel, x.parent_id)));
    return m;
}

/**
 * Definitions to centre an exploration on, most relevant first: the symbols named, identifiers in the
 * query that name a definition, then the search results for the query (library code before tests and
 * examples, callables and types before plain values). Each comes with why it was picked.
 */
function exploreSeeds(intel, { query, queries = [query], symbols, path: p }) {
    const seeds = [], ids = new Set(), missing = [];
    const add = (s, why) => { if (s && !ids.has(s.id)) { ids.add(s.id); seeds.push({ s, why }); } };
    for (const t of symbols) {
        const m = pickSymbol(intel, t);
        if (m.length) add(m[0], 'named'); else missing.push(t);
    }
    if (query) {
        // a route in the query (`POST /api/login`): its handler, found through the framework's registration
        const routes = routesInQuery(query);
        if (routes.length) {
            const all = collectRoutes(intel);
            for (const q of routes) for (const r of matchRoutes(all, q).slice(0, 3)) if (r.handler) add(intel.sym(r.handler.id), `handles ${r.method} ${r.path}`);
        }
        // an issue: the definitions where the most (and rarest) of the names it uses meet
        if (isIssueText(query)) for (const r of issueSeeds(intel, query, { path: p || null })) add(intel.sym(r.id), `issue terms: ${r.terms.slice(0, 4).join(', ')}`);
        const a = analyzeQuery(query);
        for (const id of a.identifiers) {
            const m = namedInQuery(intel, id, { natural: a.natural });
            if (m.length) add(m[0], 'named in the query');
        }
        // (a task: where its change lands, for which the history of each function is evidence too)
        const { results } = intel.search.searchMany(queries.length ? queries : [query], { limit: 16, path: p || null, task: true });
        const wantTests = /\btests?\b|\bspec\b/i.test(query);
        const wantStyles = /\b(css|scss|less|styles?|stylesheet|selector)\b/i.test(query);
        const wantDocs = WANTS_DOCS.test(query);
        const found = results.map(r => intel.sym(r.id)).filter(Boolean)
            .filter(s => s.kind !== 'parameter' && (wantTests || !s.is_test) && (wantStyles || s.lang !== 'css') && (wantDocs || s.kind !== 'section'));
        // stable re-order: rank keeps search order within each tier
        const tier = (s) => pathRank(s.path) * 2 + (VALUE_KINDS.has(s.kind) ? 1 : 0);
        found.map((s, i) => ({ s, i })).sort((x, y) => tier(x.s) - tier(y.s) || x.i - y.i).forEach(({ s }) => add(s, 'search'));
    }
    // a member whose class is already a seed is shown inside it; a class whose member is a seed
    // ranked higher only repeats it
    const kept = seeds.filter(({ s }) => !(s.parent_id != null && ids.has(s.parent_id) && seeds.findIndex(x => x.s.id === s.parent_id) < seeds.findIndex(x => x.s.id === s.id)));
    return { seeds: kept, missing };
}

function toolRoutes(intel, { filter = '' }) {
    const all = collectRoutes(intel);
    const f = String(filter ?? '').trim();
    const q = f ? routesInQuery(f.startsWith('/') || /^[A-Z]+\s+\//.test(f) ? f : '/' + f) : [];
    const rows = f ? (q.length ? q.flatMap(x => matchRoutes(all, x)) : all.filter(r => r.path.includes(f))) : all;
    if (!all.length) return 'No HTTP routes recognised (FastAPI, Flask, NestJS, Spring, Express/Fastify/Koa/Hono, Gin/Echo/chi, net/http).';
    if (!rows.length) return `No route matches "${f}" (${plural(all.length, 'route')} in the repository; \`routes\` lists them all).`;
    const out = [`${plural(rows.length, 'route')}${f ? ` matching "${f}"` : ''}:`];
    for (const r of rows.slice(0, 200)) {
        const h = r.handler ? `${r.handler.qname}  ${r.handler.path}:${r.handler.start_line}` : `inline handler at ${r.file}:${r.line}`;
        out.push(`  ${r.method.padEnd(7)} ${r.path.padEnd(40)} → ${h}`);
    }
    if (rows.length > 200) out.push(`  … ${rows.length - 200} more (pass part of a path to narrow)`);
    return out.join('\n');
}

/** Direct callers of a definition outside tests, and the tests that call it. */
function exploreCallers(intel, s) {
    const { nodes, fileLevel, truncated, overflow } = intel.dependents([s.id], { depth: 1, maxNodes: 80, kinds: CALLER_KINDS });
    const code = [], tests = [];
    for (const [id, info] of nodes) {
        const c = intel.sym(id);
        if (!c) continue;
        const site = info.sites?.[0] ?? { path: c.path, line: c.start_line };
        (c.is_test ? tests : code).push({ c, info, site });
    }
    code.sort((a, b) => pathRank(a.c.path) - pathRank(b.c.path) || b.info.conf - a.info.conf || a.c.path.localeCompare(b.c.path) || a.site.line - b.site.line);
    const modules = [], testModules = [];
    for (const [file, m] of fileLevel) (isTestPath(intel, file) ? testModules : modules).push({ file, line: m.sites[0], sites: m.sites, conf: m.conf });
    return { code, tests, modules, testModules, more: truncated ? overflow : 0 };
}

const isTestPath = (intel, file) => Boolean(intel.store.get('SELECT is_test FROM files WHERE path = ?', file)?.is_test);

async function toolExplore(intel, { query = '', queries = null, symbols = [], path: p = null, max_tokens = 2000 }) {
    const qs = queryList(query, queries);
    const q = qs[0] ?? '';
    const named = (Array.isArray(symbols) ? symbols : String(symbols).split(/[\s,]+/)).map(t => String(t).trim()).filter(Boolean);
    if (!q && !named.length) return 'Provide a query (the task, question or bug in words) and/or symbols to centre on.';
    const budget = Math.round(Math.min(Math.max(500, Number(max_tokens) || 2000), 6000) * EXPLORE_CHARS_PER_TOKEN);
    const { seeds, missing } = exploreSeeds(intel, { query: q, queries: qs, symbols: named, path: p });
    if (!seeds.length) {
        const what = q ? `"${clip(q, 80)}"${p ? ` under ${p}` : ''}` : named.map(t => `"${t}"`).join(', ');
        return `Nothing in the index matches ${what}. Try other words for the behaviour, an identifier, or ${tn('outline')} for a map of the repository.`;
    }
    await intel.revalidate([...new Set(seeds.slice(0, EXPLORE_PRIMARY + EXPLORE_SECONDARY).map(x => x.s.path))]);
    const fresh = seeds.map(x => ({ ...x, s: intel.sym(x.s.id) ?? x.s }));
    // fewer definitions shown whole when the budget is small: each needs room for its code
    const nPrimary = Math.max(1, Math.min(EXPLORE_PRIMARY, Math.floor(budget / 1200)));
    const primary = fresh.slice(0, nPrimary), secondary = fresh.slice(nPrimary, nPrimary + EXPLORE_SECONDARY);
    const seen = new Set(fresh.slice(0, nPrimary + EXPLORE_SECONDARY).map(x => x.s.id));

    // 1. everything but the code, per definition: compact lines, so their cost is known up front
    const testFiles = new Set(), testCases = [];
    const sections = primary.map(({ s, why }, i) => {
        const head = `## ${i + 1}. ${s.qname} — ${s.kind}${s.exported ? ', exported' : ''}${s.is_test ? ', test' : ''} · ${loc(s)}${why === 'search' ? '' : `  (${why})`}`;
        const facts = [];
        if (s.parent_id) { const par = intel.sym(s.parent_id); if (par) facts.push(`member of ${par.qname} (${par.kind}) ${loc(par)}`); }
        if (CALLABLE_KINDS.has(s.kind) || TYPE_KINDS.has(s.kind)) {
            const { code, tests, modules, testModules, more } = exploreCallers(intel, s);
            const total = code.length + modules.length + more;
            const inTests = tests.length + testModules.length;
            if (total) {
                // every call line of each caller, not only its first: the second call in a function is
                // the one an edit misses
                const lines = (x) => { const ss = (x.info.sites?.length ? x.info.sites : [x.site]).filter(y => y.path === x.site.path).map(y => y.line); return [...new Set(ss)].sort((p, q) => p - q); };
                const shown = code.slice(0, 8).map(x => `${x.c.qname} ${x.site.path}:${lines(x).slice(0, 6).join(', :')}${lines(x).length > 6 ? ', …' : ''}${x.info.conf < 0.9 ? ` [${confWord(x.info.conf)}]` : ''}`);
                for (const m of modules.slice(0, Math.max(0, 8 - shown.length))) shown.push(`module level ${moduleSites(m.file, m.sites)}`);
                const sites = code.reduce((n, x) => n + lines(x).length, 0) + modules.reduce((n, m) => n + new Set(m.sites).size, 0);
                const fns = code.length + modules.length + more;
                facts.push(`called by (${plural(fns, 'caller')}${sites > fns || more ? `, ${more ? 'at least ' : ''}${sites + more} call sites` : ''}${inTests ? `; ${inTests} more in tests, below` : ''}): ${shown.join('; ')}${fns > shown.length ? `; … (${tn('find_references')} for all)` : ''}`);
            } else if (why.startsWith('handles ')) facts.push(`called by: the web framework, for ${why.slice(8)}`);
            else if (inTests) facts.push(`called by: tests only (${inTests}, below)`);
            else if (!s.is_test) facts.push('called by: no bound callers (entry point, framework-invoked, or dynamic dispatch)');
            const u = intel.unboundFor(s.id);
            if (u.plausible.length) facts.push(`possibly also called at: ${u.plausible.slice(0, 3).map(r => `${r.path}:${r.line}`).join(', ')}${u.plausible.length > 3 ? ', …' : ''} (receiver type unknown)`);
            for (const t of tests) { testFiles.add(t.c.path); testCases.push(`${t.c.qname} (${t.site.path}:${t.site.line})`); }
            for (const m of testModules) { testFiles.add(m.file); testCases.push(`${m.file}:${m.line}`); }
        }
        if (s.kind === 'method' && !s.is_static) {
            const fam = intel.methodFamily(s);
            if (fam.up.length) facts.push(`overrides/implements: ${fam.up.slice(0, 4).map(m => `${m.qname} (${m.path}:${m.start_line})`).join(', ')}`);
            if (fam.down.length) facts.push(`overridden by (${fam.down.length}): ${fam.down.slice(0, 6).map(m => `${m.qname} (${m.path}:${m.start_line})`).join(', ')}${fam.down.length > 6 ? ', …' : ''}`);
        }
        if (TYPE_KINDS.has(s.kind)) {
            const { direct, indirect } = subtypeTree(intel, s.id);
            if (direct.length) facts.push(`subtypes/implementations (${direct.length + indirect.length}): ${[...direct, ...indirect].slice(0, 8).map(x => `${x.qname} (${x.path}:${x.start_line})`).join(', ')}${direct.length + indirect.length > 8 ? ', …' : ''}`);
        }
        // dependency injection: what this class receives through @Inject(TOKEN), and what it provides
        const cls = s.kind === 'class' ? s : (s.parent_id ? intel.sym(s.parent_id) : null);
        if (cls?.kind === 'class') {
            const recv = injectedInto(intel, cls.id).filter(j => s.kind === 'class' || (j.line >= s.start_line && j.line <= s.end_line));
            if (recv.length) facts.push(`receives by injection: ${recv.slice(0, 4).map(j => `${j.param ?? '?'} ← ${j.token}, ${j.from.length ? j.from.slice(0, 2).map(p => `${p.how} ${p.target?.qname ?? clip(p.targetText, 30)} (${p.file}:${p.line})`).join(' / ') : injectionSource(intel, j.key, j)}${j.why && j.why !== 'by type' && j.from.length ? ` [${j.why}]` : ''}`).join('; ')}${recv.length > 4 ? `; … ${recv.length - 4} more` : ''}`);
        }
        const model = modelOf(intel, s.id);
        if (model) facts.push(`ORM model (${model.orm}): table ${(model.schema ? `${model.schema}.` : '') + model.table}; ${model.migrations.length ? `migrations touching it: ${model.migrations.slice(-3).map(x => `${x.file}:${x.line} ${x.op}`).join(', ')}${model.migrations.length > 3 ? `, … (${model.migrations.length} statements; find_references lists them)` : ''}` : 'no migration names it'}`);
        const gives = providedBy(intel, s.id);
        if (gives.length) facts.push(`provided by injection as ${gives.slice(0, 3).map(p => `${p.types ? `a Spring bean (${p.how})` : p.token} to ${p.into.length ? p.into.slice(0, 3).map(j => `${j.owner?.qname ?? '?'} (${j.file}:${j.line})`).join(', ') + (p.into.length > 3 ? `, … ${p.into.length - 3} more` : '') : 'no injection point'}`).join('; ')}`);
        if (!s.is_test) for (const t of testsUsing(intel, s.id)) {
            testFiles.add(t.path);
            const label = t.qname === '(module)' ? `${t.path}:${t.line}` : `${t.qname} (${t.path}:${t.line})`;
            if (!testCases.includes(label)) testCases.push(label);
        }
        return { s, head, facts };
    });
    for (const t of intel.conventionTests([...new Set(primary.filter(x => !x.s.is_test).map(x => x.s.path))])) testFiles.add(t);

    // 2. what the shown code uses, defined elsewhere: one shared card, seeds and repeats left out
    const card = [], moreNames = [];
    for (const { s } of primary) {
        const { rows, more } = definitionsUsed(intel, s.path, s.start_line, s.end_line, { max: Math.max(3, Math.floor(10 / primary.length) + 1), skipIds: seen, skipAncestorsOf: s.id });
        for (const d of rows) {
            seen.add(d.id);
            card.push(`  ${d.qname}  ${d.path}:${d.start_line}${d.byName ? ' (by name)' : ''}  ${clip(String(d.sig || `${d.kind} ${d.name}`).replace(/\s+/g, ' '), 90)}`);
        }
        for (const d of more) if (!seen.has(d.id)) { seen.add(d.id); moreNames.push(d.qname); }
    }
    const tail = [];
    if (card.length) tail.push('Defined elsewhere (used by the code above):', ...card);
    if (moreNames.length) tail.push(`  … ${moreNames.length} more: ${moreNames.slice(0, 10).join(', ')}${moreNames.length > 10 ? ', …' : ''}`);
    if (testFiles.size || testCases.length) {
        tail.push(`Tests (${plural(testFiles.size, 'file')}): ${testCases.length ? testCases.slice(0, 5).join(', ') + (testCases.length > 5 ? ', …' : '') : [...testFiles].slice(0, 5).join(', ')}`);
        for (const c of testCommands(intel.root, [...testFiles].slice(0, 12))) tail.push(`  run: ${clip(c, 300)}`);
    } else if (primary.some(x => !x.s.is_test)) tail.push('Tests: none found that call this code (consider adding one).');
    if (secondary.length) {
        tail.push('Also relevant (not shown):');
        for (const { s } of secondary) tail.push(`  ${s.qname} — ${s.kind} · ${loc(s)}${s.sig ? `  ${clip(String(s.sig).replace(/\s+/g, ' '), 90)}` : ''}`);
    }
    if (missing.length) tail.push(`Not found: ${missing.map(t => `"${t}"`).join(', ')}.`);

    // 3. the code, in the budget that is left, in order of relevance; what does not fit is named
    const fixed = [...sections.flatMap(x => [x.head, ...x.facts]), ...tail].join('\n').length + 200;
    let left = budget - fixed;
    const out = [`Exploring ${q ? `"${clip(q, 80)}"` : named.join(', ')}${p ? ` under ${p}` : ''}: ${plural(primary.length, 'definition')} shown${secondary.length ? `, ${secondary.length} more listed` : ''}.`];
    const cut = [];
    sections.forEach(({ s, head, facts }, i) => {
        out.push('', head, ...facts);
        const lines = intel.fileLines(s.path);
        const span = s.end_line - s.start_line + 1;
        // the rest of the budget is shared among the definitions not yet shown
        const share = Math.floor(left / (sections.length - i));
        let n = 0, used = 0;
        for (let ln = s.start_line; ln <= s.end_line && lines; ln++) {
            const w = Math.min(lines[ln - 1]?.length ?? 0, 220) + 8;
            if (used + w > share) break;
            used += w; n++;
        }
        if (n >= Math.min(span, 3)) {
            out.push(codeBlock(lines, s.start_line, s.end_line, { maxLines: n }));
            if (n < span) cut.push(`${s.path}:${s.start_line + n}-${s.end_line}`);
            left -= used;
        } else {
            if (s.sig) out.push(`  ${clip(String(s.sig).replace(/\s+/g, ' '), 200)}`);
            cut.push(s.qname);
        }
    });
    if (tail.length) out.push('', ...tail);
    out.push(cut.length
        ? `Left out to fit the budget: ${cut.join(', ')} — ${viaCli() ? `\`read ${cut.slice(0, 3).join(' ')}\`` : `read_code with ${cut.length === 1 ? 'it' : 'them'}`}, or raise max_tokens.`
        : `Next: ${viaCli() ? '`read <name>…`' : 'read_code'} for the names above; ${tn('change_impact')} before changing a signature others rely on.`);
    return out.join('\n');
}

/** Every definition of an indexed file with its signature and line range, within a token budget. */
function fileOutline(intel, rel, maxTokens = 1500) {
    const rows = intel.store.all(`SELECT s.id, s.qname, s.name, s.kind, s.parent_id, s.start_line, s.end_line, s.sig, s.doc FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? ORDER BY s.start_line`, rel);
    const f = intel.store.get('SELECT lines, lang, is_test FROM files WHERE path = ?', rel);
    const depthOf = new Map();
    const out = [`${rel} — ${f.lang}, ${f.lines} lines, ${plural(rows.length, 'symbol')}${f.is_test ? ', test file' : ''}`];
    const imports = intel.store.all('SELECT DISTINCT source FROM imports i JOIN files f ON f.id = i.file_id WHERE f.path = ? AND source IS NOT NULL LIMIT 30', rel).map(r => r.source);
    if (imports.length) out.push(`imports: ${imports.join(', ')}`);
    let budget = maxTokens * 4, nested = 0;
    for (const r of rows) {
        const d = r.parent_id != null ? (depthOf.get(r.parent_id) ?? 0) + 1 : 0;
        depthOf.set(r.id, d);
        if (r.kind === 'field' && d > 1) { nested++; continue; }
        const line = `${String(r.start_line).padStart(5)}-${String(r.end_line).padEnd(5)} ${'  '.repeat(d)}${describe(r)}`;
        budget -= line.length;
        if (budget < 0) { out.push(`… truncated (${rows.length} symbols); raise max_tokens`); break; }
        out.push(line);
    }
    if (nested) out.push(`(${plural(nested, 'field')} of nested types not listed)`);
    return out.join('\n');
}

/** Definitions a map of every file names for one file, at most. */
const MAP_NAMES = 15;

/**
 * A map that leaves no indexed file out: every file that holds code under `rel` (the whole repository when empty), each with
 * its main definitions, or null when the paths alone do not fit in `budgetChars`. To find where a change belongs, a
 * file the map does not show is a file its reader cannot name; the definitions of a few central files, however
 * detailed, do not make up for the rest. Names are dealt in rounds, the most central files first, so that every file
 * has its first name before any has its second: what a file gives to others (top level and exported) before what it
 * keeps to itself, each by centrality.
 */
function coverageMap(intel, rel, budgetChars) {
    const prefix = rel ? `${rel}/` : '';
    const rows = intel.store.all('SELECT path, is_test FROM files ORDER BY path').filter(f => f.path.startsWith(prefix));
    const files = rows.filter(f => !f.is_test && codeSpecForPath(f.path)).map(f => f.path);
    if (!files.length) return null;
    const tests = rows.filter(f => f.is_test).length, docs = rows.length - tests - files.length;
    // code files on disk that were not indexed (over the size limit, minified): the index holds nothing to map of them
    const indexed = new Set(rows.map(f => f.path));
    const unindexed = [...(intel.ix?.modules?.files ?? [])].filter(f => f.startsWith(prefix) && !indexed.has(f) && codeSpecForPath(f)).length;
    const out = [tests && plural(tests, 'test file'), docs && plural(docs, 'documentation file'), unindexed && `${plural(unindexed, 'code file')} too large or too minified to index`].filter(Boolean);
    const head = `${rel ? `Map of ${rel}/` : 'Repository map'}: every indexed file that holds code, with its main definitions${out.length ? ` (${out.join(' and ')} ${tests + docs + unindexed === 1 ? 'is' : 'are'} left out)` : ''}`;
    let size = head.length + files.reduce((n, f) => n + f.length + 1, 0);
    if (size > budgetChars) return null;

    const ranked = intel.rankedSymbols({ pathPrefix: prefix || null, limit: Infinity });
    const names = new Map(files.map(f => [f, []]));
    const order = []; // the files, the most central first
    const seen = new Set();
    for (const r of ranked) if (names.has(r.path) && !seen.has(r.path)) { seen.add(r.path); order.push(r.path); }
    for (const tier of [r => r.parent_id == null && r.exported, r => r.parent_id == null && !r.exported, r => r.parent_id != null]) {
        for (const r of ranked) {
            const l = names.get(r.path);
            if (l && l.length < MAP_NAMES && tier(r) && r.name !== 'constructor' && !l.includes(r.name)) l.push(r.name);
        }
    }
    const take = new Map(files.map(f => [f, 0]));
    for (let round = 0, dealt = true; dealt && round < MAP_NAMES; round++) {
        dealt = false;
        for (const f of order) {
            const name = names.get(f)[round];
            if (name === undefined || take.get(f) !== round) continue; // a file that had to pass on a name gets no later one
            if (size + name.length + 2 > budgetChars) continue;
            size += name.length + 2;
            take.set(f, round + 1);
            dealt = true;
        }
    }
    return [head, ...files.map(f => (take.get(f) ? `${f}: ${names.get(f).slice(0, take.get(f)).join(', ')}` : f))].join('\n');
}

/** The share of a map by directory that the directories' own names may take; the rest goes to what is in them. */
const DIR_SHARE = 0.4;

/**
 * A map by directory, for when the paths of the files do not all fit: one line per directory with what it holds, as
 * far as the budget goes (the least it returns is its header and one line for everything, whatever the budget). A
 * reader that cannot be shown every file is shown where every file is: no directory is left out, and what a line
 * could not name is counted. Directories that only lead to another (`src/main/java/org/…`) are written as one.
 *
 * The budget goes where the work is. How much of it a file holds is how often commits changed its callables (the
 * history, when there is one: every callable a commit changed counts) and, for less, how many other files use what
 * it defines; a directory holds what its files do. When the directories are too many for a line each, the one that
 * holds most is opened first (a line for each directory in it) and the rest stay a name with a count on the line of
 * the directory above; and the names on the lines are given out the same way, after a first one for every line: in a
 * repository of thousands of files whose work is in a few hundred, those are the ones the map spells out.
 */
function directoryMap(intel, rel, budgetChars) {
    const prefix = rel ? `${rel}/` : '';
    const rows = intel.store.all('SELECT path, is_test FROM files ORDER BY path').filter(f => f.path.startsWith(prefix));
    const files = rows.filter(f => !f.is_test && codeSpecForPath(f.path)).map(f => f.path);
    if (!files.length) return null;
    const tests = rows.filter(f => f.is_test).length, docs = rows.length - tests - files.length;
    // the work a file holds: the commits that changed each of its callables, added up (one that changed three of them
    // counts three times), and, a little, how many other files use what it defines
    const uses = new Map(intel.store.all(`SELECT f.path, COUNT(DISTINCT r.file_id) AS n FROM refs r JOIN symbols s ON s.id = r.dst_id JOIN files f ON f.id = s.file_id
        WHERE r.file_id != s.file_id GROUP BY f.path`).map(r => [r.path, r.n]));
    const churn = new Map(intel.store.all('SELECT path, SUM(commits) AS n FROM hist_docs GROUP BY path').map(r => [r.path, r.n]));
    const work = (f) => 0.05 + (churn.get(f) ?? 0) + Math.log2(1 + (uses.get(f) ?? 0));
    // the tree of directories under `rel`, chains of directories that hold nothing but one directory written as one
    const node = (name) => ({ name, path: prefix, dirs: new Map(), files: [], n: 0, w: 0 });
    const root = node('');
    for (const f of files) {
        const parts = f.slice(prefix.length).split('/'), w = work(f);
        let at = root;
        at.n++; at.w += w;
        for (const d of parts.slice(0, -1)) { let c = at.dirs.get(d); if (!c) at.dirs.set(d, (c = node(d))); at = c; at.n++; at.w += w; }
        at.files.push({ text: parts[parts.length - 1], w });
    }
    const squash = (d) => {
        for (const [k, c] of d.dirs) {
            let x = c;
            while (!x.files.length && x.dirs.size === 1) { const only = [...x.dirs.values()][0]; only.name = `${x.name}/${only.name}`; x = only; }
            x.path = `${d.path}${x.name}/`;
            d.dirs.set(k, x);
            squash(x);
        }
    };
    squash(root);
    const byWork = (a, b) => b.w - a.w || (a.text < b.text ? -1 : 1);
    // a directory not opened is one line for all that is under it; an opened one, a line for the files it holds itself
    const line = (d, open) => {
        const items = [...(open ? [] : [...d.dirs.values()].map(c => ({ text: `${c.name}/ ${c.n}`, w: c.w }))), ...d.files].sort(byWork);
        const n = open ? d.files.length : d.n;
        return { path: d.path, w: open ? d.files.reduce((s, f) => s + f.w, 0) : d.w, items, label: `${d.path || './'}${n > 1 ? ` (${n})` : ''}: `, take: 0 };
    };
    const left = [tests && plural(tests, 'test file'), docs && plural(docs, 'documentation file')].filter(Boolean);
    const head = `${rel ? `Map of ${rel}/` : 'Repository map'}: ${plural(files.length, 'file')} that hold code, by directory; what changes most often and is used most is named first${left.length ? `. ${left.join(' and ')} ${tests + docs === 1 ? 'is' : 'are'} left out` : ''}. \`outline\` with a directory as path lists it.`;
    const lines = new Map([[root, line(root, false)]]);
    const room = Math.max(0, budgetChars - head.length) * DIR_SHARE;
    let used = lines.get(root).label.length + 1;
    const closed = [root];
    for (;;) {
        closed.sort((a, b) => b.w - a.w || (a.path < b.path ? -1 : 1));
        const d = closed.shift();
        if (!d) break;
        if (!d.dirs.size) continue;
        const into = [...(d.files.length ? [line(d, true)] : []), ...[...d.dirs.values()].map(c => line(c, false))];
        const cost = into.reduce((n, l) => n + l.label.length + 1, 0) - lines.get(d).label.length - 1;
        if (used + cost > room) continue; // it stays one line; a lighter one may still fit
        used += cost;
        if (d.files.length) lines.set(d, into[0]); else lines.delete(d);
        [...d.dirs.values()].forEach((c, i) => { lines.set(c, into[i + (d.files.length ? 1 : 0)]); closed.push(c); });
    }
    const out = [...lines.values()].filter(l => l.items.length).sort((a, b) => (a.path < b.path ? -1 : 1));
    // every line ends in "…" until all it holds is named: the room for that is counted from the start
    let size = head.length + out.reduce((n, l) => n + l.label.length + 2, 0);
    const give = (l) => {
        const item = l.items[l.take];
        const cost = item.text.length + (l.take ? 2 : 0) + (l.take + 1 < l.items.length ? 3 : 0) - (l.take ? 3 : 1);
        if (size + cost > budgetChars) return false;
        size += cost; l.take++;
        return true;
    };
    // a first name for every line, then the names that hold most, whichever line they are on
    for (const l of [...out].sort((a, b) => b.w - a.w || (a.path < b.path ? -1 : 1))) give(l);
    const rest = out.filter(l => l.take).flatMap(l => l.items.slice(1).map((item, i) => ({ l, i: i + 1, w: item.w })))
        .sort((a, b) => b.w - a.w || (a.l.path < b.l.path ? -1 : a.l.path > b.l.path ? 1 : a.i - b.i));
    for (const r of rest) if (r.l.take === r.i) give(r.l); // in the order of its line: one that did not fit ends it
    return [head, ...out.map(l => `${l.label}${l.items.slice(0, l.take).map(i => i.text).join(', ')}${l.take < l.items.length ? (l.take ? ', …' : '…') : ''}`)].join('\n');
}

async function toolOutline(intel, { path: p = '', focus = null, max_tokens = 1500 }) {
    const rel = String(p || '').replace(/^\.\//, '').replace(/\/$/, '');
    const isFile = rel && intel.store.get('SELECT id FROM files WHERE path = ?', rel);
    if (isFile) {
        await intel.revalidate([rel]);
        return fileOutline(intel, rel, max_tokens);
    }
    // directory / repository map: every file when they all fit, and otherwise (or around a focus) the most central symbols
    if (!focus) { const all = coverageMap(intel, rel, max_tokens * 4) ?? directoryMap(intel, rel, max_tokens * 4); if (all) return all; }
    let focusIds = null;
    if (focus) {
        const { results } = intel.search.search(focus, { limit: 10 });
        focusIds = results.map(r => r.id);
    }
    const ranked = intel.rankedSymbols({ focusIds, pathPrefix: rel ? `${rel}/` : null, limit: 600 });
    if (!ranked.length) return rel ? `No indexed code under "${rel}".` : 'The index is empty.';
    const st = intel.stats();
    const header = rel ? `Map of ${rel}/ (most central symbols first${focus ? `, focused on "${clip(focus, 60)}"` : ''})` : `Repository map: ${st.files} files, ${st.symbols} symbols (${st.langs.slice(0, 5).map(l => `${l.lang} ${l.n}`).join(', ')}); most central symbols first${focus ? `, focused on "${clip(focus, 60)}"` : ''}`;
    const byFile = new Map();
    const fileOrder = [];
    for (const r of ranked) {
        if (!byFile.has(r.path)) { byFile.set(r.path, []); fileOrder.push(r.path); }
        byFile.get(r.path).push(r);
    }
    const budgetChars = max_tokens * 4;
    const render = (nFiles, perFile) => {
        const out = [header];
        for (const f of fileOrder.slice(0, nFiles)) {
            out.push(f);
            for (const r of byFile.get(f).slice(0, perFile).sort((a, b) => a.start_line - b.start_line)) out.push(`  ${String(r.start_line).padStart(5)} ${describe(r, 120)}`);
        }
        return out.join('\n');
    };
    // binary search on the number of files that fits the budget
    let lo = 1, hi = fileOrder.length, best = render(1, 6);
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const text = render(mid, 6);
        if (text.length <= budgetChars) { best = text; lo = mid + 1; } else hi = mid - 1;
    }
    const shownFiles = Math.min(fileOrder.length, hi < 1 ? 1 : hi);
    return best + (fileOrder.length > shownFiles ? `\n… ${fileOrder.length - shownFiles} more files (raise max_tokens, narrow path, or add focus)` : '');
}

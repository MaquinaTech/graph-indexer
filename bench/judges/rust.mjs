/**
 * The judge of Rust: rust-analyzer, the language server, whose Find All References comes from its own name resolution, trait
 * solving and macro expansion over the cargo workspace, with the default features (or those of `features`).
 *
 * It binds `x.m()` to the method of x's type, and a call through a trait bound to the trait's method and not to its
 * implementations: its answers follow the definition. Two kinds of reference it reports are no use by name and are left out:
 * `Self` or an alias standing for a type (nobody is scored on lines without the name), and the `fn` or `const` of each
 * implementation of a trait's. Nobody is scored either on `use` lines, on code the build leaves out (`#[cfg(…)]` that does not
 * hold), nor on files outside the module tree or the workspace, where it has no answer. Dependencies are resolved by cargo:
 * run `cargo fetch` first.
 */
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceFiles, reader, startServer, wordOf } from './common.mjs';

export const extensions = ['.rs'];
// SymbolKind of the language server protocol, as rust-analyzer uses it
const KIND = { 5: 'class', 10: 'enum', 11: 'trait', 23: 'struct', 26: 'type', 12: 'function', 6: 'method', 9: 'method', 8: 'field', 14: 'constant', 13: 'variable', 22: 'enum_member' };

export async function openJudge(root, { rustAnalyzer = 'rust-analyzer', features = null, workspace = '.', files = sourceFiles(root, extensions) } = {}) {
    // the cargo workspace (`workspace`: its folder): its members' directories, minus nested packages that are not members
    const run = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], { cwd: path.join(root, workspace), encoding: 'utf8', maxBuffer: 1 << 26 });
    if (run.status !== 0) throw new Error(`cargo metadata failed: ${run.stderr.slice(-2000)}`);
    const meta = JSON.parse(run.stdout), relOf = (p) => path.relative(root, p).split(path.sep).join('/');
    const members = meta.packages.filter(p => meta.workspace_members.includes(p.id)).map(p => relOf(path.dirname(p.manifest_path)));
    const packageOf = (f) => { let d = path.posix.dirname(f); while (d !== '.' && !fs.existsSync(path.join(root, d, 'Cargo.toml'))) d = path.posix.dirname(d); return d === '.' ? '' : d; };
    const rsFiles = files.filter(f => members.includes(packageOf(f)));

    const config = features ? { cargo: { features: features === 'all' ? 'all' : features.split(',') } } : {};
    let quiescent = false;
    const inactive = new Map(); // file -> its inactive lines
    // `inactive-code` until rust-analyzer 1.9x, `inactive_code` since; pushed, or pulled (textDocument/diagnostic)
    const addInactive = (f, diagnostics) => {
        const lines = inactive.get(f) ?? new Set();
        for (const d of diagnostics ?? []) if (/^inactive[-_]code$/.test(d.code)) for (let l = d.range.start.line + 1; l <= d.range.end.line + 1; l++) lines.add(l);
        inactive.set(f, lines);
    };
    const srv = await startServer(rustAnalyzer, [], {
        cwd: root, root, config,
        capabilities: {
            workspace: { configuration: true, workspaceFolders: true },
            textDocument: { references: {}, publishDiagnostics: {}, diagnostic: {}, documentSymbol: { hierarchicalDocumentSymbolSupport: true } },
            window: { workDoneProgress: true }, experimental: { serverStatusNotification: true },
        },
        onNotify(method, params) {
            if (method === 'experimental/serverStatus') quiescent = !!params?.quiescent;
            else if (method === 'textDocument/publishDiagnostics') addInactive(relOf(fileURLToPath(params.uri)), params.diagnostics);
        },
    });
    const until = async (cond, ms) => { const t = Date.now(); while (!cond() && Date.now() - t < ms) await new Promise(r => setTimeout(r, 200)); };
    await until(() => quiescent, 1_800_000);
    const linesOf = reader(root), uri = (f) => pathToFileURL(path.join(root, f)).href, doc = (f) => ({ textDocument: { uri: uri(f) } });
    // every file is opened once, so that its inactive code is known
    for (const f of rsFiles) srv.notify('textDocument/didOpen', { textDocument: { uri: uri(f), languageId: 'rust', version: 1, text: linesOf(f).join('\n') } });
    if (srv.init?.capabilities?.diagnosticProvider) {
        await until(() => quiescent, 1_800_000);
        for (const f of rsFiles) addInactive(f, (await srv.request('textDocument/diagnostic', doc(f)).catch(() => null))?.items);
    } else await until(() => rsFiles.every(f => inactive.has(f)), 300_000);
    // a file outside the module tree (`#[cfg(feature = "x")] mod m;` with x off) has no parent module, or one that is itself outside
    const parentOf = new Map();
    for (const f of rsFiles) {
        const r = await srv.request('experimental/parentModule', { ...doc(f), position: { line: 0, character: 0 } }).catch(() => null);
        const at = Array.isArray(r) ? r[0] : r;
        parentOf.set(f, at?.uri ?? at?.targetUri ? relOf(fileURLToPath(at.uri ?? at.targetUri)) : null);
    }
    const memo = new Map();
    const inTree = (f, depth = 0) => {
        if (!memo.has(f)) { const p = parentOf.get(f); memo.set(f, p != null && (p.endsWith('Cargo.toml') || depth > 32 || !parentOf.has(p) || inTree(p, depth + 1))); }
        return memo.get(f);
    };
    const known = new Set(rsFiles.filter(f => inTree(f)));

    const USE = /^\s*(pub(\([^)]*\))?\s+)?use\s/;
    /** The lines of a `use a::{\n b,\n c\n};` belong to it too. */
    function inUse(f, line) {
        const lines = linesOf(f);
        if (USE.test(lines[line - 1] ?? '')) return true;
        for (let i = line - 2; i >= Math.max(0, line - 60); i--) {
            const l = lines[i] ?? '';
            if (/;\s*$/.test(l) || /^\s*$/.test(l)) return false;
            if (USE.test(l)) return true;
        }
        return false;
    }
    const skips = (f, line) => !!inactive.get(f)?.has(line) || inUse(f, line);

    async function usesOf(d) {
        const res = await srv.request('textDocument/references', { ...doc(d.path), position: { line: d.line - 1, character: d.col }, context: { includeDeclaration: false } }).catch(() => null);
        if (!res) return null;
        const out = new Set();
        for (const r of res) {
            const f = relOf(fileURLToPath(r.uri)), line = r.range.start.line + 1, text = linesOf(f)[line - 1] ?? '';
            if (!known.has(f) || skips(f, line)) continue;
            if (text.slice(r.range.start.character, r.range.end.character) !== d.name) continue;
            if (/\b(fn|struct|enum|trait|type|union|mod|const|static)\s+$/.test(text.slice(0, r.range.start.character))) continue;
            out.add(`${f}:${line}`);
        }
        out.delete(`${d.path}:${d.line}`);
        return out;
    }
    async function declared() {
        const out = [];
        for (const f of known) {
            const walk = (list, inside, test, ofTrait = false) => {
                for (const s of list ?? []) {
                    const at = s.selectionRange.start, name = s.name.replace(/^r#/, '');
                    if (inactive.get(f)?.has(at.line + 1)) continue;
                    // a module is a namespace (one named `tests` holds tests), and an `impl` the type it is of (`impl Read for File`)
                    if (s.kind === 2) { walk(s.children, inside, test || /^tests?$/.test(name)); continue; }
                    if (s.kind === 19 || /^impl\b/.test(s.name)) { walk(s.children, [implOf(s.name)], test, / for /.test(s.name)); continue; }
                    let kind = KIND[s.kind];
                    // (`type Error = E;` in the implementation of a trait: it answers with the uses of the trait's own `Error`, by whatever type)
                    if (!kind || (ofTrait && kind === 'type')) continue;
                    if (kind === 'method' || kind === 'function') kind = inside.length ? 'method' : 'function';
                    const named = linesOf(f)[at.line]?.slice(at.character).replace(/^r#/, '').startsWith(name);
                    if (named) out.push({ path: f, line: at.line + 1, col: at.character, name, qname: [...inside, name].join('.'), kind, start: s.range.start.line + 1, end: s.range.end.line + 1, test });
                    // what a function holds is its own
                    if (['class', 'enum', 'trait', 'struct'].includes(kind)) walk(s.children, [...inside, name], test);
                }
            };
            walk(await srv.request('textDocument/documentSymbol', doc(f)).catch(() => []), [], false);
        }
        return out;
    }
    return {
        name: `${srv.init?.serverInfo?.name ?? 'rust-analyzer'} ${srv.init?.serverInfo?.version ?? ''} Find All References`, follows: 'definition', files: known,
        declared,
        async answers(list) { const out = []; for (const d of list) { const uses = await usesOf(d); out.push(uses && { uses }); } return out; },
        skips, silent: (name, f, line) => !wordOf(name).test(linesOf(f)[line - 1] ?? ''), close: srv.stop,
    };
}

/** The type an `impl` block is of, from its title: `impl<'a> Read for Files<'a>` is Files. */
function implOf(title) {
    let t = title.replace(/^(?:unsafe\s+)?impl\s*/, '');
    for (let was = null; was !== t;) { was = t; t = t.replace(/<[^<>]*>/g, ''); }
    return (t.includes(' for ') ? t.slice(t.lastIndexOf(' for ') + 5) : t).replace(/\bwhere\b.*$/, '').replace(/[&*]|\bmut\b|\bdyn\b|'\w+/g, '').trim().split('::').pop();
}

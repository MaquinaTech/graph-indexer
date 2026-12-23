/**
 * The judge of Python: pyright, Microsoft's type checker (the engine behind Pylance), through its language server's Find All
 * References. Python has no compiler; this is the closest thing to one.
 *
 * It binds `obj.m()` to the method of obj's declared type alone, so its answers follow the definition and not what a call
 * through a base class may run. It reads a copy of the repository with its default configuration: a project's own may leave
 * out its tests (requests: `include = ["src/requests"]`), and every use there would count as wrong. Third-party packages are
 * not installed; what the repository declares still resolves.
 *
 * It does not say what a keyword of `cls(…)` names (`cls(width=1)` in a dataclass's own class method), nor follow a name
 * imported under another (`from m import parse as _parse`: it looks for `parse`): nobody is scored there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceFiles, reader, startServer, wordOf } from './common.mjs';

export const extensions = ['.py'];

/** Python's own reading of the files: what each declares, the lines of its imports, and the keywords of `cls(…)`. */
const READ = `
import ast, json, re, sys, os
declared, imports, keywords = [], {}, {}
FUNC = (ast.FunctionDef, ast.AsyncFunctionDef)
def names(t):
    if isinstance(t, ast.Name): yield t
    elif isinstance(t, (ast.Tuple, ast.List)):
        for e in t.elts: yield from names(e)
    elif isinstance(t, ast.Starred): yield from names(t.value)
for f in sys.stdin.read().split("\\n"):
    try:
        text = open(os.path.join(sys.argv[1], f), "rb").read()
        tree = ast.parse(text)
    except (SyntaxError, ValueError, RecursionError, OSError): continue
    lines = text.split(b"\\n")
    seen = set()
    def add(name, kind, inside, line, col, node):
        q = ".".join(inside + [name])
        if q in seen: return
        seen.add(q)
        col = len(lines[line - 1][:col].decode("utf-8", "replace"))
        declared.append(dict(path=f, line=line, col=col, name=name, qname=q, kind=kind, start=node.lineno, end=node.end_lineno))
    def body(stmts, inside, cls):
        for s in stmts:
            if isinstance(s, FUNC) or isinstance(s, ast.ClassDef):
                at = re.compile(rb"\\b(?:def|class)\\s+(" + re.escape(s.name.encode()) + rb")\\b").search(lines[s.lineno - 1], s.col_offset)
                if at: add(s.name, "class" if isinstance(s, ast.ClassDef) else "method" if cls else "function", inside, s.lineno, at.start(1), s)
                if isinstance(s, ast.ClassDef): body(s.body, inside + [s.name], True)
                elif cls and s.args.args:
                    for n in ast.walk(s):
                        if isinstance(n, ast.Attribute) and isinstance(n.ctx, ast.Store) and isinstance(n.value, ast.Name) and n.value.id == "self" and n.end_lineno == n.lineno:
                            add(n.attr, "field", inside, n.lineno, n.end_col_offset - len(n.attr.encode()), n)
            elif isinstance(s, (ast.Assign, ast.AnnAssign)):
                for t in (s.targets if isinstance(s, ast.Assign) else [s.target]):
                    for n in names(t): add(n.id, "field" if cls else "constant" if n.id.isupper() else "variable", inside, n.lineno, n.col_offset, s)
            elif isinstance(s, (ast.If, ast.Try, ast.With)) or type(s).__name__ == "TryStar":
                for part in ("body", "orelse", "finalbody"): body(getattr(s, part, []), inside, cls)
                for h in getattr(s, "handlers", []): body(h.body, inside, cls)
    body(tree.body, [], False)
    for n in ast.walk(tree):
        if isinstance(n, (ast.Import, ast.ImportFrom)): imports.setdefault(f, []).append([n.lineno, n.end_lineno])
        elif isinstance(n, ast.Call) and ast.unparse(n.func) in ("cls", "self.__class__", "type(self)"):
            for k in n.keywords:
                if k.arg: keywords.setdefault(k.arg, []).append(f"{f}:{k.lineno}")
print(json.dumps(dict(declared=declared, imports=imports, keywords=keywords)))`;

export async function openJudge(root, { pyright = 'pyright-langserver', files = sourceFiles(root, extensions), work = os.tmpdir() } = {}) {
    const read = JSON.parse(execFileSync('python3', ['-I', '-W', 'ignore', '-c', READ, root], { input: files.join('\n'), maxBuffer: 1 << 29 }).toString());
    const imports = new Map(Object.entries(read.imports).map(([f, spans]) => [f, new Set(spans.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)))]));
    const keywords = new Map(Object.entries(read.keywords).map(([k, at]) => [k, new Set(at)]));
    const linesOf = reader(root), known = new Set(files);

    const judged = path.join(fs.realpathSync(fs.mkdtempSync(path.join(work, 'judged-'))), path.basename(root));
    fs.cpSync(root, judged, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE, filter: (f) => !/^\.(?:git|graph-indexer)$/.test(path.basename(f)) });
    fs.writeFileSync(path.join(judged, 'pyrightconfig.json'), '{}\n');
    const drop = () => fs.rmSync(path.dirname(judged), { recursive: true, force: true });
    process.on('exit', drop);
    const srv = await startServer(pyright, ['--stdio'], { cwd: judged, root: judged, capabilities: { workspace: { configuration: true, workspaceFolders: true }, textDocument: { references: {} } } });
    const opened = new Set();
    const uri = (f) => pathToFileURL(path.join(judged, f)).href;
    const open = (f) => { if (opened.has(f)) return; opened.add(f); srv.notify('textDocument/didOpen', { textDocument: { uri: uri(f), languageId: 'python', version: 1, text: linesOf(f).join('\n') } }); };
    const skips = (f, line) => !!imports.get(f)?.has(line);
    const silent = (name, f, line) => !!keywords.get(name)?.has(`${f}:${line}`) || !wordOf(name).test(linesOf(f)[line - 1] ?? '');

    async function usesOf(d) {
        open(d.path);
        const res = await srv.request('textDocument/references', { textDocument: { uri: uri(d.path) }, position: { line: d.line - 1, character: d.col }, context: { includeDeclaration: false } });
        if (!res) return null;
        const out = new Set(), again = new RegExp(`^\\s*(async\\s+)?(def|class)\\s+${d.name}\\b`);
        for (const r of res) {
            const f = path.relative(judged, fileURLToPath(r.uri)).split(path.sep).join('/'), line = r.range.start.line + 1;
            // (another declaration of the same name, `if V2: def f … else: def f`, is not a use)
            if (known.has(f) && !skips(f, line) && !silent(d.name, f, line) && !again.test(linesOf(f)[line - 1] ?? '')) out.add(`${f}:${line}`);
        }
        out.delete(`${d.path}:${d.line}`);
        return out;
    }
    // pyright answers its first question before it has read every file: that answer is thrown away
    if (read.declared.length) await usesOf(read.declared[0]);
    return {
        name: `pyright ${srv.init?.serverInfo?.version ?? ''} Find All References`.replace('  ', ' '), follows: 'definition', files: known,
        declared: () => read.declared,
        async answers(list) { const out = []; for (const d of list) { const uses = await usesOf(d); out.push(uses && { uses }); } return out; },
        skips, silent, close() { srv.stop(); drop(); },
    };
}

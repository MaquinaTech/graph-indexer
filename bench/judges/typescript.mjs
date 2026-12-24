/**
 * The judge of TypeScript: the compiler's own findReferences, over the program its tsconfig describes
 * (bench/agentic/tsconfig.mjs says what of an install is put back in a bare checkout).
 *
 * findReferences answers for a member with the uses of every member that shares a base with it. `uses` keeps the member
 * itself, the ones it overrides or implements (a call through them may run it) and the ones that override it, and drops its
 * siblings; `super.m()` runs the very method it names and is a use of that one alone. `rename` keeps everything, as the
 * editor's rename does.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tsSetup } from '../agentic/tsconfig.mjs';
import { sourceFiles } from './common.mjs';

export const extensions = ['.ts', '.tsx', '.mts', '.cts'];

/** The typescript package to judge with: the one named, TYPESCRIPT_PATH, a global install, or the one of the benchmarks' tools. */
export function typescriptPath(named = null) {
    if (named ?? process.env.TYPESCRIPT_PATH) return named ?? process.env.TYPESCRIPT_PATH;
    const globalRoot = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' }).stdout?.trim();
    const found = [globalRoot && path.join(globalRoot, 'typescript'), path.join(os.homedir(), '.gi-agentic/tools/node_modules/typescript')].find(p => p && fs.existsSync(path.join(p, 'package.json')));
    if (!found) throw new Error('TypeScript is the judge: npm install -g typescript (or set TYPESCRIPT_PATH / --typescript)');
    return found;
}

export async function openJudge(root, { typescript = null, files = sourceFiles(root, extensions) } = {}) {
    const ts = createRequire(import.meta.url)(typescriptPath(typescript));
    const cfg = tsSetup(ts, root);
    const relOf = (f) => path.relative(root, f).split(path.sep).join('/');
    const inProgram = cfg.files && new Set(cfg.files.map(relOf));
    const tsFiles = files.filter(f => !inProgram || inProgram.has(f));
    const options = { ...cfg.options, noEmit: true, skipLibCheck: true, types: [] };
    const host = {
        getScriptFileNames: () => tsFiles.map(f => path.join(root, f)),
        getScriptVersion: () => '0',
        getScriptSnapshot: (f) => fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined,
        getCurrentDirectory: () => root,
        getCompilationSettings: () => options,
        getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
        fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
    };
    const ls = ts.createLanguageService(host, ts.createDocumentRegistry());
    const program = ls.getProgram();
    const checker = program.getTypeChecker();
    const sourceOf = (rel) => program.getSourceFile(path.join(root, rel));

    const isImport = (n) => ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n) || ts.isExportDeclaration(n) || ts.isExportAssignment(n);
    function inImportExport(sf, pos) {
        let n = ts.getTokenAtPosition(sf, pos);
        for (let g = 0; n && g < 12; g++, n = n.parent) if (isImport(n) || ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) return true;
        return false;
    }

    /** Related declarations (overload signatures, overriding or implementing members) are not uses. */
    function isDeclarationName(sf, pos) {
        const tok = ts.getTokenAtPosition(sf, pos), p = tok?.parent;
        return !!p && (ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p)
            || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isGetAccessorDeclaration(p)
            || ts.isSetAccessorDeclaration(p)) && p.name === tok;
    }

    /**
     * For a member declaration at a position: the symbol of the class or interface that declares it (null for a member of an
     * object literal). `undefined` where there is no member declaration (functions, classes, import aliases…).
     */
    function memberOwnerAt(fileName, pos) {
        const sf = program.getSourceFile(fileName);
        if (!sf) return undefined;
        const tok = ts.getTokenAtPosition(sf, pos), d = tok?.parent;
        if (!d || d.name !== tok) return undefined;
        let owner;
        if (ts.isMethodDeclaration(d) || ts.isMethodSignature(d) || ts.isPropertyDeclaration(d) || ts.isPropertySignature(d) || ts.isGetAccessorDeclaration(d) || ts.isSetAccessorDeclaration(d)) owner = d.parent;
        else if (ts.isParameter(d) && ts.isConstructorDeclaration(d.parent) && ts.getEffectiveModifierFlags?.(d)) owner = d.parent.parent; // parameter property
        else return undefined;
        if ((ts.isClassLike(owner) || ts.isInterfaceDeclaration(owner)) && owner.name) return checker.getSymbolAtLocation(owner.name) ?? null;
        // a class with no name (`return class extends ModuleRef { get() {…} }`) is a type all the same
        if (ts.isClassLike(owner)) return owner.symbol ?? null;
        return null;
    }

    const superCache = new Map();
    /** Every supertype (extends and implements, however far) of the symbol of a class or interface. */
    function supertypes(typeSym) {
        if (superCache.has(typeSym)) return superCache.get(typeSym);
        const out = new Set();
        superCache.set(typeSym, out);
        const visit = (sym, depth) => {
            if (!sym || depth > 12) return;
            for (const d of sym.declarations ?? []) for (const hc of d.heritageClauses ?? []) for (const t of hc.types) {
                let b = checker.getSymbolAtLocation(t.expression);
                if (b && (b.flags & ts.SymbolFlags.Alias)) b = checker.getAliasedSymbol(b);
                if (b && !out.has(b)) { out.add(b); visit(b, depth + 1); }
            }
        };
        visit(typeSym, 0);
        return out;
    }

    function answer(decl) {
        const file = path.join(root, decl.path), sf = program.getSourceFile(file);
        if (!sf) return null;
        const pos = ts.getPositionOfLineAndCharacter(sf, decl.line - 1, decl.col);
        const groups = ls.findReferences(file, pos);
        if (!groups) return null;
        const self = memberOwnerAt(file, pos);
        const uses = new Set(), rename = new Set();
        for (const g of groups) {
            const owner = self && memberOwnerAt(g.definition.fileName, g.definition.textSpan.start);
            const own = !self || owner === self;
            const related = own || owner === undefined || (owner && (supertypes(self).has(owner) || supertypes(owner).has(self)));
            for (const r of g.references) {
                if (r.isDefinition) continue;
                const rsf = program.getSourceFile(r.fileName);
                if (!rsf) continue;
                const rel = relOf(r.fileName);
                if (rel.startsWith('..') || rel.includes('node_modules')) continue;
                if (inImportExport(rsf, r.textSpan.start) || isDeclarationName(rsf, r.textSpan.start)) continue;
                const at = `${rel}:${rsf.getLineAndCharacterOfPosition(r.textSpan.start).line + 1}`;
                rename.add(at);
                if (related && (own || ts.getTokenAtPosition(rsf, r.textSpan.start)?.parent?.expression?.kind !== ts.SyntaxKind.SuperKeyword)) uses.add(at);
            }
        }
        for (const set of [uses, rename]) set.delete(`${decl.path}:${decl.line}`); // the declaration's own line is never a use
        return { uses, rename };
    }

    function declared() {
        const out = [];
        for (const f of tsFiles) {
            const sf = sourceOf(f);
            if (!sf || sf.isDeclarationFile) continue;
            const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
            const add = (nameNode, kind, inside) => {
                if (!nameNode || !(ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode))) return null;
                const at = sf.getLineAndCharacterOfPosition(nameNode.getStart(sf)), qname = [...inside, nameNode.text], node = nameNode.parent;
                out.push({ path: f, line: at.line + 1, col: at.character, name: nameNode.text, qname: qname.join('.'), kind, start: lineOf(node.getStart(sf)), end: lineOf(node.end) });
                return qname;
            };
            const bare = (e) => { while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e) || ts.isNonNullExpression(e))) e = e.expression; return e; };
            const members = (node, inside) => {
                for (const m of node.members) {
                    if (ts.isMethodDeclaration(m) || ts.isMethodSignature(m)) add(m.name, 'method', inside);
                    else if (ts.isPropertyDeclaration(m) || ts.isPropertySignature(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) add(m.name, 'field', inside);
                    else if (ts.isEnumMember(m)) add(m.name, 'enum_member', inside);
                    else if (ts.isConstructorDeclaration(m)) for (const p of m.parameters) if (ts.getEffectiveModifierFlags(p)) add(p.name, 'field', inside);
                }
            };
            const binding = (n, kind, inside) => { if (ts.isIdentifier(n)) add(n, kind, inside); else for (const e of n.elements) if (e.name) binding(e.name, kind, inside); };
            const statements = (list, inside) => {
                for (const s of list) {
                    if (ts.isFunctionDeclaration(s)) add(s.name, 'function', inside);
                    else if (ts.isClassDeclaration(s)) { const q = add(s.name, 'class', inside); if (q) members(s, q); }
                    else if (ts.isInterfaceDeclaration(s)) members(s, add(s.name, 'interface', inside));
                    else if (ts.isTypeAliasDeclaration(s)) add(s.name, 'type', inside);
                    else if (ts.isEnumDeclaration(s)) members(s, add(s.name, 'enum', inside));
                    else if (ts.isModuleDeclaration(s) && ts.isIdentifier(s.name) && s.body && ts.isModuleBlock(s.body)) statements(s.body.statements, [...inside, s.name.text]);
                    else if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
                        const v = bare(d.initializer);
                        if (v && (ts.isArrowFunction(v) || ts.isFunctionExpression(v))) add(d.name, 'function', inside);
                        else if (v && ts.isClassExpression(v)) { const q = add(d.name, 'class', inside); if (q) members(v, q); }
                        else binding(d.name, s.declarationList.flags & ts.NodeFlags.Const ? 'constant' : 'variable', inside);
                    }
                }
            };
            statements(sf.statements, []);
        }
        return out;
    }

    const untyped = new Map(); // file -> `name:line` of the members taken from a value of type any
    const importLines = new Map(); // file -> its lines inside an import or an export of names
    return {
        name: `TypeScript ${ts.version} findReferences`, follows: 'dispatch', files: new Set(tsFiles), ts,
        declared,
        answers: async (list) => list.map(answer),
        skips(f, line) {
            let set = importLines.get(f);
            if (!set) {
                importLines.set(f, (set = new Set()));
                const sf = sourceOf(f);
                const of = (statements) => {
                    for (const s of statements ?? []) {
                        if (isImport(s)) for (let l = sf.getLineAndCharacterOfPosition(s.getStart(sf)).line; l <= sf.getLineAndCharacterOfPosition(s.end).line; l++) set.add(l + 1);
                        else if (ts.isModuleDeclaration(s)) of(s.body?.statements); // (`declare namespace BSON { export { … } }`)
                    }
                };
                of(sf?.statements);
            }
            return set.has(line);
        },
        // `x.name` where x is `any` (it comes from a package that is not installed, or is declared so): the compiler does not say whose it is
        silent(name, f, line) {
            let set = untyped.get(f);
            if (!set) {
                untyped.set(f, (set = new Set()));
                const sf = sourceOf(f), walk = (n) => {
                    if (ts.isPropertyAccessExpression(n) && checker.getTypeAtLocation(n.expression).flags & ts.TypeFlags.Any) set.add(`${n.name.text}:${sf.getLineAndCharacterOfPosition(n.name.getStart(sf)).line + 1}`);
                    ts.forEachChild(n, walk);
                };
                if (sf) walk(sf);
            }
            return set.has(`${name}:${line}`);
        },
        close() { ls.dispose(); },
    };
}

/**
 * The TypeScript program a grader or oracle builds over a checkout: the repository's root
 * tsconfig.json, or — for a monorepo whose packages each carry their own path aliases, which no
 * single root config expresses — the config named by GI_TSCONFIG (a JSON file resolved against the
 * checkout root; its `include` also sets the files, e.g. bench/agentic/tsconfig/twenty.json).
 *
 * A checkout is graded as cloned, without the `npm install` its developers run, and two things an
 * install provides are put back here, because a compiler without them types half the program as
 * `any` and its silence would count against every tool that sees more:
 *   - the language level, when the config takes it from a package that isn't there (`"extends":
 *     "@tsconfig/node16"`) or there is no config: without it TypeScript falls back to ES5, whose
 *     library has no `Map`, `Promise` or `Array.find`;
 *   - the packages of the workspace, which an install links under node_modules: an import of
 *     `@scope/pkg` is an import of that package's source.
 * Third-party packages stay unresolved, for the compiler as for every tool.
 */
import fs from 'node:fs';
import path from 'node:path';

export function tsSetup(ts, root) {
    const overlay = process.env.GI_TSCONFIG;
    if (overlay) {
        const cfg = ts.parseJsonConfigFileContent(JSON.parse(fs.readFileSync(overlay, 'utf8')), ts.sys, root);
        return { options: cfg.options, files: cfg.fileNames.map(f => path.resolve(f)) };
    }
    const cfgFile = path.join(root, 'tsconfig.json');
    const cfg = fs.existsSync(cfgFile) ? ts.parseJsonConfigFileContent(ts.readConfigFile(cfgFile, ts.sys.readFile).config, ts.sys, root) : { options: {} };
    return { options: asInstalled(ts, root, cfg.options), files: null };
}

function asInstalled(ts, root, given) {
    const options = { ...given };
    if (options.target === undefined && !options.lib) {
        options.target = ts.ScriptTarget.ESNext;
        options.module ??= ts.ModuleKind.CommonJS;
        options.esModuleInterop ??= true;
    }
    if (ts.getEmitModuleResolutionKind(options) === ts.ModuleResolutionKind.Classic) options.moduleResolution = ts.ModuleResolutionKind.Node10;
    const paths = workspacePaths(root, options.customConditions ?? []);
    if (Object.keys(paths).length) options.paths = { ...paths, ...options.paths };
    return options;
}

/** `paths` that send the name of each package in the checkout to its source. */
function workspacePaths(root, conditions) {
    const out = {};
    const visit = (dir, depth) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const p = path.join(dir, e.name);
            if (e.isDirectory() && depth < 4 && e.name !== 'node_modules' && !e.name.startsWith('.')) visit(p, depth + 1);
            else if (e.isFile() && e.name === 'package.json' && dir !== root) {
                let pkg;
                try { pkg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
                const entry = pkg.name && !out[pkg.name] ? sourceEntry(dir, pkg, conditions) : null;
                if (!entry) continue;
                out[pkg.name] = [entry];
                out[pkg.name + '/*'] = ['src', 'lib', '.'].map(d => path.join(dir, d, '*'));
            }
        }
    };
    visit(root, 0);
    return out;
}

/** The source file behind a package's entry: the one its `exports` give for the config's own conditions, or `src|lib|./<main or index>.ts`. */
function sourceEntry(dir, pkg, conditions) {
    const dot = pkg.exports?.['.'] ?? pkg.exports;
    const own = conditions.map(c => dot?.[c]).find(v => typeof v === 'string');
    const names = [...new Set([path.basename(typeof pkg.main === 'string' ? pkg.main : 'index').replace(/\.[cm]?js$/, ''), 'index'])];
    const tried = names.flatMap(n => ['src', 'lib', '.'].flatMap(d => ['.ts', '.tsx', '.mts'].map(x => path.join(d, n + x))));
    return [...(own ? [own] : []), ...tried].map(f => path.join(dir, f)).find(f => fs.existsSync(f)) ?? null;
}

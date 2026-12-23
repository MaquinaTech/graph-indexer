/**
 * The judge of Go: the Go type checker (bench/oracle-go, on golang.org/x/tools/go/packages), over the files of the default
 * build. For a method, uses of the interface methods it implements count too, since a call through the interface may run it,
 * and for a method of an interface the uses of the ones that implement it. Declarations are read with go/parser, the
 * compiler's own (bench/oracle-go/declared). Needs Go on PATH and the module's dependencies downloaded (go mod download).
 */
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ORACLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../oracle-go');
export const extensions = ['.go'];

export async function openJudge(root, { oracle = path.join(os.homedir(), '.gi-agentic/oracle-go') } = {}) {
    const answer = (list) => {
        const run = spawnSync(oracle, ['-dir', root], { input: JSON.stringify(list.map(d => ({ path: d.path, line: d.line, col: d.col + 1 }))), encoding: 'utf8', maxBuffer: 1 << 29 });
        if (run.status !== 0) throw new Error(`the Go judge failed: ${run.stderr.slice(-2000)}`);
        return JSON.parse(run.stdout);
    };
    const files = answer([]).files;
    const listed = spawnSync('go', ['run', './declared', root], { cwd: ORACLE, input: files.join('\n'), encoding: 'utf8', maxBuffer: 1 << 29 });
    if (listed.status !== 0) throw new Error(`the Go judge could not list the declarations: ${listed.stderr.slice(-2000)}`);
    const version = spawnSync('go', ['version'], { encoding: 'utf8' }).stdout.match(/go\d[\w.]*/)?.[0];
    return {
        name: `go/types (${version})`, follows: 'dispatch', files: new Set(files),
        declared: () => JSON.parse(listed.stdout),
        // `aside`: for an interface, the lines of the types that implement it
        answers: async (list) => answer(list).answers.map(a => a && { uses: new Set(a.dispatch), exact: new Set(a.exact), impls: new Set(a.impls), aside: new Set(a.impls) }),
        skips: () => false,
        silent: () => false,
        close() {},
    };
}

/**
 * The judge of Java: javac, which binds every identifier, member access and method reference to the element it names
 * (bench/oracle-java/Oracle.java), over the source directories given (main code by default: tests need their libraries on the
 * class path). For a method, uses of the ones it overrides or implements and of those that override it count too, since a call
 * through them may run it; `super.m()` runs the very method it names. Needs a JDK (17+) on PATH.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reader } from './common.mjs';

const ORACLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../oracle-java/Oracle.java');
export const extensions = ['.java'];

export async function openJudge(root, { src = ['src/main/java'], java = 'java' } = {}) {
    const ask = (input) => {
        const run = spawnSync(java, [ORACLE, root, src.join(',')], { input, encoding: 'utf8', maxBuffer: 1 << 29 });
        if (run.status !== 0) throw new Error(`the Java judge failed: ${run.stderr.slice(-2000)}`);
        return JSON.parse(run.stdout);
    };
    const version = spawnSync(java, ['-version'], { encoding: 'utf8' }).stderr.match(/"([^"]+)"/)?.[1];
    const { files, declared, unbound } = ask('*\n'), unknown = new Set(unbound);
    const linesOf = reader(root);
    const queried = (list) => ask(list.map(d => `${d.path}\t${d.line}\t${d.name}`).join('\n') + '\n').answers;
    return {
        name: `javac ${version}`, follows: 'dispatch', files: new Set(files),
        declared: () => declared,
        answers: async (list) => queried(list).map(a => a && { uses: new Set(a.dispatch), exact: new Set(a.exact), aside: new Set(a.library) }),
        skips: (f, line) => /^\s*import\b/.test(linesOf(f)[line - 1] ?? ''),
        silent: (name, f, line) => unknown.has(`${name}:${f}:${line}`),
        close() {},
    };
}

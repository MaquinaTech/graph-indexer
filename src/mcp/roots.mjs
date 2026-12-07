/**
 * Which folder the MCP server indexes when it is not told with --repo / GRAPH_INDEXER_REPO.
 *
 * A server installed for every project (from a registry, a one-click button, a user-level config)
 * is started by the client wherever the client likes, often the home directory. The client knows
 * which folders are open and says so with MCP roots; the working directory is only the fallback.
 * Neither the home directory nor the filesystem root is ever indexed: that is never a project, and
 * indexing it would read the whole disk.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The git repository containing `dir`, or null when there is none. */
export function gitRootOf(dir) {
    let d = path.resolve(dir);
    for (;;) {
        if (fs.existsSync(path.join(d, '.git'))) return d;
        const parent = path.dirname(d);
        if (parent === d) return null;
        d = parent;
    }
}

/** Folders that are never a project: the home directory and the filesystem root. */
export function tooBroad(dir) {
    const d = path.resolve(dir);
    return d === path.parse(d).root || d === path.resolve(os.homedir());
}

/** A root's folder: only file:// URIs that name an existing directory. */
function rootDir(r) {
    const uri = typeof r === 'string' ? r : r?.uri;
    if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
    try {
        const p = fileURLToPath(uri);
        return fs.statSync(p).isDirectory() ? path.resolve(p) : null;
    } catch { return null; }
}

/**
 * The folder to index. `roots` is the client's list (or null when it has none): the first root
 * inside a git repository wins (the repository's top, so a root opened on a subfolder still gets
 * the whole repository), then the first plain folder; without usable roots, the git repository
 * around `cwd`, then `cwd` itself. Returns null when every candidate is too broad.
 */
export function pickRoot(roots, cwd) {
    const dirs = (Array.isArray(roots) ? roots : []).map(rootDir).filter(Boolean).filter(d => !tooBroad(d));
    for (const d of dirs) {
        const g = gitRootOf(d);
        if (g && !tooBroad(g)) return g;
    }
    if (dirs.length) return dirs[0];
    const g = gitRootOf(cwd);
    if (g && !tooBroad(g)) return g;
    const c = path.resolve(cwd);
    return tooBroad(c) ? null : c;
}

export const NO_ROOT_MESSAGE = 'graph-indexer: no project folder to index. The client did not say which folder is open (MCP roots) '
    + 'and the server was started in the home directory or the filesystem root, which are never indexed. '
    + 'Open a project folder in the client, or start the server with --repo <path> (or GRAPH_INDEXER_REPO).';

export async function runInit() {
    process.stderr.write('graph-indexer: this copy belongs to the Claude Code plugin, which needs no init\n');
    process.exitCode = 2;
}

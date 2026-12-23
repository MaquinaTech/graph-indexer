/**
 * Builds the Claude Code plugin: `node integrations/claude-code/build.mjs <new folder>`.
 *
 * The plugin carries graph-indexer itself, so installing it downloads no package, and no `node_modules` of the repository that is
 * open can take its place. The release workflow puts the result on the branch `claude-plugin`, which the marketplace of this
 * repository (.claude-plugin/marketplace.json) installs from.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { claudeAgentFile, HELPER_NAME } from '../../src/cli/helper.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), top = path.resolve(here, '../..');
// writes the configuration of other installations, with npx in it: the plugin is one already
const LEFT_OUT = path.join(top, 'src', 'cli', 'init.mjs');

export function buildPlugin(out) {
    if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`${out} is not empty`);
    const pkg = JSON.parse(fs.readFileSync(path.join(top, 'package.json'), 'utf8'));
    const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true }); fs.writeFileSync(path.join(out, rel), text); };
    const json = (rel, value) => write(rel, JSON.stringify(value, null, 2) + '\n');

    const filter = (src) => src !== LEFT_OUT && !['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(path.basename(src));
    fs.cpSync(path.join(here, 'plugin'), out, { recursive: true, filter });
    // in `app/`: with a `bin/` at its top, Cowork and claude.ai refuse a plugin
    for (const dir of ['bin', 'src', 'vendor']) fs.cpSync(path.join(top, dir), path.join(out, 'app', dir), { recursive: true, filter });
    json('app/package.json', { name: pkg.name, version: pkg.version, private: true, type: pkg.type, license: pkg.license, engines: pkg.engines });
    write('app/src/cli/init.mjs', "export async function runInit() {\n    process.stderr.write('graph-indexer: this copy belongs to the Claude Code plugin, which needs no init\\n');\n    process.exitCode = 2;\n}\n");
    write(`agents/${HELPER_NAME}.md`, claudeAgentFile());
    write('.gitattributes', '* -text\n');   // the parsers are checked against their SHA-256: no CRLF on Windows
    fs.copyFileSync(path.join(top, 'LICENSE'), path.join(out, 'LICENSE'));
    fs.copyFileSync(path.join(top, 'assets', 'logo.jpg'), path.join(out, 'logo.jpg'));

    const manifest = '.claude-plugin/plugin.json', { name, ...rest } = JSON.parse(fs.readFileSync(path.join(out, manifest), 'utf8'));
    json(manifest, { name, version: pkg.version, ...rest });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
    if (!process.argv[2]) { console.error('usage: node integrations/claude-code/build.mjs <new folder>'); process.exit(2); }
    buildPlugin(path.resolve(process.argv[2]));
}

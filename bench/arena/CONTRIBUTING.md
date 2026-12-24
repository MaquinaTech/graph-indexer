# Adding or correcting a tool in the arena

The arena asks code-intelligence tools for agents one question, **"where is this used?"**, each through its own MCP server, and
the compiler or type checker of the language says what is right. The results are in [docs/LEADERBOARD.md](../../docs/LEADERBOARD.md).
A tool is one entry in [`systems.json`](systems.json); nothing else needs to change.

## What is asked, and how it is judged

- **Repositories**: the ten of [`repos.json`](repos.json), two for each of TypeScript, Python, Go, Java and Rust, chosen by a rule
  that is written there and was fixed before any tool ran. None was used to develop graph-indexer.
- **Questions**: 150 functions, methods and types and 75 constants, variables and fields of each repository, drawn with a seed from
  what its judge says is declared there. No tool's index takes part in the draw.
- **Right answers**: the TypeScript compiler, pyright, the Go type checker, javac and rust-analyzer ([`bench/judges`](../judges)).
  A use is a line. Declarations, imports and exports are not uses, nor counted against a tool that lists them. A line where the
  judge itself cannot say what a name is (a value of type `any`, code that does not compile there), that names it only in a comment,
  or that in Java may reach it through a base type of a library, is left out for everyone.
- **Figures**: precision and recall over the lines, and the share of questions answered *exactly right*, every use and nothing
  else. Each repository counts the same. The intervals redraw the questions of each repository.
- **Read in the tool's favour**: a row that names a function, and not the lines, is credited with every use in that function.
- The npm and PyPI dependencies of the repositories are not installed, for the judges or for any tool. Go modules and Rust crates are.
- A tool that asks the language servers themselves is asking the judge's own engine or a close relative of it: its figure is a ceiling
  as much as a result.

## Run it

Needs macOS (the sandbox is `sandbox-exec`; everything third-party runs in it, with no network), Node.js 22.23.5+, git, and for the
languages you run: `typescript` and `pyright` (npm), Go with `gopls`, a JDK 17+, `rust-analyzer`.

```bash
node bench/arena/arena.mjs fetch                       # the repositories at their commits (network)
node bench/arena/arena.mjs truth                       # draws the questions and has the judges answer them
node bench/arena/arena.mjs ask --only "MyTool"         # indexes a copy of each repository and asks every question
node bench/arena/arena.mjs score --kinds function,type # and --kinds value
node bench/arena/arena.mjs speed --only "MyTool"       # cold index time and size, with nothing else running
node bench/arena/arena.mjs fresh --only "MyTool"       # whether answers follow an edit, and how soon
```

`--repos NAMES` keeps some repositories and `--work DIR` says where everything is kept (default `~/.gi-agentic/arena`). `ask` keeps
every answer as it came, so `score` can be run again and a wrong reading corrected without asking again.

## Write your entry

```bash
node bench/arena/arena.mjs tools --system "MyTool 1.2.3" --repo DIR   # what your server offers
```

```json
{
  "name": "MyTool 1.2.3",
  "command": "{gi}/bench/arena/.tools/mytool/bin/mytool",
  "args": ["serve", "--mcp", "--path", "{repo}"],
  "env": { "MYTOOL_TELEMETRY": "0" },
  "index": { "command": "{gi}/bench/arena/.tools/mytool/bin/mytool", "args": ["index", "{repo}"] },
  "indexDir": "{repo}/.mytool",
  "references": { "tool": "mytool_callers", "arguments": { "symbol": "{name}", "file": "{path}", "limit": 500 } }
}
```

With nothing more, every `path:line` your answer names is taken as a use. If the answer holds other things too, `rows` says which rows
are the uses; the header of [`mcp-system.mjs`](mcp-system.mjs) lists all the options (several calls, pages, identifiers of the tool's
own, answers that name functions). The entries of the tools already there are the best examples.

Install the tool as its README recommends, at a pinned version, in `bench/arena/.tools/` (ignored by git), with telemetry off.

## Submit

Open a pull request with the entry and the output of `score`, or fill in the
[issue form](https://github.com/MaquinaTech/graph-indexer/issues/new?template=arena-entry.yml) and we run it. If you maintain a tool
that is listed, correct its entry the same way: we run it again as you say, and publish both figures if we still disagree.

- One entry answers every question: nothing adapted to a symbol, a repository or a language.
- Say whether any of the ten repositories was used to develop or tune your tool.
- Losses are published, ours included.

The other measurements (sessions of real agents, symbol search, localization) are made with `bench/agentic`, `bench/eval-search.mjs` and
`bench/eval-localize.mjs`, and each needs code of its own for a new tool: open an issue first.

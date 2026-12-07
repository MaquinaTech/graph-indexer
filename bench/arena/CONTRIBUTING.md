# Adding or correcting a tool in the arena

The arena scores a code-intelligence tool that has an MCP server on the same samples and against
the same compiler/type-checker oracles as graph-indexer. Results are listed in
[docs/LEADERBOARD.md](../../docs/LEADERBOARD.md). You do not need to touch graph-indexer's code:
a tool is one entry in `bench/arena/systems.json`.

Requirements: Node.js 22.23.5+ (graph-indexer's own requirement), git, and for each axis what is
listed below. Run from the repository root.

## 1. Get the samples and the oracles

```bash
node bench/fixtures.mjs --only nestjs,fastapi        # public repositories pinned to exact commits -> test/fixtures/
npm i -g typescript pyright                          # TypeScript oracle; pyright-langserver is the Python oracle
```

- TypeScript: the TypeScript LanguageService's `findReferences` on nestjs, 150 symbols drawn with
  seed 7. The fixture has no `node_modules`; values typed by third-party libraries are `any` to the
  compiler (precision is a lower bound, see docs/BENCHMARKS.md).
- Python: pyright's Find All References on fastapi, 150 symbols, seed 7.
- `arena.mjs exactness` runs only these two (`bench/eval-graph.mjs`, `bench/eval-graph-python.mjs`).
  `bench/eval-graph-rust.mjs` (rust-analyzer) also accepts `--systems` but `arena.mjs` does not
  call it; run it directly. The Go and Java oracles (`bench/eval-graph-go.mjs`, `-java`) do not take
  `--systems`, so other tools cannot be scored on them without extending those scripts.

## 2. Write your entry

```bash
# add your entry to bench/arena/systems.json, which holds the published entries;
# bench/arena/systems.example.json shows the shape of one
```

An entry says how to start your server and index, and which tool answers "where is X used":

```json
{
  "name": "MyTool 1.2.3",
  "command": "{gi}/bench/arena/.tools/mytool/bin/mytool",
  "args": ["serve", "--mcp", "--path", "{repo}"],
  "env": { "MYTOOL_TELEMETRY": "0" },
  "index": { "command": "...", "args": ["index", "{repo}"] },
  "indexDir": "{repo}/.mytool",
  "references": { "tool": "mytool_callers", "arguments": { "symbol": "{name}", "file": "{path}", "limit": 500 } }
}
```

- Placeholders: `{name}` `{qname}` `{owner}` `{path}` `{abspath}` `{line}` `{repo}` `{repoName}` `{gi}`.
- Optional: `stopAt` (regex of the line where your answer's own list ends and notes begin),
  `ignoreLines` (single lines that are not uses), `"enclosing": true` (your answer names the first
  line of each referencing declaration, not the line of the use). Read the header of
  [`mcp-system.mjs`](mcp-system.mjs) for the exact semantics; what is scored is the `path:line`
  locations in your answer (inline `file:line`, JSON rows, or a file heading with indented lines).
  Import lines are left out for every system.
- List what your server offers, and write the entry from that:

```bash
node bench/arena/arena.mjs tools --system "MyTool 1.2.3" --repo test/fixtures/nestjs
```

Use the installation your README recommends, pinned to a version, into `bench/arena/.tools/`
(git-ignored) so nothing is installed globally. Do not run an agent installer that rewrites user
configuration for the exactness and speed axes. Set telemetry and background daemons off if your
tool documents it, so one run's daemon does not index during the next measurement.

## 3. Run

```bash
node bench/arena/arena.mjs exactness -- --n 150      # precision, recall, exact set, median answer size, per system
node bench/arena/arena.mjs speed --repos test/fixtures/nestjs,test/fixtures/fastapi   # cold index time and size
```

`speed` deletes your `indexDir` before each run (so declare it) and prints a table. Run it three
times with nothing else running, as the published numbers do. `exactness` prints one table per
oracle script; graph-indexer's MCP entry is in `systems.json` as the control: its scores should come within
about 0.007 of graph-indexer's native harness on the same draw (in the published run, MCP 0.993 /
0.889 against native 1.000 / 0.889 precision / recall on nestjs). If an oracle is missing (no
`pyright-langserver`, no TypeScript), the command names the failing script and exits with status 1.

## 4. Submit

Open a pull request with your `systems.json` entry and the raw output, or fill the issue form
("Add or correct a tool in the arena") and we run it. Maintainers of an already listed tool can
correct its entry the same way; we re-run with your recommended installation, and a disagreement we
cannot resolve is published next to the numbers.

Rules: pinned version and recommended installation; no tuning to the samples (they are drawn by seed, and
every tool in a run gets the same draw; since 3.2.0 the nestjs draw differs from the published run's,
so compare tools within one run); say which samples you developed
against; the answer's median size in tokens is reported with accuracy; losses are published.

## Other axes

- **Symbol search and localization** (`bench/eval-search.mjs`, `bench/eval-localize.mjs`) score
  graph-indexer plus clients written for specific tools (`bench/zvec-client.mjs`, `bench/v2-client.mjs`);
  there is no `--systems` interface yet. A new tool needs a client like `zvec-client.mjs` that maps
  its answer to symbols. Localization also needs `node bench/fixtures.mjs --history 400`.
- **Agent sessions** use `bench/agentic` (tasks in `bench/agentic/tasks`, one arm per tool in
  `bench/agentic/competitors.mjs`); see
  [AGENTIC-BENCHMARK.md](../../docs/AGENTIC-BENCHMARK.md#against-other-tools-in-real-sessions-arena1-34-tasks-170-runs).
  They need the `claude` CLI logged in to an account, a dollar budget per round, and the work area
  `GI_AGENTIC_WORK` (default `~/.gi-agentic`) with extra repositories cloned into it. Adding an arm
  is a change to `competitors.mjs`; open an issue first and we will do it with you.

## Known gaps for an outside contributor

- TypeScript is found in the global npm root; set `TYPESCRIPT_PATH` (or pass `--typescript PATH`) to use another copy.
- The raw output of the published runs (`bench/results/arena-exactness.txt` after a run) is not in the
  repository (no `bench/results/`), so the published tables cannot be diffed against raw logs.
- Go and Java oracles, symbol search and localization cannot score a third-party tool without
  new code (see above).

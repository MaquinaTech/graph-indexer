# The open leaderboard

An open benchmark for code-intelligence tools that agents call. It asks one question the others
skip: **is the answer right**, graded by a compiler or type checker rather than by a model or a
person. Anyone can run it against their tool; the results below are the ones published so far,
each linked to the measured table it comes from. The same data is in
[`bench/arena/results/leaderboard.json`](../bench/arena/results/leaderboard.json).

graph-indexer is the reference entry and the author of the harness, so the rules below are
written for the people who are not: you choose the installation, you can correct your own entry,
and disagreements are published next to the numbers.

## What is measured

| axis | question | grader | where |
|---|---|---|---|
| Reference exactness | "Where is this symbol used?" for ~150 random symbols, through the tool's own MCP server | TypeScript LanguageService (`findReferences`), pyright, the Go type checker, the Java compiler, rust-analyzer | [BENCHMARKS.md §1](BENCHMARKS.md#1-reference-accuracy-against-the-typescript-compiler) |
| Answer size | Median tokens of the answer (an exact list that does not fit in the context is not an answer) | the answer text | [arena](BENCHMARKS.md#the-arena-other-tools-measured-the-same-way) |
| Speed and size | Cold index time and index size | wall clock, bytes on disk | [arena](BENCHMARKS.md#the-arena-other-tools-measured-the-same-way) |
| Agent sessions | Claude Code with each tool installed by its own installer, on code questions, refactors and issues | exact answers checked against the compiler; the real fix's tests for issues | [AGENTIC-BENCHMARK.md](AGENTIC-BENCHMARK.md#against-other-tools-in-real-sessions-arena1-34-tasks-170-runs) |
| Localization | Does search find the files and functions a real commit touched (query = commit subject) | the commit itself | [BENCHMARKS.md §2](BENCHMARKS.md#2-localization-from-real-commits) |
| Symbol search | Does search find the symbol a developer means (377 queries, 169 held out) | authored expected names, strict | [BENCHMARKS.md §3](BENCHMARKS.md#3-symbol-search) |

Only exactness, answer size and speed need a tool to expose a "where is X used" MCP tool; sessions
need an installer; localization and symbol search need a search tool (so far only zvec-grep has
been run on them).

**Why oracles and not LLM judges.** A compiler's answer to "what references this declaration" is
a fact, the same on every run and for every tool, and it cannot be argued with or flattered. A
judge model is neither. Where an oracle is blind (for example, the nestjs fixture is checked out
without `node_modules`, so values typed by third-party libraries are `any` to the compiler), the
caveat is printed next to the number and says in which direction it bends (here, precision is a
lower bound).

## Results

Every row is a measured result already published in the linked section; nothing here is new, and
nothing is rounded. "n" is the sample. Ties and losses are listed with the wins.

### Reference exactness (arena, 2026-10-11)

Source: [BENCHMARKS.md, CodeGraph and codebase-memory-mcp](BENCHMARKS.md#codegraph-and-codebase-memory-mcp-2026-10-11).
Each tool installed as its README recommends, asked through its own MCP server, ~150 random symbols
(seed 7). graph-indexer's version is not stated in that section (the document header says 3.0.0).

nestjs, TypeScript dispatch oracle, n = 149:

| tool | precision | recall | exact set | median answer |
|---|---|---|---|---|
| graph-indexer (MCP) | **0.993** | **0.886** | **0.913** | 310 tokens |
| CodeGraph 1.6.2 | 0.743 | 0.755 | 0.510 | **80 tokens** |
| codebase-memory-mcp 0.11.0 | 0.559 | 0.263 | 0.322 | 96 tokens |
| grep | 0.140 | 1.000 | 0.255 | |

fastapi, pyright oracle, n = 150:

| tool | precision | recall | exact set | median answer |
|---|---|---|---|---|
| graph-indexer (MCP) | **0.997** | **0.826** | **0.927** | 189 tokens |
| CodeGraph 1.6.2 | 0.652 | 0.363 | 0.480 | **70 tokens** |
| codebase-memory-mcp 0.11.0 | 0.929 | 0.571 | 0.493 | 96 tokens |
| grep | 0.273 | 1.000 | 0.380 | |

Notes that belong with the table, all from the same section:

- **graph-indexer's answers are the largest** (310 tokens against 80 and 96 on nestjs): it lists every
  use with its line; the others list fewer, coarser entries.
- graph-indexer's MCP `find_references` stopped at 500 uses; fastapi's `FastAPI` has 743, which is why
  micro recall through MCP (0.826) was below its native 0.998. Since 3.3.0 the uses past the limit
  are listed too, by file and line: 0.998 through MCP on the same sample (2026-12-10), exact sets
  0.947. The table above is the run of its date.
- CodeGraph's `codegraph_callers` returns at most 100 callers and answers with referencing
  declarations rather than lines; its low recall on fastapi has not been broken down.
  codebase-memory-mcp keeps one `CALLS` edge per caller and callee. These are observations from
  one set of runs; the maintainers are invited to correct them.
- The harness was checked with graph-indexer's own server entered as an external tool: within
  0.007 of its native row on nestjs.

graph-indexer's native harness, 400 nestjs symbols (seed 11), dispatch oracle
([BENCHMARKS.md §1](BENCHMARKS.md#1-reference-accuracy-against-the-typescript-compiler)):

| system | micro precision | micro recall | exact set |
|---|---|---|---|
| graph-indexer | 0.997 | 0.962 | 0.915 |
| name-only (same-name references, unresolved) | 0.252 | 0.975 | 0.591 |
| grep | 0.128 | 0.993 | 0.226 |

Other languages and repositories (Go, Java, Python, Rust, three repositories nobody had looked at,
a product monorepo) are measured for graph-indexer only; the ranges are in the README's
[Measured results](../README.md#measured-results). No other tool has been run on them yet.

### Speed and size (arena, 2026-10-11)

Cold index, three runs each, Apple Silicon, nothing else running, each tool's index deleted before its run
([source](BENCHMARKS.md#codegraph-and-codebase-memory-mcp-2026-10-11)):

| tool | nestjs (1,641 files) | fastapi (1,215 files) | index size nestjs / fastapi |
|---|---|---|---|
| graph-indexer | **1.9 s** | **1.2 s** | **13.2 / 7.8 MB** |
| CodeGraph 1.6.2 | 3.0-3.3 s | 3.1-3.2 s | 47.8 / 25.3 MB |
| codebase-memory-mcp 0.11.0 | 11.8-12.1 s | 12.6 s | 27.8 / 76 MB |

### Agent sessions (arena1, 2026-10-12)

Claude Code (Sonnet 5.5), one run per task and arm: 11 questions on nestjs (B1), 8 refactors (B2),
15 issues of sqlglot and SymPy (B3); each tool installed by its own installer
([source](AGENTIC-BENCHMARK.md#against-other-tools-in-real-sessions-arena1-34-tasks-170-runs)).

| | Claude Code alone | graph-indexer | CodeGraph 1.6.2 | codebase-memory-mcp 0.11.0 | Serena 1.7.0 |
|---|---|---|---|---|---|
| B1 questions solved (of 11) | 9 | **11** | 10 | 10 | 9 |
| B2 refactors solved (of 8) | 8 | 8 | 8 | 7 | 8 |
| B3 issues solved (of 15) | 15 | 15 | 14 | 15 | 15 |
| B1 cost against Claude Code alone | 1 | **0.92** | 1.42 | 1.16 | 1.05 |
| B2 cost against Claude Code alone | 1 | 1.00 | 1.34 | 1.09 | 1.07 |
| B3 cost against Claude Code alone | 1 | 1.03 | 1.17 | 1.07 | **0.91** |

**Where graph-indexer does not win.** On issues (B3) it was not called in any of the 15 sessions
and its arm costs 1.03 of Claude Code alone, i.e. its tool definitions are overhead there. Paired
by task against Serena on issues, graph-indexer costs **1.12 (1.05-1.21)**: it loses. The
agent solved every issue alone on this model, so no tool is shown to help on issues, and
graph-indexer is not shown to make issue-fixing sessions cheaper than no index. Paired cost of graph-indexer against each tool (B1 / B2 / B3):
CodeGraph 0.65 / 0.74 / 0.87; codebase-memory-mcp 0.79 / 0.91 / 0.96; Serena 0.87 / 0.93 / 1.12.
Sample sizes are small (one run per task and arm); confidence intervals are in the source.

### Agent sessions against zvec-grep (zp1 pilot, Haiku 5.5)

Claude Code with Haiku 5.5, one run per task and arm: 11 code questions on nestjs graded by the
TypeScript compiler, and 13 of the SWE-QA questions zvec-grep publishes for its own comparison,
graded the way zvec-grep grades them (a blind judge with its prompt; "solved" = correctness ≥ 16)
([source](AGENTIC-BENCHMARK.md#against-zvec-grep-030-with-its-own-benchmarks-questions-zp1-pilot-24-tasks-72-runs)).

| task set | arm | solved | mean score | cost | sessions that called the tool |
|---|---|---|---|---|---|
| nestjs (compiler) | Claude Code alone | 11 / 11 | 1.000 | $0.058 | |
| | graph-indexer | 11 / 11 | 1.000 | **$0.049** | 11 / 11 |
| | zvec-grep 0.3.0 | 10 / 11 | 0.992 | $0.067 | 0 / 11 |
| SWE-QA (judge) | Claude Code alone | 7 / 13 | **0.738** | **$0.136** | |
| | graph-indexer | 7 / 13 | 0.690 | $0.143 | 13 / 13 |
| | zvec-grep 0.3.0 | 5 / 13 | 0.685 | $0.153 | 3 / 13 |

**On zvec-grep's own questions no tool beats Claude Code alone**: graph-indexer and zvec-grep score
within 0.005 of each other and both about 0.05 below it, within the judge's noise at 13 tasks and
one run. A pilot, not a verdict on either tool; it is not a reproduction of zvec-grep's own comparison.

### Symbol search and localization (zvec-grep, 2026-11-06)

zvec-grep has no references or call graph, so offline it was run only on the two search benchmarks
([source](BENCHMARKS.md#zvec-grep-030-2026-11-06)). Symbol search, 377 queries:

| queries | n | graph-indexer r1 / s@5 / MRR | zvec-grep 0.3.0 (Qwen3) | zvec-grep 0.3.0 (Qwen3, code only) |
|---|---|---|---|---|
| all | 377 | **0.703 / 0.841 / 0.761** | 0.549 / 0.690 / 0.611 | 0.581 / 0.708 / 0.639 |
| held-out | 169 | **0.734 / 0.846 / 0.779** | 0.544 / 0.663 / 0.599 | 0.568 / 0.686 / 0.623 |
| behaviour described in words | 92 | **0.478 / 0.674 / 0.566** | 0.326 / 0.565 / 0.422 | 0.424 / 0.620 / 0.501 |

Localization, 169 real commits:

| system | file Acc@1 | file Acc@5 | fn Acc@5 | fn Acc@10 | fn MRR@10 |
|---|---|---|---|---|---|
| graph-indexer | **0.550** | **0.799** | **0.528** | **0.641** | **0.433** |
| grep (ranked) | 0.485 | 0.769 | 0.514 | 0.627 | 0.374 |
| zvec-grep (Qwen3) | 0.290 | 0.645 | 0.437 | 0.535 | 0.332 |

zvec-grep wins on individual fixtures (gin: symbol-search MRR 0.91 against 0.88; fastapi with code
only: changed-function MRR 0.639 against 0.405); the per-fixture tables are in the source. On commit
subjects a ranked grep is a strong baseline and graph-indexer's lead over it is small (0.433
against 0.374 function MRR).

### graph-indexer alone: speed on larger repositories

3.2.0, 2026-11-15, median of three cold builds, one for Twenty ([source](BENCHMARKS.md#speed-and-size)): nestjs 1.7 s /
14.6 MB, fastapi 1.4 s / 13.9 MB, Twenty (31,634 files, 2,610,431 lines) 43 s / 336 MB. These file
counts differ from the arena rows (documentation is indexed in this table).

## Reproduce

```bash
git clone https://github.com/MaquinaTech/graph-indexer && cd graph-indexer
node bench/fixtures.mjs --only nestjs,fastapi            # pinned public repositories
npm i -g typescript pyright                              # the oracles
node bench/arena/arena.mjs exactness -- --n 150          # TypeScript and Python oracles, every system in systems.json
node bench/arena/arena.mjs speed --repos test/fixtures/nestjs,test/fixtures/fastapi
```

The symbols are drawn by seed (7) from the current index. Since 3.2.0 indexes the `external/`
directories of nestjs, the same seed draws other symbols than the published run of 2026-10-11, so
a re-run scores every tool on a new sample: compare tools within one run, not against the tables
above.

Installation of the other tools, exactly as used for the published numbers:
[BENCHMARKS.md, the arena](BENCHMARKS.md#codegraph-and-codebase-memory-mcp-2026-10-11).
Step by step, with what is and is not reproducible from a clean checkout:
[`bench/arena/CONTRIBUTING.md`](../bench/arena/CONTRIBUTING.md).

## Add your tool, or correct your entry

1. Fork the repository and add an entry to `bench/arena/systems.json` (it holds the published
   entries; `bench/arena/systems.example.json` shows the shape) (`node bench/arena/arena.mjs tools --system NAME --repo DIR` lists what your server offers).
2. Run `arena.mjs tools`, `exactness` and `speed` (commands above).
3. Open a pull request with the entry and the raw output, or use the
   [issue form](https://github.com/MaquinaTech/graph-indexer/issues/new?template=arena-entry.yml) if you would rather we run it.

Maintainers of listed tools can correct their entry (installation, environment variables, which tool
answers "where is X used", the arguments) the same way. We re-run with your recommended
installation. If we still disagree, both numbers and the disagreement are published here.

**Rules**

- Install the tool as its own README recommends, at a pinned version, without the tool's agent
  installer where that rewrites user configuration (for the exactness axis; sessions use each
  tool's installer).
- No tuning to the samples: the symbols are drawn by seed, and every tool in a run is scored on
  the same draw. Do not adapt the entry per symbol. `stopAt` and `ignoreLines` are allowed and are
  public in the entry.
- Prefer held-out samples when your tool learns or is tuned; say which were used for development.
- Report the median answer size in tokens next to accuracy (the harness prints it).
- Report losses. Entries are published with their losses, ours included.

## Invited, not yet measured

| tool | status |
|---|---|
| Serena | measured in agent sessions only (1.7.0, above); not run on the exactness axis. It is an LSP-based MCP server |
| Claude Code's built-in tools (grep, glob, read) | the "Claude Code alone" column above; grep is the baseline in the exactness tables |
| GitNexus | not measured |
| Sourcegraph | not measured |
| LSP-based MCP servers (for example mcp-language-server) | not measured |
| any other tool with an MCP server | welcome |

Names are listed because they are well known; none of them has been run, and no claim is made
about them.

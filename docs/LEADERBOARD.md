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
| Exactness | "Where is this symbol used?", 225 symbols in each of ten repositories, through the tool's own MCP server | the TypeScript compiler, pyright, the Go type checker, the Java compiler, rust-analyzer | [the arena](BENCHMARKS.md#the-arena-of-2026-12-23-seven-tools-ten-repositories) |
| Answer size and time | Median tokens and milliseconds of one answer | the answer text, wall clock | [the arena](BENCHMARKS.md#the-arena-of-2026-12-23-seven-tools-ten-repositories) |
| Speed and size | Cold index time and index size | wall clock, bytes on disk | [the arena](BENCHMARKS.md#the-arena-of-2026-12-23-seven-tools-ten-repositories) |
| Agent sessions | Claude Code with each tool installed, on code questions, refactors and issues | exact answers checked against the compiler; the real fix's tests for issues | [AGENTIC-BENCHMARK.md](AGENTIC-BENCHMARK.md#results) |
| Localization | Does search find the files and functions a real commit touched (query = commit subject) | the commit itself | [BENCHMARKS.md §2](BENCHMARKS.md#2-localization-from-real-commits) |
| Symbol search | Does search find the symbol a developer means (377 queries, 169 held out) | authored expected names, strict | [BENCHMARKS.md §3](BENCHMARKS.md#3-symbol-search) |

Exactness and speed need a tool that can say where something is used; sessions need an installer; localization and symbol search need a search tool (so far only
zvec-grep has been run on them).

**Why oracles and not LLM judges.** A compiler's answer to "what references this declaration" is
a fact, the same on every run and for every tool, and it cannot be argued with or flattered. A
judge model is neither. Where an oracle is blind (a value typed by a library that is not installed), the
line counts for and against nobody, and what is still unfair is written next to the numbers.

## Results

Every row is a measured result already published in the linked section. "n" is the sample. Ties and losses are listed with the wins.

### Exactness, seven tools on ten repositories (2026-12-23)

Two repositories each in TypeScript, Python, Go, Java and Rust, chosen by a written rule and never used to build graph-indexer; symbols drawn from what the judge says is declared. *Exactly right*: the whole list, no use missing and none that is
not one. Everything about how it was done, the results by repository, what was corrected after the first score and what is still unfair is in
[BENCHMARKS.md](BENCHMARKS.md#the-arena-of-2026-12-23-seven-tools-ten-repositories).

All, n = 2,250:

| tool | exactly right (95 %) | precision | recall | F1 (95 %) | median answer | median time |
|---|---|---|---|---|---|---|
| Serena 2.1.0 | 94.6 % (93.7–95.5) | 0.983 | 0.975 | 0.979 (0.968–0.986) | 341 tokens | 280 ms |
| graph-indexer 3.3.0 | 92.8 % (91.8–93.9) | 0.976 | 0.949 | 0.961 (0.943–0.975) | 264 tokens | 36 ms |
| codebase-memory-mcp 0.13.0 | 67.1 % (65.1–69.0) | 0.881 | 0.642 | 0.731 (0.690–0.778) | 96 tokens | 26 ms |
| CodeGraph 1.6.7 | 59.3 % (57.2–61.3) | 0.945 | 0.462 | 0.612 (0.566–0.667) | 63 tokens | <1 ms |
| GitNexus 1.6.12 | 54.4 % (52.4–56.4) | 0.969 | 0.430 | 0.585 (0.539–0.642) | 174 tokens | 5 ms |
| code-review-graph 2.4.0.1 | 52.0 % (50.0–54.0) | 0.686 | 0.375 | 0.447 (0.402–0.507) | 1134 tokens | 112 ms |
| Graphify 0.9.132 | 49.4 % (47.4–51.4) | 0.990 | 0.358 | 0.521 (0.468–0.580) | 171 tokens | 1 ms |
| grep | 54.7 % (52.7–56.8) | 0.102 | 1.000 | 0.179 (0.155–0.218) |  |  |

Functions, methods and types, n = 1,500:

| tool | exactly right (95 %) | precision | recall | F1 (95 %) | median answer | median time |
|---|---|---|---|---|---|---|
| Serena 2.1.0 | 95.0 % (93.9–96.0) | 0.986 | 0.980 | 0.982 (0.973–0.989) | 307 tokens | 280 ms |
| graph-indexer 3.3.0 | 94.9 % (93.7–95.9) | 0.963 | 0.959 | 0.960 (0.936–0.983) | 243 tokens | 43 ms |
| codebase-memory-mcp 0.13.0 | 77.5 % (75.4–79.6) | 0.903 | 0.778 | 0.831 (0.790–0.869) | 96 tokens | 26 ms |
| CodeGraph 1.6.7 | 76.4 % (74.2–78.4) | 0.967 | 0.698 | 0.807 (0.769–0.847) | 69 tokens | <1 ms |
| GitNexus 1.6.12 | 69.1 % (66.9–71.5) | 0.970 | 0.582 | 0.716 (0.676–0.762) | 178 tokens | 5 ms |
| code-review-graph 2.4.0.1 | 71.6 % (69.3–73.7) | 0.689 | 0.607 | 0.603 (0.566–0.654) | 1375 tokens | 101 ms |
| Graphify 0.9.132 | 67.3 % (65.0–69.6) | 0.991 | 0.584 | 0.728 (0.681–0.770) | 227 tokens | 2 ms |
| grep | 62.3 % (59.9–64.8) | 0.187 | 1.000 | 0.295 (0.259–0.351) |  |  |

Constants, variables and fields, n = 750:

| tool | exactly right (95 %) | precision | recall | F1 (95 %) | median answer | median time |
|---|---|---|---|---|---|---|
| Serena 2.1.0 | 93.9 % (92.3–95.3) | 0.982 | 0.974 | 0.977 (0.933–0.986) | 438 tokens | 281 ms |
| graph-indexer 3.3.0 | 88.8 % (86.5–90.9) | 0.997 | 0.920 | 0.954 (0.931–0.970) | 307 tokens | 14 ms |
| codebase-memory-mcp 0.13.0 | 46.1 % (42.8–49.3) | 0.826 | 0.452 | 0.538 (0.487–0.591) | 96 tokens | 25 ms |
| CodeGraph 1.6.7 | 25.2 % (22.4–28.0) | 0.744 | 0.093 | 0.155 (0.125–0.200) | 57 tokens | <1 ms |
| GitNexus 1.6.12 | 24.8 % (22.1–27.6) | 0.954 | 0.215 | 0.330 (0.292–0.381) | 122 tokens | 5 ms |
| code-review-graph 2.4.0.1 | 12.8 % (10.9–14.8) | 0.155 | 0.002 | 0.004 (0.000–0.012) | 553 tokens | 185 ms |
| Graphify 0.9.132 | 13.6 % (11.7–15.7) | 0.387 | 0.014 | 0.027 (0.015–0.041) | 30 tokens | 1 ms |
| grep | 39.5 % (36.5–42.8) | 0.071 | 1.000 | 0.131 (0.107–0.174) |  |  |

- **Serena is first overall**, by 1.8 points. It asks the language servers for each answer; graph-indexer and the other five read the code themselves.
- **graph-indexer is first of the tools with an index of their own**, in all five languages. On functions, methods and types it is level with Serena over the ten repositories, by way of Java: without the two Java ones Serena is ahead there too, 96.8 % against 94.9 %.
- **One rule helps graph-indexer alone.** pyright and rust-analyzer do not follow a call that reaches a method through a base class, so in Python and Rust a line that an answer marks as such counts neither way, and only graph-indexer marks them. With each of them counted as a mistake it would be exactly right in 89.2 % (functions 91.7 %, values 84.4 %), still first of the indexes in the five languages, but not in yt-dlp (69.8 %). All 81 answers are in the two Python repositories (yt-dlp 64, stable-diffusion-webui 17), so there it decides: counted as mistakes, Python falls from 96.0 % to 78.0 %, with codebase-memory-mcp at 77.1 %, and on Python's functions, methods and types graph-indexer (81.7 %) is behind codebase-memory-mcp (87.3 %), code-review-graph (85.3 %), Graphify (84.3 %) and GitNexus (82.0 %).
- **graph-indexer's answers are not the smallest nor the fastest**: codebase-memory-mcp, CodeGraph, GitNexus and Graphify answer with fewer tokens and in fewer milliseconds.
- code-review-graph and Graphify hardly follow constants and fields (recall 0.002 and 0.014).

### Speed and size (2026-12-23)

Cold index, every tool in a new copy of the repository and a new home, in the sandbox, taking turns, with nothing else running: medians of three runs (2026-12-23, Apple M2).

| seconds | tradingagents | gemini-cli | yt-dlp | stable-diffusion-webui | ollama | caveman | termux-app | jadx | claw-code | clash-verge-rev | all |
|---|---|---|---|---|---|---|---|---|---|---|---|
| codebase-memory-mcp 0.13.0 | 1.5 | 12.0 | 3.3 | 1.8 | 14.6 | 5.9 | 1.8 | 4.3 | 3.0 | 2.3 | 51 |
| CodeGraph 1.6.7 | 2.0 | 13.9 | 4.9 | 2.2 | 9.2 | 7.5 | 1.5 | 5.4 | 2.9 | 2.8 | 52 |
| graph-indexer 3.3.0 | 1.8 | 14.0 | 4.1 | 1.7 | 11.7 | 9.4 | 1.4 | 5.2 | 5.5 | 3.5 | 58 |
| Graphify 0.9.132 | 2.6 | 22.1 | 10.9 | 3.7 | 18.6 | 14.9 | 2.4 | 14.0 | 5.0 | 5.1 | 99 |
| code-review-graph 2.4.0.1 | 2.1 | 48.1 | 11.0 | 3.0 | 21.3 | 20.0 | 2.2 | 12.4 | 5.9 | 4.8 | 131 |
| GitNexus 1.6.12 | 10.4 | 45.9 | 13.3 | 10.6 | 44.3 | 33.0 | 8.7 | 22.3 | 13.5 | 12.8 | 215 |
| Serena 2.1.0 | 2.7 | 22.0 | 4.5 | 2.4 | 61.0 | 15.9 | 8.8 | 52.5 | 11.4 | 40.6 | 222 |

| MB on disk | tradingagents | gemini-cli | yt-dlp | stable-diffusion-webui | ollama | caveman | termux-app | jadx | claw-code | clash-verge-rev | all |
|---|---|---|---|---|---|---|---|---|---|---|---|
| codebase-memory-mcp 0.13.0 | 17 | 302 | 60 | 23 | 287 | 117 | 23 | 109 | 56 | 47 | 1041 |
| CodeGraph 1.6.7 | 15 | 202 | 56 | 15 | 165 | 129 | 23 | 124 | 53 | 35 | 817 |
| graph-indexer 3.3.0 | 6 | 94 | 28 | 9 | 77 | 60 | 9 | 38 | 24 | 14 | 360 |
| Graphify 0.9.132 | 3 | 36 | 46 | 11 | 142 | 82 | 17 | 114 | 28 | 19 | 500 |
| code-review-graph 2.4.0.1 | 31 | 981 | 173 | 47 | 543 | 532 | 46 | 297 | 178 | 119 | 2948 |
| GitNexus 1.6.12 | 59 | 537 | 164 | 65 | 523 | 420 | 67 | 227 | 120 | 109 | 2291 |
| Serena 2.1.0 | 12 | 209 | 43 | 12 | 49 | 27 | 6 | 27 | 14 | 5 | 403 |

- **graph-indexer is not the fastest to build**: codebase-memory-mcp and CodeGraph take 14 % and 11 % less over the ten. **Its index is the smallest over the ten**; Graphify's and Serena's are smaller in some of them.
- Serena's figure is its cache of symbols (`project index`); the language servers also read the project again when they start.

### Agent sessions, five languages (q33, 2026-12-23)

Claude Code 2.1.357 with Haiku 5.5, each tool as its installer leaves it; 36 questions about uses and callers of callers on the ten repositories of the arena, twice each. "n" is 72 sessions per row.
Ratios are graph-indexer's session over the row's, paired by question (geometric means), with 95 % intervals. Details, and the four questions left out: [AGENTIC-BENCHMARK.md](AGENTIC-BENCHMARK.md#exact-uses-and-callers-five-languages-four-setups-q33-2026-12-23-40-questions-304-sessions).

| setup | answered exactly | mean F1 | cost of a session | time | tokens | called the tool | graph-indexer's cost over it | graph-indexer's time over it |
|---|---|---|---|---|---|---|---|---|
| graph-indexer 3.3.0 | 67 | .995 | $0.0053 | 9.7 s | 120k | 72 | | |
| codebase-memory-mcp 0.13.0 | **68** | .987 | $0.0088 | 22.1 s | 207k | 19 | 0.62 [0.57, 0.68] | 0.48 [0.41, 0.55] |
| CodeGraph 1.6.7 | 63 | .984 | $0.0098 | 23.5 s | 221k | 26 | 0.56 [0.51, 0.62] | 0.45 [0.38, 0.53] |
| Claude Code alone | 61 | .979 | $0.0081 | 21.9 s | 191k | | 0.68 [0.61, 0.76] | 0.48 [0.41, 0.56] |

- **No difference in exact answers is shown** between graph-indexer and any of the other three.
- Serena, first in exactness, was not in this round.

## Earlier results

With earlier versions of every tool. The exactness and the speed of October are replaced by the above and kept for the record: they were made with two repositories that had been used to build graph-indexer, and with symbols drawn from its own index.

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
node bench/arena/arena.mjs fetch      # the ten repositories at their commits, with Go and Rust dependencies
node bench/arena/arena.mjs truth      # the questions and the judges' answers
node bench/arena/arena.mjs ask        # every tool, every question
node bench/arena/arena.mjs score
node bench/arena/arena.mjs speed
```

What the judges need, how each tool is installed and what is and is not reproducible from a clean checkout:
[`bench/arena/CONTRIBUTING.md`](../bench/arena/CONTRIBUTING.md). The earlier results were made with commands that no longer exist; their sections say how.

## Add your tool, or correct your entry

1. Fork the repository and add an entry to `bench/arena/systems.json`; the shape is in [`CONTRIBUTING.md`](../bench/arena/CONTRIBUTING.md#write-your-entry), and
   `node bench/arena/arena.mjs tools --system NAME --repo DIR` lists what your server offers.
2. Run `arena.mjs ask`, `score` and `speed` for it.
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
  the same draw. One entry answers every question; do not adapt it per symbol, repository or language.
- Prefer held-out samples when your tool learns or is tuned; say which were used for development.
- Report the median answer size in tokens next to accuracy (the harness prints it).
- Report losses. Entries are published with their losses, ours included.

## Invited, not yet measured

| tool | status |
|---|---|
| Claude Code's built-in tools (grep, glob, read) | the "Claude Code alone" column above; grep is the baseline in the exactness tables |
| Sourcegraph | not measured |
| LSP-based MCP servers other than Serena (for example mcp-language-server) | not measured |
| any other tool with an MCP server | welcome |

Names are listed because they are well known; those marked "not measured" have not been run, and no claim is made
about them.

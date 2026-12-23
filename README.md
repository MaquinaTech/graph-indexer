<div align="center">
  <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/logo.jpg" alt="Graph Indexer Logo" width="250" />

  <h1>Graph Indexer</h1>

  <p>
    <em>A live code graph and search engine for AI coding agents, served locally over MCP.</em>
  </p>

  <a href="https://www.npmjs.com/package/graph-indexer"><img src="https://img.shields.io/npm/v/graph-indexer?color=007acc&style=for-the-badge" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/graph-indexer"><img src="https://img.shields.io/npm/dt/graph-indexer?color=4caf50&style=for-the-badge" alt="NPM Downloads"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-22.23.5%2B%20%7C%2024.22.3%2B%20%7C%2026.13.1%2B-brightgreen?style=for-the-badge&logo=nodedotjs" alt="Node.js 22.23.5+, 24.22.3+ or 26.13.1+"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge" alt="License: MIT"></a>
  <a href="https://github.com/MaquinaTech/graph-indexer/stargazers"><img src="https://img.shields.io/github/stars/MaquinaTech/graph-indexer?style=for-the-badge&color=f5c518" alt="GitHub stars"></a>
</div>

<p align="center">
  <a href="https://insiders.vscode.dev/redirect/mcp/install?name=graph-indexer&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22--prefix%22%2C%22%2F%22%2C%22graph-indexer%403%22%2C%22serve%22%5D%7D"><img src="https://img.shields.io/badge/VS_Code-Install_graph--indexer-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install in VS Code"></a>
  <a href="https://insiders.vscode.dev/redirect/mcp/install?name=graph-indexer&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22--prefix%22%2C%22%2F%22%2C%22graph-indexer%403%22%2C%22serve%22%5D%7D&quality=insiders"><img src="https://img.shields.io/badge/VS_Code_Insiders-Install_graph--indexer-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install in VS Code Insiders"></a>
  <a href="https://cursor.com/en-US/install-mcp?name=graph-indexer&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIi0tcHJlZml4IiwiLyIsImdyYXBoLWluZGV4ZXJAMyIsInNlcnZlIl19"><img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="Add graph-indexer to Cursor" height="20"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/demo.svg" alt="graph-indexer on Flask: grep -w redirect returns 95 lines in 31 files; graph-indexer binds 12 calls in 6 files to flask.redirect, lists them with their enclosing functions and leaves none unresolved" width="100%" />
</p>

<br />

## What it does

Graph Indexer parses your repository with tree-sitter and keeps a structural index of it: every definition, every
reference bound to the definition it actually points at, the call graph, inheritance, imports, and which tests exercise
what. Coding agents (Claude Code, Cursor, VS Code Copilot, Codex, Gemini CLI, OpenCode, Kilo Code, Junie, Zed, Devin, …)
ask it, through [Model Context Protocol](https://modelcontextprotocol.io) tools and the CLI, what a text search cannot
answer exactly: where something really is used, who calls it, what a change to it reaches.

- **Answers are exact, not guesses.** `find_references` binds each use through scopes,
  imports and inferred receiver types, so it lists the callers of *this* `get` and not of every
  method named `get`. Measured against the TypeScript compiler it finds 96% of the real
  references at 99.7% precision; grep finds them buried among seven false hits for each real one.
- **Answers are never stale.** The index re-syncs with the files on disk before every answer,
  including edits the agent made a second ago, so line numbers and call graphs are current. An
  index that was updated holds the facts of one built from scratch: replaying 870 real commits of
  nine repositories through the update path, file by file in either order, leaves no difference.
- **Answers are small.** A tool reply is typically 400–1,500 tokens: the right function with
  line numbers, not a 2,000-line file.
- **Nothing to set up.** Zero dependencies, no native builds, no model downloads, no network,
  no service to install. The tree-sitter runtime and 16 grammars ship as WebAssembly inside the
  package. The MCP server keeps the index open while the agent runs; with hooks and no server, a
  resident process started on demand does the same so hooks and CLI queries answer in about
  0.1 s, and exits after 30 idle minutes (`GRAPH_INDEXER_RESIDENT=0` turns it off).

## Benchmarks at a glance

The last number is a blind reading by a model, a sample of it checked against the code; every other is graded by the compiler or type checker of
the language, or by the hidden tests of a real fix. [Measured results](#measured-results) has the details.

- **Exact where other code tools guess.** Asked where ~150 random symbols are used, graph-indexer's
  list is entirely right for 91–93% of them; CodeGraph's for 48–51%, codebase-memory-mcp's for
  32–49%, grep's for 26–38%.
- **The code tool agents actually use.** In real Claude Code sessions with each tool installed
  by its own installer, the agent called graph-indexer in 19 of 19 code questions and refactors
  (CodeGraph 0, codebase-memory-mcp 0, Serena 2), and it was the only setup that answered all 11
  code questions exactly, at the lowest cost.
- **It lets a small local model do the job.** Qwen3.5-9B on a Mac mini answered 6 of 6 code
  questions exactly with graph-indexer 3.2 and 4 of 6 without it, with 38% fewer tokens, a third
  less time and almost no grep.
- **Cheaper and faster for cloud models too.** Claude Haiku 5.5 answers code questions with it at
  0.88 of the cost and 0.78 of the time of Claude Code alone; earlier rounds measured 0.44 of the
  cost of grep with a larger model, and a quarter of the cost when the question is handed to the
  structural helper.
- **Fast and small.** nestjs (1,641 files) indexes in 1.9 s into 13 MB; CodeGraph takes 3.2 s and
  48 MB, codebase-memory-mcp 12 s and 28 MB.
- **More complete changes, from a reminder and not from the index.** Five fixed lines given to Claude Code (Sonnet 5.6) when it was
  about to finish settled 54% of what a maintainer would still ask for, on 102 real commits of 17 repositories never used to build this, for 17%
  more cost. With what the history and the index of the repository point to added, 47%: so `init` installs
  [the reminder alone](#the-review-at-the-end-of-a-change).

<p align="center">
  <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/benchmarks/vs-tools.png" alt="graph-indexer against CodeGraph, codebase-memory-mcp, Serena, zvec-grep and grep: precision and exact answers against the compiler on nestjs and fastapi, code questions answered in real agent sessions and their cost, index time and size, symbol search and commit localization" width="100%" />
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/benchmarks/qwen-9b.png" alt="Qwen3.5-9B on a Mac mini with and without graph-indexer: 6 of 6 questions answered exactly against 4 of 6, 38% fewer tokens, 34% less time, no wrong or missed callers" width="100%" />
</p>

## Quick start

Requires **Node.js 22.23.5+, 24.22.3+ or 26.13.1+** (the built-in `node:sqlite`, and the November 2026
Node.js security releases, which fix CVE-2026-123864 and others).

```bash
cd your-repo
npx -y --prefix / graph-indexer@3 init    # wires the MCP server into the agents it detects
npx -y --prefix / graph-indexer@3 index   # optional: build the index now (the server also does it on start)
```

`--prefix /` makes npx run the published package even in a repository that ships its own
`node_modules/graph-indexer`. On Windows `/` is `C:\`, where any user may create a `node_modules`,
so use your own profile there (`--prefix %USERPROFILE%`); `init` does this by itself, and so should
the one-click buttons above on Windows: after installing, replace `/` in the server's `--prefix`
with your profile folder.

`init` writes project-level MCP configuration for the agents it finds (`.mcp.json` for Claude
Code, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, `opencode.json` for
OpenCode and Kilo Code, `.junie/mcp/mcp.json`, `.zed/settings.json`; it prints the Codex TOML
and Devin's server entry), merges instead of overwriting other servers, adds `.graph-indexer/`
to `.gitignore`, and adds a short block to `CLAUDE.md` / `AGENTS.md` on what to ask the index.
For Claude Code it also writes a structural helper, `.claude/agents/code-structure.md`: a
read-only sub-agent on a small model that answers call-site, caller, subclass and impact
questions from the index, so the main agent can hand them off and get back only the list (the
Claude Code plugin ships it too (`integrations/claude-code`; the full plugin with hooks is `integrations/claude-code-local`)).

It also writes two Claude Code hooks to `.claude/settings.json`: one that notes where a session starts and says nothing,
and one that reminds Claude Code, once, to go over a change to the code before it finishes. Your own hooks stay as they are, and a settings file it cannot read is left
alone, with what to add printed. Flags: `--agents claude,cursor,vscode,gemini,codex,opencode,junie,zed,devin`, `--all`,
`--local` (use this checkout instead of `npx`), `--dry-run`, `--no-instructions`, `--no-helper`, `--no-hooks`; `--hooks`
adds the OpenCode / Kilo Code plugin, which appends context to their tool output.

In Claude Code (2.1.275 or later), the plugin installs in one step:

```text
/plugin install graph-indexer --marketplace MaquinaTech/graph-indexer
```

<details>
<summary>Manual configuration</summary>

Any MCP client can run the server over stdio:

```json
{
  "mcpServers": {
    "graph-indexer": { "command": "npx", "args": ["-y", "--prefix", "/", "graph-indexer@3", "serve", "--repo", "/path/to/repo"] }
  }
}
```

VS Code uses `"servers"` instead of `"mcpServers"` and `"type": "stdio"`. Codex CLI
(`~/.codex/config.toml`):

```toml
[mcp_servers.graph-indexer]
command = "npx"
args = ["-y", "--prefix", "/", "graph-indexer@3", "serve", "--repo", "/path/to/repo"]
```

Without `--repo` the server indexes the folder the client says is open (MCP roots), else the git
repository containing its working directory; it never indexes the home directory or the filesystem
root (`GRAPH_INDEXER_REPO` also works).
</details>

## The tools

`npx graph-indexer init` ends with an example from your own repository: a method that shares its
name with other definitions, what grep returns for that name, and the calls the index binds to
that one definition (`npx graph-indexer demo` shows it again).

| Tool | Use it to | Typical reply |
|---|---|---|
| `explore` | start a task or bug in code you have not read, in one call | the most relevant definitions with their code, who calls them, overrides and subclasses, where the names they use are defined and the tests to run with the command — inside a token budget, naming what it left out |
| `explore` + routes | ask about an endpoint ("what happens on POST /owners/42/edit") | the handler the framework registers for it — FastAPI, Flask, NestJS, Spring, Express/Fastify/Koa/Hono, Gin/Echo/chi; `npx graph-indexer routes` lists them all |
| dependency injection | look up a NestJS or Spring class, interface or token (`find_references`, `explore`) | what an injection point receives — NestJS: the `provide: TOKEN, useClass/useFactory/…` or `ClientsModule` registration of an `@Inject(TOKEN)`; Spring: the bean of an `@Autowired`/constructor/`@Bean` parameter, chosen by `@Qualifier`, `@Primary` and name, Feign, Spring Data and MyBatis proxies named as such — and where a provider is injected, which neither the type checker nor grep for the type connects; `npx graph-indexer inject` lists them all |
| ORM models | look up a model (`find_references`, `explore`; `npx graph-indexer models`) | its table, the migrations that touch it, and for Prisma the client calls (`prisma.user.findMany`) that only the generated client types — Prisma, Django, SQLAlchemy/SQLModel, TypeORM |
| `read_code` | read symbols, line ranges or files — several per call — without searching for what they use | code with line numbers, then where each name it uses is defined (file:line and signature); who uses a symbol and which tests reference it; a long file's outline |
| `search_text` | grep any text across the repository (code, config, docs) | grep lines with the enclosing definition and, for identifiers, the definition each match refers to; where the definition is when the search missed it |
| `search_code` | find where a behaviour or identifier lives (natural language or names); `queries: [...]` asks for several phrasings at once | ranked symbols with location, signature, doc line and matching lines; for a question about docs, design or the reason for something, the Markdown sections that answer it |
| `find_references` | see every use before renaming or changing a signature | uses grouped by file, enclosing function, confidence, calls through base types marked |
| `call_graph` | trace callers and callees across files | a tree with locations and confidence |
| `change_impact` | get the blast radius of a change, or of your uncommitted diff | transitive dependents by distance, tests to run, files and functions that past commits changed with it, risk |
| `check_changes` | verify uncommitted edits without building | syntax errors introduced, calls that no longer fit, removed or renamed names still in use (types, constants and attributes as well as calls), the same method still declared in a supertype or subtype, the tests to run |
| `outline` | see a file's structure, or a map of a directory or the repo | for a file, signatures and line ranges; for a map, every indexed file that holds code with its main definitions when they fit the token budget, otherwise every directory with its most central files |
| `rename_symbol` | rename a function, method, class or field everywhere it is used, in one step | the edits by file (definition, uses, imports and exports, overrides that must keep matching), written all or none with `apply: true`; what it could not bind for sure, listed and left alone |

Every tool is read-only except `rename_symbol`, which lists its edits and writes them only when
called with `apply: true` (`graph-indexer serve --read-only` turns that off). Replies are plain
text, capped, best result first, and end with a hint for the next step. Example, on [gin](https://github.com/gin-gonic/gin):

```text
> search_code("where are trusted proxies checked")
3 results for "where are trusted proxies checked" (of 55 candidates):
1. Engine.isTrustedProxy — method · gin.go:445-455
   func (engine *Engine) isTrustedProxy(ip net.IP) bool
   isTrustedProxy will check whether the IP address is included in the trusted list according to Engine.trustedCIDRs
   446: if engine.trustedCIDRs == nil {
   449: for _, cidr := range engine.trustedCIDRs {
2. Engine.isUnsafeTrustedProxies — method · gin.go:433-435
…

> change_impact(symbols: ["Engine.isTrustedProxy"], depth: 2)
Impact of changing Engine.isTrustedProxy
dependents: 9 symbols in 3 files (non-test)
  distance 1 (3):
    Context.ClientIP  context.go:771-806
    Engine.isUnsafeTrustedProxies  gin.go:433-435
    Engine.validateHeader  gin.go:458-477
  distance 2 (6):
    LoggerWithConfig  logger.go:203-270  [high]
    Engine.Run  gin.go:376-388  [high]
…
tests to run (1 file):
    context_test.go: TestRemoteIPFail, TestContextClientIP
often changed together (git): context.go (14/42), context_test.go (10/42), …
risk: medium (9 dependents, 1 test files)
```

**Search by meaning (optional).** `npx graph-indexer semantic install` downloads a 32 MB static code
embedding model (potion-code-16M-v2, MIT, pinned and checksummed); with `GRAPH_INDEXER_SEMANTIC=1`
search also ranks definitions by meaning, in plain JavaScript and without network access. It helps
queries written in words (top-5 success 0.674 → 0.728) and not the localization of real commits,
so it is off by default ([measurements](docs/BENCHMARKS.md#3-symbol-search)).

Every reference carries a confidence: **exact/high** means it was bound through a scope,
import or inferred receiver type; **likely/possible** means only the name matched. Footers
report same-name call sites that could not be bound, so an agent knows when to double-check
with grep.

## Measured results

All numbers come from scripts in [`bench/`](bench) on public repositories pinned to exact
commits; [docs/BENCHMARKS.md](docs/BENCHMARKS.md) has the methodology and how to reproduce them.

### The review at the end of a change

When Claude Code is about to finish a session that changed code, the hook that `init` installs asks it, once, to go over the change: the request,
sentence by sentence, and the tests, documents, translations, changelogs and configuration that go with it. The words are
[fixed](bench/changes/generic_stop.mjs) and nothing of the repository is in them. That is what came out of measuring them against notices that did have it.

102 real commits, drawn at random from 17 public repositories never used while building this. Claude Code with Sonnet 5.6 makes the change once, and goes on
from where it ended with each notice; Opus 5.6 reads, without knowing which is which, what a maintainer would still ask for and what each one
settled. The protocol was fixed before the first session.

| notice | settled, of what was missing | faults added, weight a task | cost of the session |
|---|---|---|---|
| **the fixed reminder**: what `init` installs | **54%** | 0.18 | ×1.17 |
| the reminder, and what the history and the index point to | 47% | 0.16 | ×1.18 |
| a shorter reminder, and what they point to | 35% | 0.08 | ×1.13 |

- **What the history and the index know adds nothing with this model**: net of faults, −0.15 a task [−0.29, −0.005] after the whole reminder, −0.34
  [−0.57, −0.11] after the shorter one.
- What was missing is mostly small: 400 of the 441 things listed would be mentioned and not hold the merge.
- **The index does not make changes better by itself.** Installed whole, then with the shorter notice, its changes could not be told from those of Claude Code
  alone (69 of the tasks, cost ×1.05), and in 65 of those sessions the agent asked the index nothing. The install with today's reminder has not been measured whole.
- **A smaller model did gain from those facts.** With Haiku 5.5, on 82 commits of 14 other repositories, the review that named them had made the more complete change in 40 and
  Claude Code alone in 15 (27 even), at 1.4 times the cost; in development the reminder alone did about half of that. They are gone all the same: one
  text for every model, and the larger one gains nothing from them.
- **Version 3.3.0 made changes less complete than no tool** in that same test: they covered every file of the commit in 57% of the tasks, against 66%
  (p .015). It spoke while the agent worked: a map at the start, notes after searches, reads and edits. That is gone too.

The protocols, every row and the scripts that give these figures are in [bench/changes](bench/changes); the whole results, with what was tried on the way, in
docs/AGENTIC-BENCHMARK.md: [Sonnet 5.6](docs/AGENTIC-BENCHMARK.md#the-review-on-a-larger-model-against-a-fixed-reminder-2026-12-22-102-tasks-400-sessions),
[Haiku 5.5](docs/AGENTIC-BENCHMARK.md#the-review-at-the-end-of-a-change-final-2026-12-22-82-tasks-328-sessions).

### What the index answers

**References vs the TypeScript compiler.** For 400 randomly sampled functions, methods, classes
and interfaces of nestjs, the references each system reports are compared with the compiler's
own `findReferences` (import lines and declarations excluded):

| | precision | recall | F1 |
|---|---|---|---|
| graph-indexer `find_references` | **0.997** | **0.962** | **0.979** |
| same-name references (no binding) | 0.252 | 0.975 | 0.400 |
| grep for the name | 0.128 | 0.993 | 0.227 |

For 400 properties and fields of the same packages — used mostly as keys of object literals and
in destructurings, where no `x.member` is written — precision is 0.995 and recall 0.791 (before
3.3.0: 0.968 and 0.344; grep: precision 0.035).

*Dispatch semantics: calls through a base class or interface count, calls to sibling overrides
do not. Against the compiler's full rename set (sibling overrides included) recall is 0.925. The
fixture has no `node_modules`, so library-typed values are invisible to the compiler: precision is
a lower bound.* The same measurement against the Go type checker (gin, caddy, nats-server) gives
precision 0.992–1.000 and recall 0.978–0.983, against the Java compiler (spring-petclinic,
jsoup, Commons Collections) 0.991–1.000 and 0.904–0.995, against pyright (six Python
repositories) 0.954–0.999 and 0.970–0.998, and against rust-analyzer (serde_json, ripgrep, tokio)
0.990–0.993 and 0.906–0.948; grep's precision there is 0.01–0.61. On three repositories nobody
had looked at while this was built (gson, urllib3, arrayvec) precision is 0.964–0.991 and recall
0.759–0.987.
In the server of Twenty, an open-source CRM monorepo (28,512 files), precision is 0.999 and
recall 0.924; grep's precision is 0.009.

**Against other code-intelligence tools.** The same question, "where is this used", put to each
tool through its own MCP server, installed as its README recommends, on ~150 random symbols per
repository and graded by the compiler's references (*exact set*: the symbol's whole list is right):

| | nestjs precision | nestjs exact set | fastapi precision | fastapi exact set | cold index, nestjs | index size |
|---|---|---|---|---|---|---|
| graph-indexer | **0.993** | **0.913** | **0.997** | **0.927** | **1.9 s** | **13.2 MB** |
| CodeGraph 1.6.2 | 0.743 | 0.510 | 0.652 | 0.480 | 3.0–3.3 s | 47.8 MB |
| codebase-memory-mcp 0.11.0 | 0.559 | 0.322 | 0.929 | 0.493 | 11.8–12.1 s | 27.8 MB |
| grep | 0.140 | 0.255 | 0.273 | 0.380 | | |

In real Claude Code sessions (Sonnet 5.5, 11 new code questions and 8 refactors on nestjs, each
tool installed by its own installer), graph-indexer was called in all 19 sessions and answered
every question exactly; CodeGraph and codebase-memory-mcp were never called, Serena twice. Cost of
a code question against Claude Code alone:

| | questions answered exactly | cost of a question | graph-indexer's cost against it |
|---|---|---|---|
| graph-indexer | **11 / 11** | **0.92** (0.85–0.99) | |
| Serena 1.7.0 | 9 / 11 | 1.05 (1.02–1.09) | 0.87 (0.79–0.95) |
| codebase-memory-mcp 0.11.0 | 10 / 11 | 1.16 (1.10–1.24) | 0.79 (0.73–0.85) |
| CodeGraph 1.6.2 | 10 / 11 | 1.42 (1.33–1.53) | 0.65 (0.60–0.69) |
| Claude Code alone | 9 / 11 | 1 | |

On the refactors graph-indexer cost 0.74 of CodeGraph's sessions, 0.91 of codebase-memory-mcp's
and 0.93 of Serena's. [Details](docs/BENCHMARKS.md#codegraph-and-codebase-memory-mcp-2026-10-11).

**Localization from real commits.** 169 focused commits of five repositories are replayed: the
commit subject is the query, the files and functions it changed are the answer, and the index is
rolled back to the parent commit first.

| | file Acc@1 | file Acc@5 | function Acc@5 | function MRR@10 |
|---|---|---|---|---|
| graph-indexer `search_code` | **0.550** | **0.799** | **0.528** | **0.433** |
| grep, files ranked by idf-weighted hits | 0.485 | 0.769 | 0.514 | 0.374 |
| BM25 over the same index | 0.373 | 0.722 | 0.401 | 0.290 |

**Symbol search.** 377 hand-written queries over nine repositories in eight languages, scored
strictly at symbol level: rank-1 0.703 and MRR 0.760. On the 169 held-out queries (never used
for tuning) MRR is 0.773.

**Against zvec-grep 0.3.0** (hybrid BM25 + vector search, with its default embedding model,
Qwen3-Embedding-0.6B, run on the same Mac): on the same 377 queries its best setting, code only,
reaches rank-1 0.581 and MRR 0.639 (graph-indexer 0.703 and 0.761); on the 169 commits it puts
the changed file first in 0.420 of them (graph-indexer 0.550, ranked grep 0.485). It has no
references or callers. On 11 code questions in Claude Code sessions (Haiku 5.5), graph-indexer
answered all 11 at 0.73 of zvec-grep's cost; with zvec-grep installed one caller was missed.
[Details](docs/BENCHMARKS.md#zvec-grep-030-2026-11-06).

**Agents.** The same model gets the same task with built-in tools only, with graph-indexer added,
or with graph-indexer instead of grep, and an oracle it never sees grades the result: the
TypeScript compiler or the Go type checker for code questions and multi-site refactors, the
hidden tests of the real fix for issues reported after the model's training cutoff.

| Model and round | Code questions answered exactly | Cost | Time |
|---|---|---|---|
| Qwen3.5-9B on a Mac mini, 3.2 (6 questions) | **6 / 6** against 4 / 6 with no index | 0.62 of the tokens | 0.66 |
| Claude Haiku 5.5, 3.2 (11 questions, 2 runs each) | 22 / 22, as without it | **0.88** (0.80–0.97) | **0.78** (0.66–0.90) |
| Claude Code as `init` installs it (12 questions, 252 runs) | **12 / 12** against 8–9 / 12 | 0.80 | 0.65 |
| fourth round, against grep alone (19 tasks, 122 runs) | all | **0.44** (0.32–0.67) | 0.37 |
| a smaller model, against grep alone | **7 / 7** against 5 / 7 | 0.26 (0.18–0.50) | 0.32 |
| Go, caddy (57 sessions) | **14 / 14** against 13 / 14 | 0.87 | |

- **The misses without it are the questions that need callers of callers**, which grep cannot
  follow and graph-indexer answers in one `call_graph` call.
- **With Qwen3.5-9B** graph-indexer 3.2 also removed every wrong or missed caller (0 against 3
  across the 6 questions), cut the uncached tokens a local model must prefill from 48k to 29k per
  question, and replaced 14 greps per question with 0.2.
- **Handed to the structural helper** `init` installs, 24 new code questions were answered as
  exactly as by a general-purpose sub-agent with grep (20 of 24 each), at 0.24 of the cost
  (0.18–0.33) and 0.28 of the time, with about 170 tokens handed back instead of the 23k a lookup
  adds to the asking agent's context.
- **Multi-site refactors** cost 0.81 (0.73–0.89) of grep's over three rounds, 0.69 (0.56–0.87)
  with the smaller model, and in Go 0.81 of the cost in half the time.

The rounds, with every task, run and the cases where graph-indexer does not help, are in
[docs/AGENTIC-BENCHMARK.md](docs/AGENTIC-BENCHMARK.md).

**After an edit.** `check_changes` is measured on real commits applied in part — the definition
changed, its users elsewhere not yet. On 120 held-out commits of ten repositories, with 288
files a developer had to follow a change into, it points into 62% of them, and reports the
developer's finished change as broken in 2 commits (3.1.0: 55% and 18). The rename behind
`rename_symbol` and `graph-indexer rename`, run alone on the 17 rename tasks of the agent
benchmark and graded by the TypeScript compiler and the Go type checker, solved 15 at the first
run and all 17 after one fix to the Go engine
([docs/BENCHMARKS.md](docs/BENCHMARKS.md#check-on-changes-left-half-done)).

**Speed.** A full index of nestjs (1,703 files, 102k lines) takes 1.7 s; afterwards only changed
files are re-parsed. Warm tool calls take 1–4 ms for the graph tools, about 30 ms for search and
18 ms for a repository outline.

### The benchmark is open

Any code-intelligence tool with an MCP server can be scored against the same compiler and
type-checker oracles, with the same samples, answer-size and speed measurements, in a few commands.
[docs/LEADERBOARD.md](docs/LEADERBOARD.md) has every result, with the losses next to the wins.
Maintainers can add their tool or correct their entry ([bench/arena/CONTRIBUTING.md](bench/arena/CONTRIBUTING.md),
or the "Add or correct a tool in the arena" issue form): it is re-run with their recommended
installation, and disagreements are published next to the numbers.

## How it works

1. **Parse.** tree-sitter (WebAssembly) with one query per language extracts definitions,
   references (calls, instantiations, types, inheritance, decorators, values, member reads),
   imports and type evidence.
2. **Infer types locally.** Receiver types come from annotations, initialisers, `new`/casts,
   return types (declared or inferred from `return` statements), fields and constructor-injected
   dependencies, collections (`xs[i]`, `for x of xs`, `xs.forEach(x => …)`, `list.get(0)`),
   optionals and wrappers (`Foo | undefined`, `Optional[Foo]`, `Promise<Foo>`, `Arc<Mutex<Foo>>`),
   across closures and access chains.
3. **Resolve.** Each reference is bound by a ladder: lexical scope → enclosing type and its
   bases → same file → explicit import (barrels, tsconfig paths, workspaces, Go modules, Python
   packages, Rust crates, C includes) → package → global, and labelled with a confidence.
4. **Store.** SQLite (WAL) with per-file ownership of facts, stable symbol ids across edits,
   FTS5 indexes over symbols and files. The index rebuilds itself when graph-indexer is upgraded.
5. **Stay fresh.** A file watcher plus periodic stat sweeps re-index changed files before any
   answer, and files are re-validated right before their lines are rendered.
6. **Rank.** Search fuses exact/qualified name matches, BM25F over name, signature, doc, path and
   body, file-level relevance and a small concept thesaurus, then applies interpretable priors
   and PageRank centrality. Weights were tuned on a tuning split only. For a described change it
   also reads what the commits that changed each function said (one walk of the git history).

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes each part in detail.

## Languages

Every language gets definitions, outlines, search and edit checks. How far references are bound
differs, and is stated rather than implied:

| Level | Languages | What it means |
|---|---|---|
| **Verified** | TypeScript/TSX, Go, Java, Python, Rust | references measured against the language's own compiler or type checker on three or more real repositories ([docs/BENCHMARKS.md](docs/BENCHMARKS.md)): TypeScript 0.997 precision / 0.962 recall (nestjs), Go 0.992–1.000 / 0.978–0.983 (gin, caddy, nats-server), Java 0.991–1.000 / 0.904–0.995 (spring-petclinic, jsoup, Commons Collections), Python 0.954–0.999 / 0.970–0.998 against pyright (fastapi, flask, requests, httpx, rich, click), Rust 0.990–0.993 / 0.906–0.948 against rust-analyzer (serde_json, ripgrep, tokio) |
| **Resolved** | JavaScript, C#, Vue and Svelte components (`<script>` as TypeScript; template tags as uses of the components imported) | scopes, imports and receiver types inferred from declarations, annotations and constructors; no compiler oracle yet |
| **Scoped** | Kotlin, Scala, C, C++, Ruby, PHP | scopes, imports/includes and packages; less type inference, so more calls stay unbound or by name |
| **Symbols** | Bash, CSS/SCSS/Less | definitions, outlines and search; references by name |

Each answer marks how a reference was bound (`exact`, `likely`, `possible`) and says when a list is
complete, whatever the level.

How much of the code the parser reads, measured on public repositories (68,000 files in 46
repositories: the fixtures, the agent benchmark's repositories, okhttp, kotlinx.coroutines,
nowinandroid, Exposed, spring-boot, cats, Play and Jellyfin):

| | files with a region the parser cannot read |
|---|---|
| TypeScript, TSX, JavaScript, Python, Java, Kotlin, Scala, C#, Rust, Go, Ruby, PHP | 0–0.2% (test data with deliberate syntax errors, `typeof import()` in type arguments, Python 3.15 unpacking comprehensions) |
| Bash | 4% (zsh completion scripts) |
| C, C++ | 39% of files, 15% of lines: macros inside declarations (`void (CJSON_CDECL *fn)(…)`); the functions themselves are kept |
| SCSS, Less | about half of the files: they are read with the CSS grammar, which does not know nesting, `#{…}` or mixins |

Where a symbol's name occurs in code the parser could not read, `find_references` and
`call_graph` say so and name the lines, instead of reporting the list as complete.

## Command line

The CLI runs the same tools, which is handy for scripts and for checking what an agent sees:

```text
graph-indexer init [--repo DIR] [--agents …] [--all] [--local] [--dry-run] [--no-hooks] [--no-instructions] [--no-helper] [--hooks]
graph-indexer serve [--repo DIR]            MCP server on stdio
graph-indexer index [--repo DIR]            build or update the index
graph-indexer status [--repo DIR]
graph-indexer search <query> [--path P] [--kind K] [--limit N]
graph-indexer symbol <name> [--no-code]
graph-indexer refs <name> [--kind call|type|inherit|new|value|decorator] [--no-tests] [--format mermaid|json]
graph-indexer callgraph <name> [--direction callers|callees|both] [--depth N] [--format mermaid|json]
graph-indexer impact [<symbol>…] [--files x,y] [--diff] [--depth N] [--format mermaid|json]
graph-indexer check [--files x,y] [--base REV] [--format mermaid|json]
graph-indexer viz [symbol] [--out file.html] [--no-open]
graph-indexer rename <symbol> <new-name> [--write] [--min-confidence exact|high]
graph-indexer outline [path] [--focus TEXT] [--max-tokens N]
```

The index lives in `<repo>/.graph-indexer/` (git-ignored). It contains excerpts of your code, so
treat it like the repository itself.

### See it

`graph-indexer viz` opens a local page (127.0.0.1, a random token, nothing leaves the machine) with
the map of the repository and, for a symbol, how grep and the index read it and what a change to it
reaches; `--out file.html` writes the same page as one file. In MCP clients that show apps (Claude,
VS Code, ChatGPT, Goose), the reference, call-graph, impact and check tools show the same views next
to their answer, at no extra token cost. `--format mermaid` prints any of them as a Mermaid chart.

### On pull requests

A GitHub Action comments on each pull request what the change breaks or should be reviewed, who
depends on the changed files and which tests cover them, and updates the comment on every push:

```yaml
on: pull_request
permissions: { contents: read, pull-requests: write }
concurrency: { group: "graph-indexer-${{ github.event.pull_request.number }}", cancel-in-progress: true }
jobs:
  impact:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 }
      - uses: MaquinaTech/graph-indexer@v3
        # with: { fail-on: breaks }   fail the job when a use the index sees is broken, or the check could not look at everything
```

It runs from the action's own copy (no download, no dependencies) and needs no secret. On pull
requests from forks GitHub grants no write token, so the report goes to the job summary.

## Privacy and security

Everything runs locally. graph-indexer makes no network calls, runs no code from the repository
it indexes (the only subprocesses are read-only git commands, listed in [SECURITY.md](SECURITY.md)), talks
to the agent over stdio only, and reads nothing outside the repository (tool paths are resolved through the index, and
symlinks that point out of it are ignored) but, for the reminder at the end, which tools the session's own transcript says it
called. See [SECURITY.md](SECURITY.md).

## Upgrading from 2.x

Version 3 is a rewrite; see the [changelog](CHANGELOG.md). In short: the tools changed
(`read_code`, `search_text`, `search_code`, `find_references`, `call_graph`, `change_impact`,
`check_changes`, `outline`), the
embedding, Ollama, reranker and daemon options are gone (search is lexical plus graph and needs
no model), grammars are bundled instead of installed on first use, and Node.js 22.5+ is required.
Re-run `npx -y --prefix / graph-indexer@3 init` to update agent configuration; old `.graph-indexer/` contents are
replaced automatically.

## License

[MIT](LICENSE). "graph-indexer" and the logo are trademarks of MaquinaTech; see
[TRADEMARK.md](TRADEMARK.md).

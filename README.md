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
  method named `get`. On ten repositories it had never seen, in five languages, 93% of its lists
  are exactly right, with the compiler as judge; the best of the other code indexes gets 67%.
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

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/benchmarks/arena-dark.svg">
    <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/benchmarks/arena-light.svg" alt="Where is this used, answered exactly right, in percent of 2,250 questions on ten repositories: graph-indexer 93, codebase-memory-mcp 67, CodeGraph 59, grep 55, GitNexus 54, code-review-graph 52, Graphify 49" width="100%" />
  </picture>
</p>

- **The most exact of the code indexes measured.** 2,250 questions on ten repositories chosen by a written rule and
  never used to build it, put to the six most starred tools of this kind, each through its own MCP server. The compiler or type
  checker of the language says what is right. graph-indexer is first of the indexes in all five languages.
- **Close to the language servers, in a fraction of the time and with none of them installed.** Serena asks gopls, rust-analyzer, pyright
  and the like for each answer and is still ahead: 94.6% exactly right against 92.8%, 280 ms against 36 ms. On functions and types they are level,
  95.0% against 94.9%, with [Java in our favour and the other four in theirs](docs/LEADERBOARD.md).
- **Claude Code sessions a third cheaper, in half the time.** On 36 questions about uses and callers in those ten repositories
  (Haiku 5.5, 288 sessions), a session with graph-indexer cost 0.68 of one without an index and 0.56 to 0.62 of one with CodeGraph or
  codebase-memory-mcp. All four setups answered nearly everything right: [no difference in accuracy is shown](docs/AGENTIC-BENCHMARK.md#exact-uses-and-callers-five-languages-four-setups-q33-2026-12-23-40-questions-304-sessions).
- **It finds the code a change needs.** Given only the subject of a past commit, it has a function that the commit changed among its
  first five for 63% of 142 real commits; a well-ranked grep, for 51%.
- **It lets a small local model do the job.** Qwen3.5-9B on a Mac mini answered 6 of 6 code questions exactly with graph-indexer 3.2
  and 4 of 6 without it, with 38% fewer tokens and a third less time.
- **More complete changes, from a reminder.** Five fixed lines, given to Claude Code (Sonnet 5.6) when it is about to finish, settled 54%
  of what a maintainer would still ask for, on 102 real commits, for 17% more cost. `init` installs
  [the reminder](#the-review-at-the-end-of-a-change).

[Measured results](#measured-results) has the details, and [docs/LEADERBOARD.md](docs/LEADERBOARD.md) every result, the ones graph-indexer loses included.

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
sub-agent on a small model, told to change nothing, that answers call-site, caller, subclass and impact
questions from the index, so the main agent can hand them off and get back only the list (the
Claude Code plugin ships it too).

It also writes two Claude Code hooks to `.claude/settings.json`: one that notes where a session starts and says nothing,
and one that reminds Claude Code, once, to go over a change to the code before it finishes. Your own hooks stay as they are, and a settings file it cannot read is left
alone, with what to add printed. Flags: `--agents claude,cursor,vscode,gemini,codex,opencode,junie,zed,devin`, `--all`,
`--local` (use this checkout instead of `npx`), `--dry-run`, `--no-instructions`, `--no-helper`, `--no-hooks`; `--hooks`
adds the OpenCode / Kilo Code plugin, which appends context to their tool output. Run it again after an upgrade: it updates
its own block and entries, keeps what you added around them, and ends with an error if something could not be written.

One hook is opt-in and `init` does not add it: `hook prompt`, for Claude Code's
`UserPromptSubmit`. Before the agent's first turn it runs `find_references` on the code a request
names (`getUserById`, `Type.member`, `Type::m`, `MAX_SIZE`, `render()` or a name in backticks; a lone
capitalized word or acronym, such as a product's name, counts only in backticks or as a call), and
`call_graph`'s callers too when the request asks what a change affects or which paths reach it, and
adds those answers as the tools give them, whole, within 3,000 characters; an answer that does not
fit is named instead. It reads only what the user wrote: blocks Claude Code adds in its own tags
(system reminders, task notifications, slash-command expansions) are left out, and so are sessions a
program drives (`claude -p`, the Agent SDK; `GRAPH_INDEXER_PROMPT_HOOK=all` includes them). It says
nothing while the index is missing or its first build runs, and gives up after 3 seconds
(`GRAPH_INDEXER_HOOK_DEADLINE_MS` sets another, in milliseconds, for every hook, and gives git up
to 1 s before it instead of 2 s, through a resident too), a deadline that
holds while the index is opened (an update it started is finished in the background, and the
next hook waits for it within its own deadline). On
graph-indexer's own repository (`node bench/eval-prompt-hook.mjs`, an M3 Pro), the command itself
takes about 0.1 s with a resident, and without one 0.1 s for a prompt that names no code and 0.4 s
for one that does; started through `npx`, as below, every call takes about 0.6 s more (the same
holds for the other hooks). With `GRAPH_INDEXER_PROMPT_LOG` set to an absolute path, it appends one
JSON line per prompt to that file, on your machine only: how many names it looked up, the single
words it left out that a definition carries (`Router`, `TIMEOUT`), the length of the context it
gave and its own time; never the prompt. To use it, add it to `.claude/settings.json`:

```json
"UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "npx -y --prefix / graph-indexer@3 hook prompt", "timeout": 10 }] }]
```

In Claude Code (2.1.275 or later), the plugin installs in one step:

```text
/plugin install graph-indexer --marketplace MaquinaTech/graph-indexer
```

It carries graph-indexer inside, so nothing is downloaded when it runs, and brings the MCP server, the sub-agent and the hooks to
every git repository you open (it does nothing in other folders), where it writes only the git-ignored `.graph-indexer/`. Its
[README](integrations/claude-code/plugin/README.md) says what each part does. Use `init` instead to share the setup with your
team in the repository; with both, Claude Code lists the tools twice.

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
queries written in words (top-5 success 0.663 → 0.707) and not the localization of real commits,
so it is off by default ([measurements](docs/BENCHMARKS.md#3-symbol-search)).

Every reference carries a confidence: **exact/high** means it was bound through a scope,
import or inferred receiver type; **likely/possible** means only the name matched. Footers
report same-name call sites that could not be bound, so an agent knows when to double-check
with grep.

## Measured results

All numbers come from scripts in [`bench/`](bench) on public repositories pinned to exact
commits; [docs/BENCHMARKS.md](docs/BENCHMARKS.md) has the methodology and how to reproduce them.

### Where is this used? Seven tools, ten repositories, five languages

Two repositories each in TypeScript, Python, Go, Java and Rust, the first by stars that meet a rule written before any tool ran. In each, 225 symbols drawn at random from
what the compiler or type checker says is declared. An answer is *exactly right* when the whole list is: no use missing, none that is not one.

| | all | functions, methods, types | constants, fields | median answer | median time |
|---|---|---|---|---|---|
| **graph-indexer 3.3.0** | **92.8%** | **94.9%** | **88.8%** | 264 tokens | 36 ms |
| codebase-memory-mcp 0.13.0 | 67.1% | 77.5% | 46.1% | 96 tokens | 26 ms |
| CodeGraph 1.6.7 | 59.3% | 76.4% | 25.2% | 63 tokens | <1 ms |
| grep for the word | 54.7% | 62.3% | 39.5% | | |
| GitNexus 1.6.12 | 54.4% | 69.1% | 24.8% | 174 tokens | 5 ms |
| code-review-graph 2.4.0.1 | 52.0% | 71.6% | 12.8% | 1134 tokens | 112 ms |
| Graphify 0.9.132 | 49.4% | 67.3% | 13.6% | 171 tokens | 1 ms |
| *Serena 2.1.0, which asks the language servers* | 94.6% | 95.0% | 93.9% | 341 tokens | 280 ms |

Of the lines graph-indexer lists, 97.6% are uses, and it lists 94.9% of those there are. In Python and Rust, a line it marks itself as reached through a base class counts neither way,
because those judges do not follow such calls; only graph-indexer marks them, all in Python, and with every one counted as a mistake its 92.8% would be 89.2% (Python, 96.0% → 78.0%, with codebase-memory-mcp at 77.1%). The others were asked with the most exact query we found they
can answer, not the first one an agent would try, and [everything needed to dispute a figure](docs/BENCHMARKS.md#the-arena-of-2026-12-23-seven-tools-ten-repositories)
is published: the rule, the commits, the questions, how each answer is read, what was corrected after the first score and what is still unfair to whom.

### In Claude Code sessions

The same ten repositories, now with an agent: Claude Code with Haiku 5.5 is asked where a symbol is used, or who calls it and who calls those callers, with each
tool as its own installer leaves it. 36 questions, each asked twice in every setup; the compiler grades the list.
Four more were drawn and are left out: two that the agent declined to answer because of a rule of the project, two with a wrong reference answer ([which, and the figures with them](docs/AGENTIC-BENCHMARK.md#exact-uses-and-callers-five-languages-four-setups-q33-2026-12-23-40-questions-304-sessions)).

| | tokens | cost | time | turns | answered exactly | used the tool |
|---|---|---|---|---|---|---|
| **with graph-indexer 3.3.0** | **120k** | **$0.0053** | **9.7 s** | **4.4** | 67 of 72 | **72 of 72** |
| Claude Code alone | 191k | $0.0081 | 21.9 s | 5.7 | 61 of 72 | |
| with codebase-memory-mcp 0.13.0 | 207k | $0.0088 | 22.1 s | 5.7 | 68 of 72 | 19 of 72 |
| with CodeGraph 1.6.7 | 221k | $0.0098 | 23.5 s | 5.8 | 63 of 72 | 26 of 72 |

Means of a session.

The cost and the time are lower than each of the others' beyond chance (against Claude Code alone, question by question, 0.68 of the cost, 95% interval 0.61–0.76, and 0.48 of the time,
0.41–0.56). The exact answers are not: the agent gets there with grep too, in more steps. On fixing issues and on finding which files to change, no tool measured has been
shown to make the agent more accurate. Every round, with its tasks, its rules and what graph-indexer loses, is in
[docs/AGENTIC-BENCHMARK.md](docs/AGENTIC-BENCHMARK.md#results).

### Finding the code a change needs

169 focused commits of five repositories are replayed: the commit subject is the query, the files and functions it changed are the answer (142 of them changed a function), and the index is
rolled back to the parent commit first. Three of the repositories were used to tune the ranking; on the two that were not, nestjs and axios, a changed function is among the first five for
51% of the commits, and with grep for 33%.

| | file Acc@1 | file Acc@5 | function Acc@5 | function MRR@10 |
|---|---|---|---|---|
| graph-indexer, `search_code` | 0.562 | **0.828** | 0.634 | 0.476 |
| graph-indexer, asked as `explore` asks | **0.615** | **0.828** | **0.655** | **0.522** |
| grep, files ranked by idf-weighted hits | 0.479 | 0.763 | 0.514 | 0.369 |
| zvec-grep 0.3.0, semantic and text search, code only (November 2026) | 0.420 | 0.698 | 0.423 | 0.333 |
| BM25 over the same index | 0.367 | 0.716 | 0.401 | 0.287 |

By name or by what it does, on 377 hand-written queries over nine repositories in eight languages, the right symbol comes first for 0.687 and among the first five
for 0.830 ([docs](docs/BENCHMARKS.md#3-symbol-search), with zvec-grep's hybrid search on the same queries).

### After an edit

`check_changes` is measured on real commits applied in part: the definition changed, its users elsewhere not yet. On 120 held-out commits of ten repositories, with 288
files a developer had to follow a change into, 3.3.0 pointed into 63% of them. On the finished commits it reported a problem in 2: one a use that the commit did leave behind, one a false alarm. The rename behind
`rename_symbol`, run alone on the 17 rename tasks of the agent benchmark and graded by the TypeScript compiler and the Go type checker, solves all 17
([docs](docs/BENCHMARKS.md#check-on-changes-left-half-done)).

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

- **What the history and the index know adds nothing here**: net of faults, −0.15 a task [−0.29, −0.005] after the whole reminder, −0.34
  [−0.57, −0.11] after the shorter one. So the gain is the reminder's, not the index's.
- What was missing is mostly small: 400 of the 441 things listed would be mentioned and not hold the merge.
- **The index does not make changes better by itself.** Installed whole, with the shorter notice, its changes could not be told from those of Claude Code
  alone (69 of the tasks, cost ×1.05), and in 65 of those sessions the agent asked the index nothing. The install with today's reminder has not been measured whole.
- With Haiku 5.5, on 82 commits of 14 other repositories, a review that named those facts made the more complete change in 40 and Claude Code alone in 15 (27 even), at 1.4 times
  the cost. How much of that the reminder alone gives was looked at in development only: about half.

The protocols, every row and the scripts that give these figures are in [bench/changes](bench/changes); the whole results in
docs/AGENTIC-BENCHMARK.md: [Sonnet 5.6](docs/AGENTIC-BENCHMARK.md#the-review-on-a-larger-model-against-a-fixed-reminder-2026-12-22-102-tasks-400-sessions),
[Haiku 5.5](docs/AGENTIC-BENCHMARK.md#the-review-at-the-end-of-a-change-final-2026-12-22-82-tasks-328-sessions).

### Speed

The first index of the ten repositories above, one after the other, from nothing (medians of three runs on an Apple M2):

| | time | index on disk |
|---|---|---|
| codebase-memory-mcp 0.13.0 | 51 s | 1041 MB |
| CodeGraph 1.6.7 | 52 s | 817 MB |
| **graph-indexer 3.3.0** | 58 s | 360 MB |
| Graphify 0.9.132 | 99 s | 500 MB |
| code-review-graph 2.4.0.1 | 131 s | 2948 MB |
| GitNexus 1.6.12 | 215 s | 2291 MB |
| Serena 2.1.0 | 222 s | 403 MB |

Twenty, a monorepo of 31,634 files, takes 44 s. Afterwards only changed files are read again.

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
   also reads what the commits that changed each function said (one walk of the git history, on the first index; `GI_HISTORY=0` turns it off).

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes each part in detail.

## Languages

Every language gets definitions, outlines, search and edit checks. How far references are bound
differs, and is stated rather than implied:

| Level | Languages | What it means |
|---|---|---|
| **Verified** | TypeScript/TSX, Go, Java, Python, Rust | references measured against the language's own compiler or type checker, constants and fields included. Precision / recall on the two repositories of each language in [the arena](#where-is-this-used-seven-tools-ten-repositories-five-languages): TypeScript 1.000 / 0.908 and 0.999 / 0.882, Python 0.996 / 0.963 and 0.963 / 0.958, Go 0.931 / 0.995 and 0.895 / 0.948, Java 0.998 / 0.985 and 0.986 / 0.965, Rust 0.999 / 0.949 and 0.991 / 0.935 |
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
graph-indexer serve --workspace             in a folder of projects: its checkouts, each tool taking `repo`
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
reaches; `--out file.html` writes the same page as one file, with nothing to load from outside.

<p align="center">
  <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/viz-atlas.jpg" alt="The Atlas view of nestjs: each file is a point, directories are clusters, and the references that cross files are drawn as bundled filaments" width="100%" />
</p>
<p align="center">
  <img src="https://raw.githubusercontent.com/MaquinaTech/graph-indexer/main/assets/viz-ripple.jpg" alt="The Ripple view of Injector.loadProvider in nestjs: its direct callers, those two and three calls away, a subclass, the test files that cover it and the places where the name appears only in strings" width="100%" />
</p>

In MCP clients that show apps (Claude,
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
called (the Claude Code plugin does not read the transcript). See [SECURITY.md](SECURITY.md).

## Upgrading from 2.x

Version 3 is a rewrite; see the [changelog](CHANGELOG.md). In short: the tools changed
(`read_code`, `search_text`, `search_code`, `find_references`, `call_graph`, `change_impact`,
`check_changes`, `outline`, `explore`, `rename_symbol`), the
embedding, Ollama, reranker and daemon options are gone (search is lexical plus graph and needs
no model), grammars are bundled instead of installed on first use, and Node.js 22.23.5+, 24.22.3+ or 26.13.1+ is required.
Re-run `npx -y --prefix / graph-indexer@3 init` to update agent configuration; old `.graph-indexer/` contents are
replaced automatically.

## License

[MIT](LICENSE). "graph-indexer" and the logo are trademarks of MaquinaTech; see
[TRADEMARK.md](TRADEMARK.md).

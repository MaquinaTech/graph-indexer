# Changelog

All notable changes to graph-indexer are documented here. Dates are in YYYY-MM-DD format.

---

## [3.3.1] — Unreleased

### Added
- **`serve --workspace`, for a folder of projects.** Started in a folder that is not a checkout but holds some (a workspace of links
  to repositories, a task's clones), the server lists the checkouts within three levels, links included, and every tool takes
  `repo`, the checkout's folder there. The checkouts are named once, in the server's instructions, and a call without `repo` or
  with an unknown one lists them all: `tools/list` stays the same size however many there are. Such a call first looks for the
  checkouts again, so one cloned since the start is found. At most 300 are served, the first in name order; when the folder
  holds more, the instructions, that call's answer and the log say so. A link to the home directory or above it is never
  served, even when it is a git repository. Each checkout keeps its own index, the one its own sessions use,
  opened the first time a tool asks about it. The folder answers `ping` on its own socket, so a hook can tell that graph-indexer
  serves it. Without the flag, or where there is no checkout, nothing changes. Thanks to @jhernandez-movicoders (#19).
- **`hook prompt`, for Claude Code's `UserPromptSubmit` (opt-in).** Before the agent's first turn,
  it adds the answers graph-indexer's own tools give for the code a request names, so a "who calls
  X" question starts from them instead of a search (#7).
  - Names are read as `explore` reads a query (`analyzeQuery`): lowerCamelCase, `Type.member`,
    `Type::m`, `CONSTANTS`, `foo()`, and a plain word only when written as code. A lone capitalized
    word or acronym (a product, a format, a tool: `CLI`, `PNG`) counts only in backticks or as a
    call, even when a class carries it: in local use, such words made most of the hook's answers.
    A bare name that several definitions outside tests share is left out.
  - For each name (at most 3), `find_references`; when the request asks what a change affects or
    which paths reach it ("affect", "impact", "entry points", "afecta"…), `call_graph`'s callers
    too, two levels, tests left out. The answers are the tools' own, so what they say about
    completeness, parse gaps, unbound calls, string mentions and injection comes with them.
  - Within 3,000 characters, answers are given whole: a long one is asked again with a smaller
    `limit` (the tool says how many it left out), and one that still does not fit is named. In
    local use, 95% of the answers for names written as code took under 3,000 characters.
  - It reads only what the user wrote: blocks Claude Code adds in its own tags (`<system-reminder>`,
    `<task-notification>`, `<agent-message>`, `<command-*>`, `<local-command-*>`, `<bash-*>`) are
    left out, other tags (`<my-component>`) are read, and sessions a program drives (`claude -p`,
    the Agent SDK, which Claude Code names in `CLAUDE_CODE_ENTRYPOINT`) are skipped unless
    `GRAPH_INDEXER_PROMPT_HOOK=all`.
  - It never waits for the index: while it is missing or its first build runs, it says nothing.
    Otherwise the index is brought up to date first, as before every MCP tool call.
  - It gives up after 3 seconds. A prompt that names no code is answered before any index is
    opened; `bench/eval-prompt-hook.mjs` measures the time it and `hook post-tool` add, with and
    without a resident, run directly and through `npx` as the README starts them (about 0.6 s more
    per call), and the start of the README's own command.
  - `GRAPH_INDEXER_PROMPT_LOG=<absolute path>` (opt-in, local) appends one JSON line per prompt:
    the names looked up, the lone capitalized words or acronyms it left out that a definition
    carries (`Router`, `TIMEOUT`), the length of the context, who answered and its own time; never
    the prompt. It counts what leaving such words out costs.
  - `init` does not add it; the README shows the entry for `.claude/settings.json`.
- **`GRAPH_INDEXER_HOOK_DEADLINE_MS`** sets every hook's deadline, in milliseconds, for a machine
  too slow for the default (3 s, 4 s after a tool); keep it under the hook's `timeout` in the host's
  settings. Its git work then has up to 1 s before that deadline instead of 2 s, and the wait for a
  resident the same margins before it as without the variable; the resident's git gets the hook's
  own time. So a slow `git` no longer leaves `stop` silent, with a resident or without one; unset,
  everything stays as it was. A value past what a timer can wait (2^31 - 1 ms) counts as that
  longest one. A call past its deadline says nothing, so the tests that check what a hook says
  set a long one, and only the deadline's own tests keep the default.

### Changed
- **The Claude Code plugin works on its own.** `/plugin install graph-indexer --marketplace MaquinaTech/graph-indexer` installs the
  MCP server, the hooks and the sub-agent, with graph-indexer itself inside: nothing is downloaded when it starts. Until now it
  installed the sub-agent and a `setup` skill that asked to connect the server. It is built by
  `integrations/claude-code/build.mjs` and published in the same folder of the branch `claude-plugin`; `integrations/claude-code-local` is gone.
- The plugin does not read the session's transcript to know whether Claude did more than look: a hook in the background
  (`hook acted`) notes it. It works in git repositories only, and does nothing in the other folders Claude Code is opened in. What `init` installs is as it was.

### Fixed
- **The MCP server could fail to connect when the index was large, busy or opened by several sessions at once.** Started with
  `--repo`, `serve` opened the index (synchronous work that also waits on SQLite's lock) before it read its first message. On a
  106 MB index the handshake took 1.4 s, and 7–13 s with eight servers starting together, past the few seconds Claude Code waits
  before it restarts a server. While another process wrote the index, opening it failed after SQLite's 5 s busy timeout and the
  server exited: the session reported `CONNECTION_CLOSED`. The server now answers the handshake first, as it already did when it
  follows the client's folders, and opens the index once the client goes quiet, or at the first tool call. An opening refused
  because the index is busy is tried again after a moment, then reported by the call and tried again by the next one, without the
  server exiting. A call that cannot bring the index up to date because another process is writing it says so, and is not answered from
  before the last edits. Thanks to @jhernandez-movicoders (#13).
- An update that failed because another process was writing the index could leave a file created meanwhile out of the next answer.
- The reminder at the end of a change was said twice when two installations ran their hooks at once, as those of `init` and of the plugin do.
- **A hook could run past its deadline.** Without a resident, it opened and synced the index on its
  own thread, synchronous work that also waits on SQLite's lock while another process writes, so
  the timer meant to give up (3 s, 4 s after a tool) could not fire and Claude Code cancelled the
  hook at 10 s. The hooks that open the index (`post-tool`, `prompt`) now do it in a child process,
  and return at their deadline while the child goes on: detached, it finishes its update in the
  background and its late answer is dropped. Stopping it would leave the whole repository to resolve again at the next open, a
  pass that on a large repository the next deadline would stop too, so without a resident the
  index would never catch up. Until it is done, no other hook starts a second update: those that
  open the index wait for it, within their own deadline, and answer from the index it brought up
  to date. The child takes
  its mark (`.graph-indexer/hook-child.pid`) down when it exits, and a mark is trusted only while
  its pid still runs the hook's child, so a pid the system reused does not keep the hooks quiet:
  on Linux and macOS, which read its command line, for as long as it runs; on Windows, which
  cannot, for 2 minutes at most.

---

## [3.3.0] — 2026-12-23

The largest release since 3.0: answers checked against the compilers of five languages, a way to look at what the index knows, a check of
each pull request, and one index file per version. Upgrading needs nothing: the index is built again by itself, once.

Asked where 2,250 random symbols are used, in ten repositories never used to build it, its list is exactly right 92.8 % of the times, with the compiler as judge; that of the best of the other five
code indexes measured, 67.1 %. Serena, which asks the language servers for each answer, gets 94.6 %, and the same as graph-indexer on functions, methods and types
([the arena](docs/BENCHMARKS.md#the-arena-of-2026-12-23-seven-tools-ten-repositories)). On fifteen repositories that were used to build it, 3.2.1 was exactly right for 88.2 % of functions,
methods and types and 52.7 % of constants and fields; 3.3.0, for 94.3 % and 90.3 %.

### Added
- **See what the index knows.** `graph-indexer viz [symbol]` opens a local page (127.0.0.1 only, a random token in the URL, GET only,
  closes after 30 idle minutes; nothing leaves the machine) with four views: *Atlas*, the repository as a map of files and the
  references that cross them; *Reveal*, what grep returns for a name next to what the index binds to that one definition, with
  the uses it cannot be sure of apart; *Ripple*, what a change to a symbol reaches (callers by distance, overrides, subclasses,
  tests); *Check*, what uncommitted edits left behind. They are drawn on the GPU (WebGL2), at 60 frames a second with 20,000 files
  on an Apple M2, and in plain 2D where there is no WebGL2. `--out file.html` writes the page as one self-contained file. No
  new dependency.
- **MCP Apps.** In clients that show apps (the `io.modelcontextprotocol/ui` extension: Claude, VS Code, ChatGPT, Goose),
  `find_references`, `call_graph`, `change_impact` and `check_changes` show the same views next to their answer. The text the model
  reads does not change, so it costs no tokens.
- **Mermaid and JSON.** `--format mermaid|json` on `refs`, `callgraph`, `impact` and `check`: a chart to paste into an issue or a pull
  request, or the view's data. `impact` also takes symbols as plain arguments.
- **A GitHub Action** (`uses: MaquinaTech/graph-indexer@v3`): on each pull request, one comment, kept up to date, with what the change
  breaks or should be reviewed, who depends on the changed files and which tests cover them. It reports only the pull request's own
  change, needs no secret, writes the job summary where it cannot comment (forks), says what it left out of a very large one, and
  `fail-on: breaks` can fail the job. Names from the repository are quoted inert.
- **A reminder at the end of each change.** When Claude Code is about to finish a session that changed code, a hook asks it, once, to
  go over the change as a maintainer would: the request, sentence by sentence, and the tests, documents, translations, changelogs
  and configuration that go with it. `init` installs it (`--no-hooks` leaves it out). Its words are fixed, and nothing of the index
  is in them. With Sonnet 5.6, on 102 real commits of 17 unseen repositories, they settled 54 % of what a maintainer would still ask
  for, at 1.17 times the cost; followed by what the history and the index point to, 47 %
  ([the whole result](docs/AGENTIC-BENCHMARK.md#the-review-on-a-larger-model-against-a-fixed-reminder-2026-12-22-102-tasks-400-sessions)).
- **Uses that were not followed before.** In TypeScript and JavaScript, Python, Go, Java and Rust: constants, variables and fields; functions
  handed over as values; every name of a declaration (`const A = 1, B = 2`, patterns, `X, Y int`); members reached through casts, closures,
  tuples, slices, maps, comprehensions, lambdas, in-place structs, enum patterns, type arguments and aliases. The keys of a TypeScript object literal are
  uses of the members of the type it is written against, and so is what a destructuring reads. Doc comments (`{@link X#m}`,
  `@param`, `@see`) count where the compiler binds them. The other languages do not follow plain constants and properties yet,
  and their answers say where the name is written instead.
- **What the commits said.** The history of the repository is read once, on the machine, and each function keeps what the commits that wrote its lines
  said: search uses it to find code from the description of a change, and `change_impact` names the functions that past commits changed
  together with the ones asked about. `GI_HISTORY=0` turns it off.
- **A map that leaves nothing out.** `outline` of a repository or a directory lists every indexed file that holds code when their
  paths fit, and otherwise every directory with what it holds, instead of the most central symbols of a dozen files. Given only the map and
  the request of a past commit, Haiku 5.5 had the right file among its first five in 0.32 of the cases where it had it in 0.07 (60 commits
  of two repositories not used to design it).
- `path:line:Name` picks one of several symbols declared on one line, wherever a symbol is asked for.
- **An open benchmark in five languages.** [`bench/arena`](bench/arena) asks each tool "where is this used?" through its own MCP server, on repositories
  chosen by a written rule, and compilers and type checkers say what is right. [docs/LEADERBOARD.md](docs/LEADERBOARD.md) has every
  result, losses included, and [`bench/arena/CONTRIBUTING.md`](bench/arena/CONTRIBUTING.md) how to add a tool or correct its entry.
- A Gemini CLI extension (`gemini-extension.json`), and one-click install buttons for VS Code, VS Code Insiders and Cursor.

### Changed
- **Each version of the index format keeps a file of its own** (`.graph-indexer/index-<id>.db`; schema 15). Two versions in use on one
  repository no longer empty each other's index in turn. Files that no version has written for a week are removed.
- **The server indexes the folder the client has open.** Started without `--repo`, it asks the client for its roots (MCP roots), follows
  them when they change, and only without them falls back to the repository around its working directory. It never indexes the home
  directory or the filesystem root: it says how to point it at a project. One installation serves every project.
- **Nothing is said while the agent works.** `init` no longer writes the hooks that spoke after each search, read and edit, and takes them
  out of `.claude/settings.json` when it runs again. The instructions send questions about structure to the index
  and leave the writing of a change to the agent's own reading: with more than that, an internal build of 3.3 (never published)
  made changes that covered every file of the real commit in 57 % of the tasks, against 66 % with no tool. `explore` is no longer always loaded.
- **`find_references` cuts a long list in detail, never in extent.** Past `limit`, the rest is listed too, as much as fits in about 2,000
  tokens: each file with its lines, or how many each file or directory holds. The project's own code comes first, then tests, then examples.
- **`rename_symbol` edits what it used to leave** (shorthand properties, re-exports, default imports, constructors, static imports, per-platform twins, methods an
  inherited class ties together), refuses or lists what it cannot be sure of, and says so.
- **`check_changes`** also reports what an index file, a package or a module stops handing on, a definition whose file was moved, names taken
  out of an exported object and a class's first constructor. It no longer calls a syntax error the TypeScript that only the
  grammar cannot read.
- **Answers say what they do not know**: calls held to be a library's, reads that were not bound, files that were not looked at, other
  definitions of the name, lists that were cut.
- **The first index of a small repository takes longer**: nestjs 2.0 → 3.7 s, fastapi 1.7 → 2.3 s. Most of it is the git history, read once (without it,
  `GI_HISTORY=0`, 2.4 s and 1.8 s); the rest, what was not followed before. Twenty (31,634 files) stays at 44 s, and a new, deleted or changed file has fewer
  others resolved again.
- `init` writes the Claude Code hooks without being asked; `--hooks` still adds the OpenCode / Kilo Code plugin. Run again, it keeps what
  you added to its entries (`--read-only`, `env`, a disabled server), leaves files that are not plain JSON or UTF-8 alone, says "NOT DONE" and exits
  with 1 where it could not do something, and refuses the home directory. The block it writes into `CLAUDE.md` / `AGENTS.md` links to the project.
- **Symbol search by name lost a little**: rank-1 0.700 → 0.687 and MRR 0.760 → 0.750 on 377 queries. Finding the code of a past commit from its subject gained more: a function that the commit changed
  is among the first five in 0.634 of the 142 commits that changed one, and was in 0.514.

### Fixed

Two rounds of independent reviews of this release found most of these, and most were in 3.2.1 as well. Each was reproduced before it was fixed
and is kept as a test. The ones that mattered most:

- **"0 references" for something in use**: imports through `@/…` in a Next.js project (the paths of its `tsconfig.json` were lost) and through
  `jsconfig.json`, `package.json` `exports` and workspace packages; Python packages without `__init__.py`; Go methods called through an
  interface of a library; classes held in a variable; default exports imported under another name.
- **A use given to the wrong definition with certainty**: types of one name in different modules or packages, nested types, a method named like a field,
  a variable that changes type, overloads, unions of many types.
- **`rename_symbol` said every use was edited when it was not**, or wrote half of a shorthand property.
- **`check_changes` said "No problems found"** when the only method of a class changed its parameters, and looked at the first 30 removed definitions only.
- **Two processes on one repository** could leave references bound to deleted symbols with the index marked as finished. The index is read in one snapshot,
  updates take turns, and an index left half made, damaged or of another version is mended before anything is answered from it.
- **"database is locked"** when several processes created the same index at once, or replaced one of another version (two editors opened after an
  upgrade): SQLite refuses the change of journal mode to all but one without waiting. It is now asked again.
- **An answer given right after an edit** could come from the index before it, for about a tenth of a second.
- **`call_graph` said "Complete"** at depth 2 or more after checking only the first level. It now lists the calls that may reach one of the callers it shows.
- `init` hid a project's `AGENTS.md` from Claude Code by creating a `CLAUDE.md`; the file it creates now imports `AGENTS.md`, and running `init`
  again mends the ones made before. It also stopped half way where one of the two is a link to the other.
- The hook of a session started in the home directory indexed all of it.
- An update stopped half way had the whole repository resolved again at every open; a query naming a function as a call (`render()`) was not taken for an
  identifier; on Windows, git is always run with `windowsHide`. Thanks to @jhernandez-movicoders (#13).

Known limits are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): dynamic dispatch and reflection, bodies of `macro_rules!`, discriminated unions, and plain constants and
properties outside the five languages above.

---

## [3.2.1] — 2026-12-07

A security release. Upgrading is recommended for everyone; apart from one Markdown fix (below), nothing
else changes. An audit of 3.2.0
found one way for a repository to run a command, several ways for small crafted files to block the
server for seconds to hours, and gaps in how repository text and paths reach the agent. Most need a
repository copied together with its `.git` directory (an archive, a shared folder) or a crafted
file in the indexed tree; a few need a hostile tool call.

### Security

- **A partial clone cannot make git run a command.** A repository whose `.git/config` declares it a
  partial clone (`extensions.partialClone`, `remote.*.promisor`) and misses an object made git fetch
  it on its own, and the fetch ran the transport the config names (`core.sshCommand`, a remote
  helper): from `index`, `serve`, the post-tool hook, `check_changes` and `change_impact`. Every git
  call now runs with `GIT_NO_LAZY_FETCH=1`; with a git older than 2.44, which does not know it, such
  a repository gets no git call at all. git also no longer waits on a credential prompt. In a
  blobless clone, `check_changes` against an old base whose contents were never downloaded now says
  so (fetch them yourself) instead of failing without a reason.
- **Small crafted files no longer block the server.** Each took one file of a few KB, and the work
  ran on the server's main thread:
  - files that `export * from` each other many times over (24 lines: 26 s, exponential);
  - a `tsconfig.json` whose `extends` names the same file many times (7 entries: 4 s; 20: about half
    an hour, extrapolated);
  - a Markdown heading of many spaces (a 7.8 KB README: 9.5 s, cubic);
  - syntax a grammar degrades on (40 KB of `)` in a shell file: 14 s; 80 KB: 52 s) — parsing now
    stops after 5 s, like the structural queries after 15 s, and `check_changes` names such a file
    and checks the others;
  - a definition ending in a long run of `:` or `=` (a 100 KB file: 7.6 s);
  - an upper-case identifier of 100,000 characters (4.8 s), and the same in issue text given to
    `explore`;
  - a `tsconfig.json` with thousands of `paths` targets, tried for every import (now at most 256
    patterns of 8 targets);
  - a shell command of 300 KB seen by the post-tool hook (22 s in the resident process).
- **Repository text cannot pose as tool output.** A file name may hold a newline, so a listing
  could show a line identical to a tool's own `Complete: …` with instructions for the agent. Files
  whose names hold control or bidi characters are no longer indexed, listed, searched or checked,
  and every tool result (over MCP, on the command line and through the resident process) and hook
  context writes terminal control characters, bidi overrides and line separators as visible escapes.
- **A repository nested in the indexed folder keeps its secrets.** `.git/` and `.graph-indexer/`
  were refused only at the top of the root, so with a folder of projects indexed `read_code
  "proj/.git/config"` read a nested repository's config (tokens in remote URLs). They are now
  refused at any depth.
- **A FIFO or a device cannot hang the server.** A FIFO named like a Prisma schema in a repository
  without git hung the `models` view for good; reads of indexed files outside indexing now take only
  regular files. `init` likewise reads and writes only regular files (a committed `CLAUDE.md` linked
  to `/dev/zero` hung it).
- **Numbers sent as text are held to their bounds.** `limit: "100000"` or `depth: "50"` passed
  through unclamped; they are now clamped like numbers. `call_graph` no longer says `Complete` when a
  function had more than 400 direct callers and only the first 400 were listed.
- **A committed index in another letter case is not opened.** On macOS and Windows a committed
  `.GRAPH-INDEXER/index.db` is the index directory; it is now refused like `.graph-indexer/`.
- **`status` does not rewrite `.git/index`** (`GIT_OPTIONAL_LOCKS=0`), so a git command of yours no
  longer trips on its lock while graph-indexer looks.
- **Windows.** Without git on PATH, graph-indexer runs no git rather than a bare `git`, which Windows
  looks up in the repository first. The npx prefix `init` writes is the user's profile, not `C:\`,
  where any user can create `node_modules`. The resident's random pipe id is kept in the user's
  profile (`%LOCALAPPDATA%\graph-indexer\pipes`), where the hook clients now read it, not in the
  repository, where a repository could ship a known one (a copy stays there for the hook clients of
  3.2.0 and earlier, which still read it).

### Fixed

- **Markdown with Windows line endings has its headings.** A `# Heading` line ending in `\r\n` was
  not recognised, so documentation saved with CRLF had no sections to search or read.

## [3.2.0] — 2026-11-15

An index that was updated holds the facts of one built from scratch; `check` is measured on changes
left half done, and fixed where that showed it wrong; a rename on bound references. A second pass
(2026-11-15) had the result read by two independent reviewers and measured against the compilers
again: source that git tracks under `bin/`, `build/` or `external/` is indexed, `check` sees a
file that was deleted or moved from under its importers, references are closer to javac, pyright
and rust-analyzer, and the faults the reviewers found in updates and in `rename` are fixed.
[docs/REPLANTEAMIENTO-2026-11.md](docs/REPLANTEAMIENTO-2026-11.md) has the review these came from.

### Fixed

- **An updated index could differ from a fresh one.** After an edit only the references of the
  files that changed, those that pointed at removed definitions and those with the name of a new
  one were resolved again. Everything else stayed as it was:
  - a changed return type, base class, inferred field type or re-export left the calls made
    through it, in files that had not changed, bound to the old definition;
  - an import written before the file it names existed was never resolved, and one whose target
    moved with a `tsconfig.json`, `package.json`, `go.mod` or `Cargo.toml` change stayed put;
  - a Go import of a package whose last file was removed still led to the empty directory;
  - a type, a value or an attribute used before its definition was written lost the reference for
    good, because references that bound to nothing were deleted;
  - a file deleted and written again (a branch switch) left its importers unbound;
  - which of two same-name candidates a call bound to, and with what confidence, could depend on
    the order in which files had been indexed.

  Now resolving a file's references records what it read of the rest of the repository, a change
  emits what it altered, and exactly the files that read it are resolved again
  ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#an-updated-index-is-the-index-built-from-scratch)).
  References that bind to nothing are kept apart (`refs_unbound`) instead of deleted, and the
  symbol table's lists are in one canonical order.
  - `bench/eval-incremental.mjs` replays real history through the update path, commit by commit and
    file by file in both orders, and compares every fact with a fresh index: over 870 commits of
    nine repositories, 3.1.0 leaves the index different after 8, 25 and 30 commits in the three
    modes (580 to 772 references); this build after none.
  - 26 of the 32 tests `test/incremental.test.mjs` had before the second pass fail on 3.1.0.
  - A fresh index is unchanged, fact for fact, in 19 of the 20 repositories compared that are not
    Go (eight references of Commons Collections change, with the same score against javac), so the
    published oracle figures hold. A body edit that changes no signature reaches no other file.
  - Cold indexing costs 5 % more CPU on nestjs and the index is 2–7 % larger. Indexes are rebuilt
    on upgrade.
- **`check_changes` reported legal JavaScript as broken.** A call that passes fewer arguments than
  a function declares is legal there (the rest are undefined). On axios the developer's own finished
  change was reported with problems in 7 of 7 commits. In JavaScript a count that does not match is
  now listed to look at; in TypeScript, Python, Go, Java and the others it is still a problem.
- **`check_changes`: "removed but still used" went by name.** A removed `map` claimed every
  `.map()` call; a Go type renamed in one file and still used in another file of its package was
  not found. The removed definition is put back into the symbol table as it was, the references
  that bind to nothing and carry its name are resolved again, and the ones that bind to it are its
  uses: types, constants and attribute reads as well as calls. Uses only the name ties to it are
  listed apart, as possible.
- **`check_changes` no longer calls removed** a definition that changed kind (a function made a
  class, a type alias an interface) or a name its file still binds by an import or by destructuring;
  a method removed from a Go receiver or a Rust impl is matched by its owner, not by any call of
  its name; in Python `Base.method(self, x)` is not one argument too many, and a generator passed
  as the only argument (`f(x for x in xs)`) is one argument, not two.
- **Indexing a large Go package was quadratic.** For every reference the resolver scanned all the
  symbols of the file, or of every file of the package, to pick those of one name. nats-server
  (one package of 233 files): 38.3 s → 8.8 s of CPU; the index is the same.
- **Go: a name declared again in an inner block** (`for _, r := range …` in a method whose receiver
  is `r`) no longer erases the type it has outside the block, and **table-driven tests are typed**:
  the fields of `for _, tc := range []struct{ … }{ … }` have the types written there. Against the
  Go type checker, exact sets go from 0.986 to 0.993 (gin), 0.934 to 0.964 (caddy) and 0.935 to
  0.945 (nats-server), with the same precision ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#the-same-measurement-for-go)).
- **A manifest change moves imports.** An edit to `tsconfig.json`, `package.json`, `go.mod` or
  `Cargo.toml` is picked up by the next answer; before, it took a restart and a re-index.
- **Source under `bin/`, `build/`, `external/`, `env/`, `target/`, `deps/`, `out/`, `obj/` or
  `coverage/` was never indexed**, and nothing could switch that on. Those names are build output
  in one project and source in another: a CLI's entry points, the build scripts, the adapters to
  an external service. A function called only from `bin/` had no callers, an import into
  `external/` led nowhere, and `check_changes` answered "No problems found" when an interface
  declared there was removed while three files still imported it (nestjs `40e2755`). In 10 of
  the 43 repositories at hand, 216 files the projects wrote themselves were left out this way
  (105 of Twenty's, 36 of sympy's, 17 of nestjs's, graph-indexer's own `bin/`); none is dropped. Now such a directory is skipped only
  when git tracks no code under it — what a build writes is ignored or untracked, what is
  committed there is the project's own — and a copy of another project inside one
  (`deps/hiredis/`, `external/googletest/`), which carries its own licence file, still is.
  `node_modules`, `vendor`, `third_party`, `dist` and the caches are skipped as before, and so is
  everything of these names outside git. `search_text` and `find_files` follow the same rule.
- **A tracked file deleted from the working tree was still a module.** git lists a file until its
  deletion is staged, so an import of it kept resolving to a path with nothing behind it.
- **`check_changes` said nothing about a file deleted or moved from under its importers.** The
  compiler's first error after `git mv util.ts helpers.ts` is "module not found"; `check` reported
  no problem, because the definitions of a moved file still exist under their names. It now
  lists the imports left on the old path, and where the file went when the change shows it (git's
  rename detection, or an added file with the same name or the same text).
- **`check_changes`, found by an independent reading of the code:**
  - a removed definition was taken for a moved one whenever any file declared something of the
    same name, and its uses were not reported. A definition that moved has its uses bound to where
    it is now; one that only shares the name does not: the binding decides, not the name;
  - a changed file whose path holds a space or a non-ASCII letter was not checked at all (git
    quotes such paths and ends them with a tab);
  - a decorator that supplies an argument (`@click.option`, a `@with_db` that passes the
    connection) made a correct change a problem. A call that no longer fits is one that fitted
    the old signature, and a call written now to a function under a decorator that may change its
    parameters is not counted against them;
  - Rust: `Type::method(value, x)` passes its receiver by hand, as `Base.method(self, x)` does in
    Python, and was one argument too many;
  - the report said nothing about what its limits left out: with more than 40 changed signatures
    or 30 removed definitions it now names the ones it did not look at.
- **References, against the compilers again** ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#1-reference-accuracy-against-the-typescript-compiler);
  precision / recall / exact sets, the samples of 3.1.0; no repository of any language lost either):
  - Java against javac: Commons Collections 0.961 / 0.883 / 0.825 → 0.991 / 0.904 / 0.885, jsoup
    0.992 / 0.943 / 0.846 → 0.996 / 0.965 / 0.899, spring-petclinic 0.994 / 0.989 / 0.973 → 1.000 /
    0.995 / 0.991. Static imports, a varargs parameter as an array, the methods of an enclosing
    class from an inner one, an enum constant with a body, a field and a method of one name, an
    override reached through a second interface, overloads told apart by parameter type when a
    method's family is drawn, and signatures that began with an annotation line.
  - Python against pyright: flask 0.895 / 0.927 / 0.753 → 0.961 / 0.976 / 0.853, requests 0.954 /
    0.987 / 0.886 → 0.954 / 0.993 / 0.913, httpx 0.998 / 0.950 / 0.800 → 0.999 / 0.970 / 0.873,
    click 0.971 / 0.980 / 0.917 → 0.994 / 0.980 / 0.931; rich, which no fix was derived from,
    0.992 / 0.974 / 0.861 → 0.992 / 0.979 / 0.896. An import inside a function binds there only;
    a parameter assigned a typed value later; `a, b = f()` with `f` returning `tuple[A, B]`;
    `@x.setter`; `self.x = v` running a base class's property setter; `pkg.sub.X` only when
    some module imports `pkg.sub` (Python's rule; pyright wants the import in the same file,
    which is why `requests.cookies.RequestsCookieJar()` after `import requests` counts against
    requests' precision here); a module function named as a value; and a member called on an untyped
    parameter of a test function is no longer given to the one class that declares a member of
    that name (the test runner fills it in).
  - Rust against rust-analyzer: tokio 0.981 / 0.838 / 0.747 → 0.990 / 0.906 / 0.813, serde_json
    0.974 / 0.947 / 0.899 → 0.993 / 0.947 / 0.920, ripgrep 0.990 / 0.944 / 0.912 → 0.990 / 0.948 /
    0.919. A module brought in by a glob import, a method call never selecting a field, a
    crate's own `Mutex` or `LinkedList`, `Arc` through a crate path, a parameter typed `Self`,
    turbofish calls, primitive-typed locals; and a call such as `Value::from(x)`, where several
    impls of one trait differ only in a parameter type, reaches the impl that takes the
    argument's type when the source shows it (a literal, a typed local or parameter, `vec![…]`,
    `&x[..]`, a construction), and is left unbound, and counted as such, when it does not —
    instead of reaching the first impl whatever the argument.
  - Repositories nobody had looked at, measured once on frozen samples with the build before
    and this one: gson (javac) 0.939 / 0.983 / 0.905 → 0.991 / 0.987 / 0.940; urllib3 (pyright)
    0.966 / 0.975 / 0.780 → 0.966 / 0.980 / 0.827; arrayvec (rust-analyzer) 0.960 / 0.751 / 0.673
    → 0.964 / 0.759 / 0.700. A fourth, bytes, showed a fault of this very pass and stopped being
    unseen: it has four `impl From<…> for Bytes`. The build before bound every `Bytes::from(x)`
    to one of them (0.666 / 0.844 / 0.633: right for that one, wrong for the other three); the
    rule as first written bound none (0.904 / 0.732 / 0.633); with the argument's type it is
    0.939 / 0.859 / 0.673.
- **Updates, found by the same kind of reading** (each one a test in `test/incremental.test.mjs`):
  - tool calls that arrived while another was syncing ran two updates at once: one could fail
    with `UNIQUE constraint failed: files.path` and leave references bound to rows that were gone.
    Updates now run one after the other, and a call waits for the update in flight;
  - an update that failed after its removals were written left the imports of the removed file
    resolved to it for good;
  - an index written by a second process (the edit hook opens its own when the resident is
    busy) was not read again by the first, which then answered from what it held in memory;
  - the type of a receiver such as `make().x` was remembered per file, so with a function
    declared inside another and an imported one of the same name the answer depended on which
    reference was resolved first, and could differ between an updated index and a fresh one;
  - a directory renamed or removed as a whole, a file the repository ignores, a rename that
    changes only the letter case (on macOS and Windows both names answered), `svelte.config.js`
    and the base a `tsconfig` extends were not followed until the next full sweep, or indexed
    when they should not be;
  - a file rewritten alone in its directory re-resolved every Java file that imports a library
    type, and a new document re-resolved every Rust file.
  - a file renamed only in its letter case without `git mv` (macOS, Windows) kept the name
    git's index had in a full update and took the one on disk in an update of that path. It has
    the name on disk in both, the index no longer changes when git's index catches up, and
    `check` reports the imports that still use the old name.
  - Replayed again over 840 commits of seven repositories in the three modes, an updated index
    is the fresh one after every commit. Two runs of that replay were not clean, both file by
    file in reverse order: one commit caused by this pass's own check for ignored paths (a file
    written while `.gitignore` still ignored it, then the rule removed; a change to a
    `.gitignore` is followed by a full reconciliation now), and then one that reconciliation
    exposed, the rename by letter case above.
  - Cold indexing costs 5–14 % more CPU than before this pass (nestjs 3.10 → 3.39 s, sqlglot
    3.69 → 4.20 s of one thread), for answers that no longer depend on the order of resolution
    and the argument types of Rust calls.

- **Found by the independent review before this release** (each with a test that fails on the code
  before the fix):
  - `check` found nothing when the indexed directory is a subdirectory of the git work tree, or
    under the user's `diff.noprefix` or `diff.mnemonicPrefix` setting (the same for `impact --diff`,
    and from a subdirectory for the files changed together in git history and for the edits a
    shell command made that the hooks follow); and it missed a file renamed only in its letter
    case when its content was unchanged.
  - An update handed single paths indexed files git never lists (in a nested repository or a
    submodule, beyond a symbolic link), and one such path switched the ignore rules off for the
    rest of the batch; now git is asked which of the new paths it lists, as a full discovery does.
  - An update also went wrong on a decomposed Unicode name (as macOS's watcher reports it), on a
    case rename handed over by its new name only, on a directory named like a file (`m.ts/`), on
    a link in a new directory, on a file grown past the size limit (its importers lost it), on
    spellings like `./src/` or `src//a.ts`, and on an index reopened and handed paths before any
    full update.
  - **On Node.js 26 an update failed** once a file already in the index changed (3.1.1 too: "Value is too large to be
    represented as a JavaScript number"): after a write to the full-text tables SQLite can report one
    of FTS5's own rowids, past 2^53, as the last inserted one, and Node 26's `node:sqlite` throws
    where 22 and 24 round it. Writes now read it as a BigInt. CI runs on Node 26 as well.
  - A failed first build in the background (the store busy, the disk full) left the server never
    updating the index again; the next call now builds it again.
  - Known and not fixed: outside git, an update handed single paths can index a file under a
    dot-directory or a re-included one under an ignored directory that a full walk skips, until
    the next sweep; a file staged with `git add` under an output-like directory is indexed at the
    next sweep, not at once.

### Added

- **`check_changes` sees more of a change left half done.**
  - Python: a call that passes a keyword the definition no longer takes.
  - A method that was removed or changed its signature is reported with the supertypes that still
    declare it and the subtypes that still override it, in files the change did not touch.
  - A signature that changed without changing its argument count (another result, a parameter
    renamed) lists its callers in files not touched.
  - `bench/eval-check.mjs` measures it on real commits applied in part: on the development
    repositories `check` points into the file a developer had to follow the change to for 61 of 103
    ripples (40 on 3.1.0; 59 before the second pass), and reports the developer's finished change
    with problems in 1 of 56 commits (12 on 3.1.0); on the held-out ones, run once with the code frozen, 177 of 288 (159)
    and 6 of 120 commits (18), and after the second pass 178 of 288 and 2 of 120
    ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#check-on-changes-left-half-done)).
- **`rename_symbol` (MCP) and `graph-indexer rename <symbol> <new-name> [--write]`.** Renames a
  definition where the index binds its uses, as an IDE does: the definition and its overloads, for a method the declarations it
  overrides and that override it, every reference bound to them with `exact` confidence, and the
  imports and re-exports that name it. Other definitions of the same name keep theirs; what could
  not be bound is listed, not edited. Without `apply: true` (`--write` on the command line) it
  lists the edits.
  - Run alone on the 17 rename tasks of the agent benchmark, graded by the TypeScript compiler and
    the Go type checker, it solved 15 at the first run (nestjs 11 of 11, Twenty 4 of 4) and all 17
    once the Go table-driven tests above were typed; it still solves the 17 with the checks below
    in place ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#rename-alone-on-the-refactor-tasks)).
  - Over MCP it is the one tool that is not read-only, and it is declared so (`readOnlyHint:
    false`, `destructiveHint: true`): a client that asks before running such a tool asks.
    `graph-indexer serve --read-only` (or `GRAPH_INDEXER_READ_ONLY=1`) starts a server on which
    it only lists its edits, over MCP and to the CLI queries the server answers on its local
    socket. The instructions `init` writes for agents name it in one line.
    Whether an agent uses it, and gains from it, has not been measured in sessions.
  - It writes every file or none. The index is brought up to date before anything is read from it
    (with a stale index it had renamed the call of another class's method and reported success);
    every edit is checked against the file as it is on disk; a file that changed, is read-only,
    is not a regular file or lies outside the repository stops the write before the first byte;
    files are written through a temporary one, and a failure half way puts the written ones back.
    The temporary file has a random name, is created exclusively and never through a link, and a
    file that is not valid UTF-8 is not rewritten (its other bytes would change).
  - It refuses instead of changing what the code means: a new name that a supertype or subtype
    already declares, that another file of the same Go or Java package declares, that is a local
    or a parameter where a use would be rewritten, that is a builtin or global the file uses
    (`len`, `console`), that is a reserved word (`_` in Go and Rust), or that would make an
    exported Go name unexported while other packages use it. A Go method's name is checked against
    its receiver type, not the package. A Java class its file is named after is not renamed: the
    file would have to be renamed with it.
  - A Rust trait's method is renamed with its `fn` in every `impl Trait for X`, from either side.
  - Uses of the name the index binds to nothing (a function passed as a value, `ns.name` through a
    namespace import, `T::name` as a method reference) are listed to check by hand, not edited; a
    member called on some other receiver (`params.get(…)`) is not among them.
  - It edits what follows from the definition and is no reference of its own: the closing tag of
    a JSX element, `@name.setter` on a Python property, `export default name` and `export { name }`
    in the defining file, a Python import continued with a backslash; a shorthand property
    `{ name }` becomes `{ name: newName }`, so the key other code reads stays.

### Security

- **Node.js 22.23.5+, 24.22.3+ or 26.13.1+** is now required (`engines`): the November 11, 2026
  Node.js security releases, which fix, among others, CVE-2026-123864 (HTTPS re-entrancy that can
  expose server memory, TLS private keys included), CVE-2026-126051 (a remotely triggered TLS
  server crash) and CVE-2026-123828 (an HTTP/2 heap buffer overflow). graph-indexer serves no
  HTTP or TLS itself, but it runs inside the Node.js the user has installed.
- In the first cut of `rename_symbol` (never released) the independent review found two holes,
  fixed before release: a link planted at the temporary file's predictable name made the write go
  outside the repository, and a server started `--read-only` still wrote for a CLI query sent to
  its local socket.
- CodeQL flagged, after the first 3.2.0 commit, a pattern new in this release that took quadratic
  time (`js/polynomial-redos`): the one that strips Java annotations from a parameter's type, on
  `@0(` repeated with no `)` (240,000 characters, 8.6 s). Stored signatures are cut to 800
  characters, so no index could reach it; it is a single linear pass now, identical in output (300,000
  random strings compared), with a test. The `v3.2.0` tag was moved to the commit that fixes it
  before 3.2.0 reached npm.
- graph-indexer has no npm dependencies; GitHub reports no code-scanning, Dependabot or secret
  alerts, and the CI actions are at their latest release.

### Changed

- **The PHP grammar is tree-sitter-php 0.25.1** (was 0.24.2): asymmetric visibility in constructor
  promotion, `clone` with arguments and PHP 8.6 partial application are parsed, and two faults of
  its heredoc scanner are fixed upstream. The symbols and references extracted from Laravel and
  Symfony (1,104 files) are the same with both. The other grammars are at their latest release,
  except Scala, whose grammar is publishing fixes daily at the moment and stays at 0.26.2.
- **Indexes are rebuilt on upgrade** (the index schema and the grammar manifest changed).
- **The README leads with the benchmarks**: two figures (`assets/benchmarks/`) and a summary of
  the comparisons with CodeGraph, codebase-memory-mcp, Serena, zvec-grep and grep, and of the agent
  rounds, including two new ones on 3.2 — Claude Haiku 5.5 (150 runs) and Qwen3.5-9B running on a
  Mac mini (18 runs), written up with every result in
  [docs/AGENTIC-BENCHMARK.md](docs/AGENTIC-BENCHMARK.md). The comparison with 2.x moved out of the
  README; it stays in [docs/BENCHMARKS.md](docs/BENCHMARKS.md#5-against-graph-indexer-2x).

---

## [3.1.1] — 2026-11-13

A security release. Upgrading is recommended for everyone; nothing else changes. Most of these need a
repository that was copied together with its `.git` directory (an archive, a shared folder) or that
commits symbolic links; one needs only a hostile tool call.

### Security

- **git runs nothing the indexed repository's config names, on every call.** Two git calls bypassed
  the hardening added in 3.0.1, so a repository with `core.fsmonitor` set in its `.git/config` ran
  that command: the post-tool hook's `git status` (after every shell command the agent ran) and the
  `models` view's `git ls-files`. Every git call now goes through one hardened function.
- **Filter and diff drivers named with `=` are switched off too.** git splits a `-c` argument at the
  first `=`, so the override for a driver named `x=y` set another key and left its clean filter or
  textconv command on, running it from `check_changes`, `change_impact` and the hook. The overrides
  now go through git's environment (`GIT_CONFIG_COUNT`), which holds any name; a git older than 2.31
  is not run at all on such a repository. git no longer descends into submodules, whose own config
  the overrides do not cover.
- **`.git/` is not served under another letter case.** On a case-insensitive file system (macOS,
  Windows) `read_code ".GIT/config"` read `.git/config`, which can hold credentials in remote URLs.
- **Nothing is written through links committed inside `.graph-indexer/`.** A repository that
  shipped `.graph-indexer/index.db-wal` or `resident.started` as a link to `~/.zshrc` had that file
  overwritten. Links inside the directory are now removed before anything is written, and an index
  committed to the repository is not opened (the database also runs in SQLite's defensive mode with
  `trusted_schema` off).
- **Files under a linked directory stay out.** A tracked `link/secret.ts`, where `link` points
  outside the repository, was indexed and served, because only the last component of a path was
  checked. Every component is now resolved, and devices and FIFOs are skipped instead of read.
- **`Cargo.toml`, `svelte.config.*`, `pom.xml`, `build.gradle`, `.gitignore`, Prisma schemas and
  migrations are read only as small regular files inside the repository**, like `package.json` and
  `tsconfig.json` already were: a `Cargo.toml` linked to `/dev/zero` grew the indexer past 5 GB, and a
  `schema.prisma` linked to a file elsewhere was read and shown.
- **`find_files` stops a glob that backtracks catastrophically** (`*a*a*a*a*a*a*a*a*b`: 97 s on one
  file name) after 5 s, as `search_text` does for regular expressions.
- **`.gitignore` patterns are matched without backtracking** (repositories without git), and
  `search_text` annotates its matches in linear time and keeps at most 50,000 of them: 10,000 matches
  in one file took 14 s, now about 1 s.
- **Tool arguments are held to their schema's bounds** (`depth`, `limit`, list lengths) whatever
  the MCP client sends.
- **Windows: nothing named `git`, `npx` or `graph-indexer` is run from the repository.** A bare
  command is looked up in the working directory first there, so a committed `git.exe` or `npx.cmd`
  ran. git is looked up on PATH only; the Claude Code and OpenCode plugins start npx from the home
  directory; `init` writes npx's absolute path; and `init` no longer takes a `graph-indexer` found
  through a relative or `node_modules/.bin` PATH entry.
- **Windows: another user cannot answer for the resident.** The named pipe's name now carries a
  random id kept in `.graph-indexer/`, so it cannot be created first by someone who only knows the
  repository's path.
- `SECURITY.md` now states the one network access there is (the opt-in, hash-checked
  `semantic install`) and lists every file read outside the index.

---

## [3.1.0] — 2026-11-08

### Added

- **Several queries in one call.**
  - `search_code` and `explore` take `queries: [...]` (up to 6) besides `query`, and the CLI takes
    `--or` once per extra query.
  - The results of each query are fused by reciprocal rank (k = 60), so an agent that does not know
    which of three names the code uses asks once instead of three times.
- **Documentation is indexed.**
  - Each Markdown heading (`.md`, `.mdx`, `.markdown`) is a `section` definition, named by its heading
    path (`Guide › Install`) and spanning to the next heading of the same or a higher level.
    `read_code` reads a section by its name.
  - Sections are kept in an index of their own and are searched only when the query asks for docs,
    design, the reason for something or a guide (or with `docs: true`). Code queries never see them:
    symbol search MRR@10 0.761 against 0.763 before, localization unchanged (file Acc@1 0.550).
  - `check_changes` and the hooks still report on code files only.
- **Optional semantic search (opt-in).**
  - `graph-indexer semantic install` downloads a static code embedding model
    (minishlab/potion-code-16M-v2, MIT, 32 MB, pinned revision, SHA-256 checked) into
    `~/.cache/graph-indexer/models`. With `GRAPH_INDEXER_SEMANTIC=1` search adds a fourth channel,
    by meaning, to the name, concept and file channels.
  - It runs in plain JavaScript, with no native code and no network after the install. Vectors are
    stored in the index as int8 and computed lazily, file by file, so an edit re-embeds only that file.
  - It is off by default because it does not help everywhere. Over the 377 search queries, top-5
    success rises from 0.841 to 0.859, and from 0.674 to 0.728 on queries written in words. On
    localizing 169 real commits it costs a little: file Acc@1 0.533–0.538 against 0.550 at the chosen
    weights, 0.485 at twice and four times them. So the default stays lexical and graph-based.
  - [docs/BENCHMARKS.md](docs/BENCHMARKS.md#3-symbol-search).
- **`explore` reads issues.**
  - When the query reads like an issue (a long text, code spans or blocks), definitions are ranked
    by where the issue's names meet (`src/query/issue.mjs`).
  - Names are matched by their words, so `DATE_DIFF`, `DateDiff` and `_date_diff_sql` are one
    term, and title terms weigh more.
  - A word in capitals that only names an entry of a table with 100 or more members (a token enum)
    is no longer looked up as a definition.
  - Offline, over 50 fresh issues ([`bench/agentic/localize.mjs`](bench/agentic/localize.mjs)):
    explore shows the code the fix changes in 25 issues instead of 12, given either the issue or the
    one-line keyword query agents write.
  - In real sessions this did not make fixing issues cheaper: cost 1.12 (1.01–1.25) and 1.03
    (0.96–1.12) of Claude Code alone in the pilots `issue1p` and `issue2`.
  - `init`'s instructions now suggest the issue's names and terms as the query.
  - [docs/AGENTIC-BENCHMARK.md](docs/AGENTIC-BENCHMARK.md#issues-as-written-explore-offline-and-in-real-sessions-issue1p-issue2-47-tasks-94-runs).
- **`check_changes` with `by_name: true` lists, apart, the test files that name a changed module in
  a string**, such as `transpile(sql, write="presto")` for `generators/presto.py`. They reach the
  change through a dialect, plugin or backend lookup that no reference shows. It is off by default.
  - Over 50 fresh issues, adding them takes the existing test files the gold fix affects from 11
    of 15 detected to 14 of 15, and the developer's test files from 86 % to 94 %.
  - The share of test files avoided falls from 88.5 % to 68.8 %.
  - The gain came from sqlglot, where the rule was found. On SymPy, measured afterwards, it found
    nothing more (1 of 2 affected files either way), so it stays opt-in. Neither setting reaches
    the goal of 99 % of affected files.
  - Measured with `localize.mjs select`, which runs the whole suite with and without the gold fix,
    the way NameRTS measures test selection.
- **B5, silent errors** (`bench/agentic/mine-b5.mjs`): tasks from real commits whose partial fix,
  the changed definition without the updates its existing users needed, breaks tests elsewhere.
  - The criterion was fixed before mining ([PLAN-IDE-AGENTE §4](docs/PLAN-IDE-AGENTE.md)).
  - `validate-fresh` checks that RIPPLE passes with the real fix and fails with the partial one.
  - 17 tasks with reviewed statements, from 8 repositories: sqlglot 6, haystack 3, sympy 2,
    sqlalchemy 2, mypy 2, scrapy 1, xarray 1. The goal is 30.
  - A test of RIPPLE that does not run with the partial fix (its module, a conftest or an import
    no longer loads, or its file never finishes) now makes the task loud, as rule 3 says; the
    miner used to count it as broken. `mine-b5.mjs --recheck` applied the rule again to every kept
    task and withdrew 8, six of them already stated. A test missing while its file ran cleanly
    does not exist without the rest of the fix and is dropped from RIPPLE instead.
  - The miner stops when a repository has no virtualenv and `GI_PYTHON` is unset, and the test
    runner takes pytest from `GI_PYTHON` when `GI_PYTEST` is unset. Without them every file
    "crashed" under the system Python and read as loud.
  - Test runs remove the result files that runs killed on their timeout left behind.
  - A first pilot (Sonnet 5.5 against Haiku 5.5, 6 B5 tasks with 6 questions and 4 refactors,
    128 runs; [AGENTIC-BENCHMARK](docs/AGENTIC-BENCHMARK.md)) found no silent error in either model
    or arm: RIPPLE passed in all 48 B5 runs, so these tasks cannot show the B5 target. Haiku cost
    about an eighth of Sonnet and solved the same; graph-indexer cost 1.22 (1.03–1.35) of no index
    on B5 with Haiku and 1.00 with Sonnet.
- **Bench: the repositories' code runs sandboxed.** Tests at mining, measuring and grading run
  under `bench/agentic/sandbox.sb` (`sandboxed()` in `lib.mjs`):
  - no network beyond localhost;
  - no writes outside the checkout and temporary directories;
  - no reads of credentials;
  - it fails closed.
- **Bench: test runs share the machine.** Parallel runs use only idle cores (`fairJobs`), and the
  rule that drops slow tests uses CPU time instead of the wall clock.
- **[docs/PLAN-IDE-AGENTE.md](docs/PLAN-IDE-AGENTE.md)**, the active plan: graph-indexer as the
  agent's IDE and memory (exact references, the impact of an edit, verification), with B3 as a
  no-regression check and a new bench of silent errors (B5).

- **The arena's session axis** (`bench/agentic/competitors.mjs`, arms `cc+codegraph`, `cc+cbm`,
  `cc+serena`, `cc+serena-prompt`): Claude Code sessions with CodeGraph 1.6.2,
  codebase-memory-mcp 0.11.0 or Serena 1.7.0, each installed by its own installer or guide, next
  to graph-indexer and to no tool. `session-round.mjs --in-repo` runs sessions in the repository
  with the task as the prompt and the installed files committed first. `cleanup.mjs` frees a
  graded round's worktrees and checkouts, and `session-round` runs it at the end. New
  compiler-verified question set `qa-nestjs-r7`. Result (`arena1`, 170 runs, Sonnet 5.5): graph-indexer is the
  only tool the agent called and the only arm that answered all 11 questions. Its cost against
  CodeGraph was 0.65 / 0.74 / 0.87 (questions / refactors / issues), against codebase-memory-mcp
  0.79 / 0.91 / 0.96, and against Serena 0.87 / 0.93 / 1.12. It loses to Serena on issues, where
  Serena's system prompt, not its tools, carries the gain (control `arena1b`, 45 runs).
  [docs/AGENTIC-BENCHMARK.md](docs/AGENTIC-BENCHMARK.md#against-other-tools-in-real-sessions-arena1-34-tasks-170-runs).

- **`explore`**: one call that opens a task. For a question, bug or feature in words and/or named
  symbols it returns the most relevant definitions with their code (line numbers kept for
  editing), their direct callers, overrides and subclasses, one shared card of where the names
  that code uses are defined, and the tests that reach it with the command to run them — inside
  `max_tokens` (default 2,000), naming what it left out. It composes the existing engine (search,
  references, method families, tests) and loads up front alongside `find_references`. CLI:
  `graph-indexer explore <task in words> [--symbols a,b] [--path P] [--max-tokens N]`. Not yet
  measured in agent sessions ([docs/PLAN-REFERENCIA.md](docs/PLAN-REFERENCIA.md) §1.1–1.2).
- **`init` ends with an answer about your repository** (`graph-indexer demo`): it builds the index
  and picks a method that shares its name with other definitions, then shows what `grep -w` returns
  for that name next to the calls the index binds to that one definition — on nestjs,
  `NestApplicationContext.get`: 4,238 grep lines in 300 files against 129 calls in 67 files.
  `--no-demo` skips it.
- **HTTP routes and their handlers** (`graph-indexer routes [path | METHOD /path]`), the edge no
  compiler sees: FastAPI and Flask decorators (with `APIRouter(prefix=…)` / `Blueprint(url_prefix=…)`
  prefixes), NestJS controllers, Spring mappings (with the class's `@RequestMapping`), Express /
  Fastify / Koa / Hono and Gin / Echo / chi / net/http registrations, whose handler argument is
  bound through the index. Route parameters match in any syntax (`{id}`, `:id`, `<int:id>`).
  `explore` follows a route in its question — "what happens on POST /owners/42/edit" — to the handler
  and says the framework calls it.
- **`graph-indexer report`**: a summary to paste into an issue — versions, index size, the share of
  calls bound and exact per language, warm latencies — with no paths, names or code. A "wrong
  answer" issue template asks for it and for the command that reproduces the problem.

- **The arena** (`bench/arena/`): any code-intelligence tool with an MCP server is scored against
  the same compiler and type-checker oracles and samples as graph-indexer (`eval-graph.mjs` and
  `eval-graph-python.mjs` take `--systems`), with its answer size, plus cold index time and size
  (`arena.mjs speed`). Tools are declared in a JSON file written from what their servers expose;
  graph-indexer's own server entered that way matches its native scores within 0.007.
  First results with CodeGraph 1.6.2 and codebase-memory-mcp 0.11.0 (`bench/arena/systems.json`):
  on nestjs (TypeScript oracle) precision / recall 0.993 / 0.886 against 0.743 / 0.755 and
  0.559 / 0.263; on fastapi (pyright) 0.997 / 0.826 against 0.652 / 0.363 and 0.929 / 0.571; cold
  index 1.9 s against 3.0 s and 11.8 s on nestjs. graph-indexer's answers are the largest (310
  tokens median against 80 and 96). Answers that name declarations instead of lines are read
  as an agent reads them (the declaration's lines that contain the name as code).

- **Rust checked against rust-analyzer** (`bench/eval-graph-rust.mjs`) on serde_json, ripgrep and
  tokio, and fixed where it disagreed: calls inside macro arguments and items inside item macros
  (`tri!(…)`, `assert_eq!(…)`, `cfg_rt! { … }`), the crates of a workspace used by name, modules in
  the 2018 layout, `use a::b::module`, and paths walked module by module (`crate::T::new()`,
  `super::f()`, `Enum::Variant`, `de::Trait`). On the same samples precision / recall went from
  0.895 / 0.523 to 0.955 / 0.841 (serde_json), 0.914 / 0.555 to 0.941 / 0.768 (ripgrep) and
  0.887 / 0.389 to 0.930 / 0.582 (tokio). Rust moves to the verified level. Every other oracle
  (TypeScript, six Python, three Go, three Java repositories) gives the same scores as before.

- **Python: three fixes found on flask and click.** An absolute import resolves only from an
  import root (`import json` inside `flask/json/` is the standard library, not that package);
  `import a.b` also binds `a`; names inside the subscripts of qualified generics
  (`t.Optional[Command]`, `t.Callable[[Ctx], "Group"]`) are type references. click's recall
  against pyright goes from 0.888 to 0.980, flask's from 0.909 to 0.929; no repository loses.

- **Dependency injection (NestJS)**: what an `@Inject(TOKEN)` receives — the `provide: TOKEN,
  useClass | useExisting | useFactory | useValue` or `ClientsModule` registration — is shown by
  `find_references` (on the provider: where it is injected; on the token: who provides it) and
  `explore` ("receives by injection"), and `graph-indexer inject [name]` lists every token. Checked
  by hand on Twenty and nestjs: 45 provider claims for 40 injection points, none wrong; one
  provider computed at run time is not found.

- **Dependency injection (Spring)**: the bean an `@Autowired` / `@Inject` / `@Resource` field,
  a component's constructor, a `@Bean` method's parameter or a Lombok `@RequiredArgsConstructor`
  field receives — chosen by `@Qualifier`, `@Primary` and name as Spring does, within the
  application the class belongs to (read from `pom.xml` / `build.gradle`); Feign clients, Spring
  Data repositories and MyBatis mappers are named as proxies generated at run time. Shown by
  `find_references` (on a bean: where it is injected, or where another bean wins; on an interface:
  which bean fills each point), `explore` ("receives by injection") and `graph-indexer inject`.
  Checked by an independent reading on spring-petclinic, piggymetrics, jhipster-sample-app and
  mall: 312 injection points; the first reading found 3 wrong claims and 1 missed point, all fixed
  ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#dependency-injection-spring)).

- **Vue and Svelte components.** `.vue` and `.svelte` files are indexed: the `<script>` as
  TypeScript, and each template tag of a component the script imports (`<UserCard>`,
  `<user-card>`) as a use of that component, so `find_references` on a component lists where it is
  rendered. SvelteKit's `$lib` / `kit.alias` and `package.json` `imports` (`#/*`) resolve. On
  open-webui 3,602 of 3,604 such tags are bound, every one to the file imported; on vue-vben-admin
  1,178 of 1,179, the 207 direct imports all to the file imported and 80 of 80 sampled through
  barrels and workspace packages correct
  ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#components-in-vue-and-svelte-templates)).

- **ORM models: tables, migrations, Prisma's client.** Prisma `model` blocks, Django models,
  SQLAlchemy / SQLModel tables and TypeORM entities, each with the table its ORM gives it, the
  migration statements that name that table (SQL, Alembic `op.*`, TypeORM `queryRunner`, Django
  operations and data migrations) and, for Prisma, the client calls that use the model
  (`prisma.envelope.findFirst(…)`, typed only by the generated client). `find_references` on a
  model (or a Prisma model's name) and `explore` show them; `graph-indexer models [name]` lists
  them. Checked by an independent reading on documenso, full-stack-fastapi-template,
  django-oscar and twenty: of 2,671 migration statements and 1,073 client calls claimed, none
  wrong; the models and statements it found missing were added
  ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#orm-models-their-migrations-and-prismas-client)).

### Changed

- **Kotlin grammar built from `fwcd/tree-sitter-kotlin` d6af96d** (2026-10-31; still no release
  after 0.3.8), with the procedure of 3.0.2, whose build of 5b7b9b7 was first reproduced byte for
  byte. It reads Kotlin 2.x syntax that left ERROR regions before: guard conditions in `when`
  (`is X if cond ->`), `..<`, `$$` strings, context parameters, binary literals, `suspend {}`
  lambdas. On 3,147 files of okhttp, kotlinx.coroutines, nowinandroid, Exposed and the android
  fixture, files with an unreadable region go from 107 to 2 (both templates with
  `{{packageName}}`), symbols from 43,306 to 43,629 and references from 306,426 to 307,084. 334
  members that error recovery had cut out of their class are back in it; the only 2 symbols that
  disappear were local `val`s taken for properties after a parse error.
- **Full and large updates parse on several threads.** Extraction (tree-sitter parse and queries)
  runs in a pool of worker threads while the main thread writes earlier batches to SQLite; a file
  the pool fails on is parsed again inline. The index written is identical (checked on nestjs:
  symbols, references and imports). A full nestjs index on 4 CPUs: 3.3–3.8 s instead of 4.5–4.7 s.
  Updates of fewer than 48 files parse inline as before; `GRAPH_INDEXER_WORKERS` sets the number of
  threads (0 turns the pool off).

### Fixed

*What #5 showed for Kotlin, made general: answers no longer present what the index could not see as seen.*

- **A qualified name whose owner declares nothing of that name is reported, not replaced.**
  `refs RefreshPort.execute` used to answer with the uses of another type's `execute` (#5's
  `OtherPort.execute`) under a "matches 2 definitions" note, and could add "Complete". It now says
  that nothing indexed as `RefreshPort` declares `execute`, lists the definitions of that name, and
  names the lines where `RefreshPort` appears in code the parser could not read. A qualifier that
  names the file or a directory (`utils.helper`, `pkg.mod.func`) still finds the top-level definition.
- **A call on a receiver declared as a type the index lacks is no longer bound by name.** A
  parameter typed with a library type (`p: Admin` from kafkajs) or with a type in a file the parser
  could not read was bound to the only member of that name in the repository, as "likely". The call
  now stays unbound and shows under "Possibly missed" when its file mentions the type. Checked
  against the TypeScript compiler: of the 207 bindings this removes in nestjs and Twenty, none was
  correct (26 bound DOM methods to repository code, such as `TextDecoder.decode` to
  `JwtWrapperService.decode`; the other 181 were calls into libraries). Type parameters and wrappers (`T`, `InstanceType<typeof X>`) keep the old fallback. The
  compiler oracles (nestjs, Twenty, gin, spring-petclinic) give the same precision and recall.
- **"Complete" is limited to what the parser read.** `find_references` and `call_graph` say
  "Complete in the files the parser read" and list the lines where the name occurs in code the
  parser could not read (an ERROR region, give or take a line), where a use can be missing or
  bound to another definition.
- **The index records which lines the parser could not read**, not just whether a file had an
  error, and no longer counts a token the parser inserted to keep the structure (a TSX
  `` styled.div<Props>`…` ``, which flagged 370 files of Twenty, loses nothing). Indexes are rebuilt.
- **Python 3.15 lazy imports** (`lazy import x`, `lazy from m import y`, PEP 810) are read as
  imports; tree-sitter-python does not know the soft keyword yet.
- **The `init --hooks` test** no longer depends on graph-indexer being installed globally on the
  machine that runs it.
- **Rust: methods belong to the impl of the type their file sees.** A workspace can have several
  types of one name (ripgrep has four `RegexMatcher`s, one per crate); the methods of every
  `impl RegexMatcher` were members of all four, so `RegexMatcher::new` in the printer crate bound
  to the test helper's. An impl's owner is now the type its own file resolves under that name, or
  one of the same Cargo package. ripgrep's `RegexMatcher::new` goes from 0 of 96 uses to all 96.
- **Rust: `impl Trait for &'a mut T`** made the methods' owner the text `&'a mut T`, so `self`
  inside them had no type (serde_json's whole `Deserializer`).
- **Rust: a bare name is never a method.** A parameter or local `path` passed as an argument was
  bound to a method `path` declared in an `impl` block of the same file; a macro (`suffix!`) to a
  method through `use super::*`. Methods with a receiver are no longer items of their module (Rust
  and Go).
- **Rust: 2018 module paths.** `mod runtime; pub use runtime::Runtime;` names the child module,
  not an external crate, so `use tokio::runtime::Runtime` resolved to nothing in tokio's own tests.
- **Rust: types the index did not follow**:
  - tuples: `let (tx, rx) = channel()` with `-> (Sender<T>, Receiver<T>)`, `for (i, x) in
    xs.iter().enumerate()`, and the fields of a tuple struct (`self.0`);
  - wrappers built in place: `Arc::new(x)`, `Box::pin(f)`, `Pin::new(&mut x)`, `Rc::clone(&x)`;
  - a crate's own `Mutex`, `RwLock` or `Semaphore` is that type, not a transparent wrapper;
  - type parameters stand for their bound: `fn f<R: Read>(r: &mut R)`, `R::decode(r)`, a field
    `formatter: F` in `impl<W, F: Formatter>`, `where` clauses;
  - patterns: `Value::Object(map) =>` and `if let Self::Number(n) = …` bind the variant's field,
    `other =>` the matched value, `if let Some(x)` / `Ok(x)` the wrapped value;
  - `Self::new()`, and sequential shadowing (`let x = a; let x = x.to_map();`) with block,
    match-arm and `if let` scopes, so a name rebound elsewhere in the function no longer erases
    both types;
  - `clone()`, `unwrap()`, `get_mut()`, `upgrade()` and the like keep the value only when its own
    type has no method of that name (tokio's `Weak::upgrade` returns a sender);
  - longer path calls (`grep::regex::RegexMatcherBuilder::new()`) and associated types
    (`type Value = …;` inside an impl is not the crate's `Value`).
- **Rust: calls through traits.** tokio recall 0.799 → 0.838, serde_json 0.925 → 0.947, precision
  up on both (docs/BENCHMARKS.md, third round):
  - a type parameter with several bounds (`W: AsyncWrite + AsyncSeek`, `where` clauses, `impl A +
    B`, `dyn A + B`) has the methods of each, not only the first trait's: tokio's
    `AsyncSeek::poll_complete` goes from 0 of 19 uses to 17. Also through a field typed by the
    parameter, a method returning it, and pin-project's `self.project()`;
  - trait-path calls (`SerializeSeq::serialize_element(self, v)`, `Debug::fmt(n, f)`, `<T as
    Trait>::m(x)`) reach the impl of that trait for the first argument's type. Methods record the
    trait of their impl block (shown as "implements"), so `Debug::fmt` and `Display::fmt` of one
    type are two methods;
  - the uses of a trait's method include the calls of its implementations, as rust-analyzer counts
    them;
  - methods of one name in impls of different types (`Cursor<Vec<u8>>`, `Cursor<&mut [u8]>`) or
    traits are no longer merged as redeclarations, `self.m()` reaches the `m` of its own impl block,
    and a call on a value prefers the impl for the value over the one for `&T`;
  - a blanket impl (`impl<M: Matcher> Matcher for &M`, `… for Box<M>`) belongs to the trait, and
    `f32::to_bits(self)` inside `impl Float for f32` is the primitive's method, not recursion.
- **Java: overloads of one arity bind by argument types.** Calls record the types their arguments
  show (literals, typed locals and fields, `new`, casts, array elements, `"a" + x`), and among
  overloads taking that many arguments the resolver keeps those the types fit, exact matches
  before widening and boxing: `append('-')` is `append(char)`, not `append(String)`.
- **Java: a single-type import from a library package** (`import java.io.UncheckedIOException;`)
  is the library's type, not a same-name class elsewhere in the repository.
- **Java: `Outer.this.m()`**, `new Node(…)` inside `Node` (the class, not its constructor), and
  nested types named through their outer one (`Token.TokenType.EOF`, `Map.Kind.valueOf(…)`).
- **Go: constants and variables declared with a type** (`ByCid SortOpt = "cid"`) carry it, so a
  local assigned one (`s := ByCid; s.IsValid()`) is typed.
- **Python: names inside tuples and sets** (`(InvalidSchema, "x")` in a parametrize list) are uses.
- **Bench: `eval-graph-rust.mjs` reads inactive code from rust-analyzer 1.9x**, which reports it through
  pull diagnostics and as `inactive_code`: with 1.99 the oracle saw no inactive line, so uses in
  `#[cfg]`-disabled files and items counted against graph-indexer (tokio: 20,195 inactive lines).
- **Indexing no longer overflows the stack on a field assigned an element of itself**
  (`self.impl = self.impl[0]`, in SQLAlchemy's `test/perf`): each lookup added one element access
  to the type, without end, and the whole index failed. A type now stacks at most 8 element
  accesses. The four reference oracles give identical results.
- **Names built into regular expressions are escaped in full** (`src/util/regex.mjs`), not only
  their `$`; the location query `file.ext:name` no longer backtracks polynomially on long input.
  Identifiers are matched as before: the four reference oracles give identical results.
- **`check` no longer says "overridden, so not reached" of a subclass whose own version uses the
  changed one.** Examples are `TRANSFORMS = {**MySQLGenerator.TRANSFORMS, …}` and `super().m()`.
  - Such subclasses, and their subclasses, are now listed as running the changed code, with their
    tests.
  - `change_impact` and the symbol facts count them too.
  - On sqlglot-1a782c55, `check` had missed `test_singlestore.py`, which the fix breaks.
- **`check` no longer flags calls to a Python `@classmethod`** as not fitting ("takes 2 arguments"):
  its `cls` was counted because a classmethod is marked static. On the 50 gold fixes of the fresh
  issues it now reports no problems.
- **Bench:** sqlglot's test hint gave `unittest discover tests`, which fails to import the suite;
  it now gives `discover -s tests -t .`.

- **Hooks follow work done in the shell.** On Sonnet 5.5 the B3 sessions read files with
  chained `cd repo; sed -n a,bp f; sed -n …` commands and edited them with Python heredocs and
  `sed -i`; the post-tool hook recognised only a single read after `cd DIR &&`, and checked edits
  only after the edit tool. It now splits a shell line into its commands (outside quotes and
  heredoc bodies, paths resolved against a `cd`) and resolves every read in it, and after any
  other shell command runs the edit checker on the source files that command changed (working-tree
  files whose modification time moved). Replaying the b3h3 pilot's `cc+gi+hooks` runs: context on
  50 of 191 calls instead of 33. Measured in sessions (b3h4, 15 issues, Sonnet 5.5): the hooks
  named 256 definitions and followed shell edits in 14 of 15 sessions, the agent still never
  called graph-indexer, and the arm cost 1.07 (1.01–1.12) of working without it — a loss.

- **TypeScript default exports.** `export { default as X } from './x'` now follows to x's default
  export; an anonymous `export default function () {}` counts as exported; a default import binds
  to the module's own definition or default export before anything the module itself imports
  under the importer's name. Found on vue-vben-admin; the TypeScript, Python, Go and Java oracles
  give the same scores as before.

- **Claude Code 2.1.296 saw no graph-indexer tools.** It speaks MCP 2026-07-28, where every result
  states `resultType: "complete"`; graph-indexer's results did not, so the server connected, its
  instructions arrived, and `tools/list` was ignored — no tool, not even a deferred one. Results of
  that protocol version now carry it (checked in a real session: the nine tools are listed and
  `explore` answers). With it, the per-tool `anthropic/alwaysLoad` mark works again: `explore` and
  `find_references` load up front (about 1,100 tokens with the instructions, against 3,000 for
  marking the whole server).

- **Python references, measured against pyright** on six repositories
  ([docs/BENCHMARKS.md](docs/BENCHMARKS.md), `bench/eval-graph-python.mjs`): recall rises on all six
  (httpx 0.832 → 0.946, rich 0.867 → 0.971, fastapi 0.986 → 0.998) and precision on five (httpx
  0.910 → 0.998). `from pkg import submodule; submodule.X` no longer finds what `pkg/__init__.py`
  re-exports as X; names re-exported from an uninstalled package are external instead of bound to a
  same-name definition; untyped parameters and other locals shadow repository names; functions
  nested in a function are no longer reached from outside it; `return name`, `A | B` unions,
  `except` clauses, dictionary keys, generic arguments, `__all__`, `TypeVar(bound=…)`, `Class.attr`
  and submodule chains are uses; `self.x` under a base class's property `x` is that property.
  TypeScript (nestjs) and Java (spring-petclinic) are unchanged or better.
- **References in JavaScript/TypeScript modules**: a value read the extractor left unscoped (a
  lambda parameter, a block-scoped `const`) was bound by name, at 0.6 confidence, to a top-level
  name of another module (`cases.filter(c => …)` → `export const c` elsewhere). An ES module sees
  another module's names only through an import, so such reads no longer bind across modules.
  Reference accuracy on nestjs against the TypeScript compiler is unchanged (dispatch oracle,
  399 symbols: precision 0.998, recall 0.937).
- **Agent benchmark, mined Python issues (B3).** Sessions ran tests with the system Python
  (no pytest) while grading used a virtualenv: they now get the grading virtualenv first on their
  `PATH`, and the preflight checks it inside a session. `unittest` outcomes are recorded by a result
  object instead of read from verbose text, which missed tests whose subtests fail. Mining puts SQL
  fixtures in the hidden tests (and runs the modules that read them), runs each state twice to drop
  flaky tests, and `validate-fresh.mjs` checks every task through the grader (base fails, the real
  fix solves it three times). The fourth round's 11 tasks pass it unchanged.
- **"Defined elsewhere" card**: an unbound call no longer matches a constant or variable by name
  (`Math.max(…)` listed a `const max` from another file).

---

## [3.0.2] — 2026-11-08

Kotlin `fun interface` support, contributed by [@jhernandez-movicoders](https://github.com/jhernandez-movicoders)
([#5](https://github.com/MaquinaTech/graph-indexer/issues/5), [#6](https://github.com/MaquinaTech/graph-indexer/pull/6)),
and a Claude Code plugin that meets the plugin directory policy.

### Fixed

- **Kotlin `fun interface`** ([#5](https://github.com/MaquinaTech/graph-indexer/issues/5)). The vendored grammar
  (`fwcd/tree-sitter-kotlin` 0.3.8) could not parse a SAM interface (`fun interface Port { fun execute() }`).
  The interface was missing, and its method became a top-level function. Calls through it were then bound to
  another method with the same name, while `refs` still reported the list as complete.
- **The Kotlin grammar is now built from `fwcd/tree-sitter-kotlin` 5b7b9b7.** That commit adds `fun interface`
  ([fwcd/tree-sitter-kotlin#169](https://github.com/fwcd/tree-sitter-kotlin/pull/169)) and is in no release yet.
  It was built with `tree-sitter build --wasm` (tree-sitter-cli 0.25.10, the runtime's version).
  - Measured on a 442-file Kotlin/Spring service: the 44 `fun interface` declarations and their methods are now
    indexed.
  - Resolved references go from 7,434 to 7,835, and exact ones from 5,325 to 5,545.
  - No file loses a symbol. The one with one fewer had a local `val` taken for a property after a parse error
    that the new grammar no longer makes.
  - The grammar manifest is part of the index fingerprint, so existing indexes are rebuilt.

### Changed

- **The Claude Code plugin listed in the plugin directory is Markdown and JSON only.** The directory
  accepts command hooks, local MCP servers and scripts only from verified organizations, so
  `integrations/claude-code` now holds the `code-structure` sub-agent (with the `name` and `description`
  frontmatter keys only), a `setup` skill that tells Claude how to connect the MCP server
  (`claude mcp add graph-indexer -- npx -y --prefix / graph-indexer@3.0.2 serve`, with the user's
  consent) and the manifest.
- **The full plugin (MCP server, hooks, sub-agent) moved to `integrations/claude-code-local`** for manual
  installs; `init --hooks` gives the same result without a plugin. Its launchers are pinned to the exact
  release: the hook client ran `graph-indexer@3`, a range, and now runs `graph-indexer@3.0.2`. A test
  keeps every pin equal to `package.json`.

---

## [3.0.1] — 2026-10-23

A security release. Upgrading is recommended for everyone; nothing else changes.

### Security

- **Node.js 22.23.4+, 24.22.1+ or 26.12.1+** is now required (`engines`). These are the October
  2026 Node.js security releases, which fix CVE-2026-111497 (out-of-bounds write in the Brotli
  decoder, remote code execution) and nine other vulnerabilities in TLS, DNS, HTTP keep-alive,
  `crypto.randomUUID()` and the Permission Model. graph-indexer does not decompress Brotli itself,
  but it runs inside the Node.js process the user has installed.
- **npx no longer runs a copy of graph-indexer from the repository.** Started from a repository
  that ships `node_modules/graph-indexer` (3.x) with its `.bin` entry, `npx -y graph-indexer@3`
  ran that code instead of the published package: the Claude Code plugin's hooks and MCP server,
  the OpenCode / Kilo Code plugin and the configurations written by `init` did, on opening the
  repository. Every npx command now passes `--prefix` so only the published package runs. Re-run
  `npx -y --prefix / graph-indexer@3 init` to rewrite existing configurations.
- **`check_changes` refuses a `base` that git would read as an option.** `base: "--output=<file>"`
  made `git diff` create or truncate any file the user can write. A revision must not start with
  `-` or contain whitespace.
- **`read_code` reads only files inside the repository.** `../../etc/hosts` and a tracked symbolic
  link to a file elsewhere were read and served. Paths are now resolved (`..` and links) and must
  stay under the root; `.git/` and `.graph-indexer/` are not served. `search_text` and
  `check_changes` skip links out of the repository too.
- **`search_text` stops a regular expression that backtracks catastrophically** (`(a+)+$`) after
  5 s and says so, instead of blocking the server and every other request.
- **The suggested test commands quote every file name** (a test file named `t$(cmd).test.ts`
  reaches the runner as a name, not as a command substitution), since agents run those commands
  as they are; test names that are not plain identifiers get no command.
- **git runs nothing that the indexed repository's own config names**: `core.fsmonitor`, hooks
  (`core.hooksPath`), signature verification (`log.showSignature`), clean/smudge/process filters,
  `diff.external` and textconv drivers are switched off on every git call, for repositories copied
  together with their `.git` directory. Required filters such as Git LFS's no longer fail the diff.
- **A `.graph-indexer` committed as a symbolic link is refused** instead of having the index (which
  contains excerpts of the source) written wherever it points. The directory is created with mode
  0700. The hook clients only talk to a socket, and a socket directory, owned by the user.
- **Manifests are read only as small regular files inside the repository**: a `tsconfig.json`,
  `package.json` or `go.mod` linked to `/dev/zero` no longer hangs the indexer.
- **A file whose syntax makes queries super-linear** (tens of thousands of chained calls) is given
  up after 15 s instead of stalling the index.
- **A field assigned an element of itself** (`self.impl = self.impl[0]`) no longer overflows the
  indexer's stack.
- **Names are escaped as regular expressions** wherever they are matched in text, not only `$`, and
  a `file:name` target no longer backtracks polynomially.
- **`init` does not write through links the repository committed** (`CLAUDE.md` → `~/.zshrc`,
  `.claude` → `~/.claude`); it stops and names the file.
- **Per-session hook state** lives in a per-user directory with mode 0700 and is written
  atomically, so another user of a shared temp directory cannot read it or redirect the write.
- On Windows, the hook clients quote the arguments they hand to `cmd.exe`.

---

## [3.0.0] — 2026-09-23

A rewrite around one goal: give coding agents answers that are exact, current and small.
Search, a real reference graph, change impact and edit checks, from a zero-dependency package
that needs no model, network or native build. Measured offline against the TypeScript compiler
and real commits, and end to end with coding agents
([docs/AGENTIC-BENCHMARK.md](docs/AGENTIC-BENCHMARK.md)).

### Breaking

- **Node.js 22.5+** is required (the index uses the built-in `node:sqlite`).
- **New tool surface** (eight read-only MCP tools): `search_code`, `search_text`, `read_code`,
  `find_references`, `call_graph`, `change_impact`, `check_changes`, `outline`. `get_symbol`
  (one definition by name, which `read_code` replaced) stays callable for clients configured for
  it. The 2.x tools and their option set are gone.
- **Lean tool surface.** Only `find_references` asks MCP clients that defer tools behind a tool
  search to load it up front — it was 62 of the 64 graph-indexer calls in real sessions; the
  others are found through the tool search. Descriptions, the server instructions and the
  CLAUDE.md / AGENTS.md block are a few lines each: graph-indexer adds 1,190 tokens to a Claude
  Code prompt instead of 2,930, re-read at every turn.
- **Removed:** dense embeddings, Ollama/MLX/in-process embedders, LLM enrichment and reranking,
  the watch daemon, sealed mode and its attestation, taint tools, and the grammar auto-installer.
  Search is lexical + structural and needs no model.
- **CLI:** `graph-indexer init | serve | index | status | search | grep | files | read | symbol |
  refs | callgraph | impact | check | outline | hook`. `idx-mcp` and `idx-index` remain as aliases of
  `serve` and `index`.
- The index lives in `.graph-indexer/index.db` (SQLite); 2.x index files are ignored.

### Added

- **Bundled parsing.** web-tree-sitter 0.25 and 16 grammars (JavaScript, TypeScript, TSX,
  Python, Go, Java, Kotlin, Scala, C#, Rust, C, C++, Ruby, PHP, Bash, CSS) vendored as
  WebAssembly with pinned versions and checksums; nothing is downloaded or compiled.
- **Reference graph.** Every call, instantiation, type use, inheritance, decorator, value and
  member-read reference is bound to its definition through lexical scopes, the enclosing type and
  its bases, imports (barrels, tsconfig paths, workspaces, Go modules, Python packages — including
  a module reached as an attribute of a package alias, `exp.Column` through `from pkg import exp`
  and star re-exports, where a later import rebinds the name — Rust crates, C includes), packages
  and globals, with a confidence label. `find_references` includes
  overload sets and calls through base types, labelled. Ambiguous and standard-library method
  names (`get`, `set`, `apply`…) stay unbound instead of being guessed; `super()` calls reach the
  parent's method only. Go implicit interface satisfaction, field reads and struct literal keys;
  Python `super()`, string annotations and `self` attributes as fields; TypeScript computed keys
  and `typeof`.
- **Receiver type inference** across languages: annotations, initialisers, casts, `await`,
  declared and inferred return types (including generic bounds and defaults, and `Self`/`this`),
  value roots (`export const NestFactory = new NestFactoryStatic()`), fields and
  constructor-injected dependencies, collections and their elements (`xs[i]`, loops, array
  callbacks, `list.get(0)`), optional/nullable and wrapper types, closures and access chains
  (also fluent chains formatted one call per line, and chains that start with `(await …)`).
  Callback parameters without annotations take their types from the signature of the function
  they are passed to (`helpers.connect((err, socket) => socket.send())`). Members of primitives
  and collections are never guessed.
- **Hybrid search** over symbols: exact/qualified name channel, BM25F over name, signature, doc,
  path and body, file-level relevance, a concept thesaurus, interpretable priors and PageRank
  centrality, with per-file diversification.
- **Maps and dictionaries** in the type model (`Map<K, V>`, `dict[K, V]`, `HashMap<K, V>`, Go
  `map[K]V`, classes that extend them): `m.get(k)`, `m[k]` and `m.values()` reach the value type.
- `find_references` states where other same-name references resolve, separates plausible unbound
  call sites (in files that use the type or a subclass inheriting the member) from unrelated
  ones, says when a list of calls is complete, and lists members named by string
  (`sinon.stub(obj, 'name')`, `jest.spyOn`, `getattr(o, "name")`, `patch("pkg.C.name")`), which a
  rename has to update too. For a class or interface it lists every type that inherits it,
  directly or through a subclass (and through which one); `path` limits any list to a directory.
  Ambiguous names list the alternatives as ready-to-use qualified targets (overloads count as one
  definition).
- **`read_code`** (`graph-indexer read`): reads symbols (`Class.method`), line ranges
  (`path:120-180`) or files, up to 12 per call, with line numbers — and under each one, where
  every name the code uses is defined (file:line, signature, first doc line), about one line per
  dozen lines read, so following a call or a type is a read of the listed targets rather than a
  search. A symbol also shows what it overrides, who uses it and the tests that reference it; a
  file over 300 lines comes back as its outline unless `full` is set; a definition already shown
  in the same answer is not listed again.
- **`search_text`** (`graph-indexer grep`): text search over every file — code, configuration,
  docs. Each code match carries its enclosing definition and, for identifiers, the symbol it
  refers to, one compact line per match; when the search did not match the definition of the
  name it looked for (wrong file, a pattern that misses the definition line), it says where the
  definition is. `graph-indexer files` finds files by path or glob.
- **Change impact:** call sites to update, overrides and implementations, transitive dependents
  by distance, tests that exercise them (including describe blocks), public surface, git
  co-change history, blind spots, and `diff: true` for the uncommitted working tree; "risk:
  unknown" when the graph cannot tell.
- **`check_changes`** (`graph-indexer check`): verifies uncommitted edits without building —
  syntax errors introduced, calls that no longer fit a changed signature, removed or renamed
  definitions still in use, callers the edit did not touch — and names the tests to run with the
  command for the project's runner (jest, vitest, mocha, pytest, unittest, Django, go test,
  cargo, Maven/Gradle). About 1 s on nestjs.
- **Freshness:** file watcher plus stat sweeps; changed files are re-indexed before every answer
  and re-validated before their lines are rendered. Symbol ids stay stable across edits.
- **Robustness:** the index rebuilds itself when the extractor changes (fingerprint), recovers
  from interrupted runs, never reuses row ids, skips minified/generated/huge files, and ignores
  symlinks that point outside the repository. Path arguments accept absolute and `./` paths.
- **MCP** implemented without an SDK: stdio JSON-RPC, protocol versions 2024-11-05 to
  2025-11-25 plus the stateless 2026-07-28 revision (`server/discover`), read-only tool
  annotations, plain-text replies with token caps, and input schemas without `const` or
  `additionalProperties` (some Gemini-family hosts drop tools whose schemas use them). Server
  instructions are one paragraph: keep reading and searching text with the agent's own tools;
  `find_references` for exact uses, `call_graph` for callers of callers, `change_impact` before
  changing a signature, `check_changes` when done. Only `find_references` is marked
  always-loaded for clients that defer MCP tools (see Lean tool surface).
- **`graph-indexer init`** configures Claude Code, Cursor, VS Code, Gemini CLI, Codex, OpenCode and
  Kilo Code (`opencode.json`, or an existing `kilo.json`), Junie (`.junie/mcp/mcp.json`), Zed
  (`context_servers` in `.zed/settings.json`) and Devin (instructions and the Claude Code hooks it
  loads), never rewrites a config file whose comments or JSONC syntax a JSON round trip would lose
  (it prints the entry to add instead), and adds a
  short managed block to `CLAUDE.md`/`AGENTS.md` on how to look code up: several lookups per
  message, the function or the lines needed rather than the file, one search for a definition
  line across the package, and one check at the end; then graph-indexer for what a text search
  cannot answer exactly — exact uses (`find_references`), callers of callers, what a change
  reaches (`change_impact`), what an edit broke and the closest tests (`check_changes`), a
  definition a search missed (`read_code`). The fourth benchmark round chose this arrangement:
  sending every read and search through graph-indexer cost more on issue fixes than the rules
  alone. `init --hooks` adds `graph-indexer hook` to Claude Code (an
  installed `graph-indexer` binary when there is one, npx otherwise). After an edit it runs the
  edit check on that file; after a search for a definition that did not find it, it says where
  the definition is; once the agent is crawling — three searches or reads since its last edit —
  a read gets where the names in the lines read are defined and a grep for a name several
  definitions share says which is which; a subagent starts with the lookup rules. Otherwise it
  stays silent, and it fails open under a deadline. The same hook reads Codex, Copilot CLI,
  Devin and Gemini CLI payloads, and answers Cursor's events with Cursor's field. A Claude Code plugin (`integrations/claude-code`) bundles the
  server and the hooks.
- **Structural helper.** For Claude Code, `init` writes `.claude/agents/code-structure.md` (the
  plugin ships the same file; `--no-helper` skips it, and a file of that name the user wrote is
  left alone): a read-only sub-agent on a small model that answers call-site, caller, subclass
  and impact questions from the index and replies with the `path:line` list alone, saying whether
  it is complete. The main agent hands the question off and gets back the answer, not the
  searches and reads behind it. Its instructions are in `src/cli/helper.mjs`, for the MCP tools
  or, in shells without MCP, the CLI.
- **Constructors by language.** `initialize` is a constructor only in Ruby (`__init__` and
  `__new__` in Python, `__construct` in PHP, `constructor` in JavaScript and TypeScript, declared
  constructors elsewhere), so `new Foo()` no longer shows up as a caller of an ordinary
  `initialize` method, in the call graph or the edit check. A map built with type arguments
  (`new Map<string, Foo>()`) types the values taken from it, and `call_graph` lists a recursive
  function among its own callers.
- **Anonymous classes and map values.** A class expression without a name (`return class extends
  ModuleRef {…}`, `mixin(class extends Base {…})`) is a class of its own, `<anonymous>` in the
  index, so `this` in its methods reaches its bases' members: before, `this.find()` there was
  bound to a `find` of the class around it and reported as complete. A default-exported anonymous
  class is a class too. The values of a map reach the code that takes them — `m.forEach(v => …)`,
  `for (const v of m.values())`, `Array.from(m.values())`, `[...m.values()]` — also when the map
  is a class that extends `Map<K, V>`; a loop over such a class's `values()` used to be taken for
  the language's own and left out without a mention. On nestjs this binds 4 more calls and 9 more
  member reads, and changes no other binding in any of the seven benchmark repositories.
- **Go, measured against the Go type checker** (`bench/eval-graph-go.mjs`, `bench/oracle-go`), on
  gin and on caddy and nats-server, which graph-indexer had not been run on before. Precision is
  now 0.992–1.000 and recall 0.972–0.981 (the dispatch oracle), and implicit implementations
  0.977–1.000 / 0.938–1.000. Fixes: implicit implementations survive reopening the index (before,
  they were lost on every server start); modules at major version 2 or later (`…/v2`,
  `gopkg.in/yaml.v3`) are imported under their package name; interfaces are matched by method
  signature as well as name, and count promoted methods and type aliases; package-level variables
  of other files type the locals set from them; `(*T)(nil)` references `T`; library types keep
  their package (`http.Request`), so their members are not bound by name to the repository's; a
  local shadows the package function of the same name; embedded fields are named by their type,
  named collection types (`type M map[string]*T`) type their elements, interface methods keep
  their result type, and a chain may start with a type assertion (`v.(Module).Info().Name()`, and
  `(x as Foo).bar()` in TypeScript).
- **Java, measured against the Java compiler** (`bench/eval-graph-java.mjs`,
  `bench/oracle-java/Oracle.java`) on spring-petclinic, jsoup and Commons Collections: precision
  0.767–0.919 → 0.955–0.994, recall 0.791–0.995 → 0.861–0.989. Overloads are methods of their own:
  calls carry their argument count and bind to the overload that takes it (fixed arity before
  variadic, inherited overloads when the type's own do not fit), overrides match by parameter
  count, and `find_references` no longer merges overloads in Java. A class named for a static
  access (`StringUtil.join(…)`, `Foo::bar`) is a use of it; anonymous classes and enum constants
  with bodies are subclasses of what they extend; nested types keep their enclosing type; fields
  inherited from another file type their receivers; an argument is never a method. In every
  language a member's enclosing type is its parent, not a type found by name.
- **A product monorepo, measured against the TypeScript compiler** (Twenty, an open-source CRM:
  28,512 files, a NestJS server, a React front end and a shared package). graph-indexer found 18%
  of the server's references there, against 96% on the libraries: path aliases were read from the
  root tsconfig only, and each package of a monorepo declares its own. Each file now resolves
  through the nearest `tsconfig.json` above it (with `extends`), then the root's: recall 0.182 →
  0.924, precision 0.999. With it, in every JavaScript/TypeScript repository: a bare call inside a
  method is not the method itself (it needs `this.`); members of object and type literals are not
  names in scope; a function or class used as a value is a use in an arrow's body
  (`@Field(() => Dto)`, `forwardRef(() => X)`), a conditional, `return`, an initialiser, an
  assignment and `typeof` in a type; destructured values keep their types (`const { a: x } = e`,
  `({ a }: Deps)`, `({ a }: { a: A })`); `Pick<T, …>`, `Omit<T, …>` and type aliases have the
  members of the types they are made of.
- **Go agent round** (`go2`, 57 real Claude Code sessions on caddy, tasks graded by the Go type
  checker): questions 14/14 with graph-indexer against 13/14 without, at 0.87 of the cost;
  refactors all solved at 0.81 of the cost and half the time.
- **Resident process.** The MCP server, or `graph-indexer daemon` when no server runs (the hooks
  start it and it exits after 30 idle minutes), keeps the index open and in sync and answers hooks
  and CLI queries over a socket only its owner can reach, inside `.graph-indexer/` (a named pipe
  on Windows). On a 1,600-file repository a hook drops from 280–570 ms to 70–120 ms and a CLI
  query from ~370 ms to 110–210 ms, with the same output; without a resident everything works as
  before. The plugin's hook command is a small client that talks to that socket instead of
  starting graph-indexer through npx (about a second per call). `GRAPH_INDEXER_RESIDENT=0`
  turns it off.
- **`check_changes` names the closest test functions**: the test functions you changed and those
  that reach the changed code through calls the index sees (directly or through one helper), with
  a command that runs only them (pytest, unittest, Django, `go test -run`, Maven, Gradle), before
  the test files that exercise the change.
- **Resolved indirection after reads**: `read_code`, `get_symbol` and the post-read hook say which code actually runs. For a method, which override a subclass uses, which subclasses inherit it unchanged, and what a `self.x()` call can dispatch to. For registration tables (dict/object literals of handlers, extended with `**Base.TABLE` or `...base`), which entry handles a key and what a subclass table replaces. They also say which method a name built at run time reaches (`getattr(self, f"{key}_sql")`, `dir(cls)` + `endswith`) and what a decorator is. Static analysis only: silent when the lines have no indirection, never repeated in a session. Checked against the running program in the benchmark: precision 1.000 for overrides and inheritors, 0.995 for table keys on sqlglot.
- **Method resolution order**: which subclasses inherit a member is decided by C3 linearization. With multiple inheritance, the index used to count classes that run another base's override (inheriting-subclass precision on sqlglot went from 0.59 to 1.000).
- **Subclasses that inherit a changed method**: `check_changes` and `change_impact` list the
  subclasses (transitively) that inherit a changed method without redeclaring it — they run the
  new code too — and those that override it, and add the inheriting subclasses' test files to the
  tests to run. In the fourth round's issue fixes, agents searched for these subclasses by hand
  after editing, and the check named only the edited class's tests.
- **OpenCode and Kilo Code plugin** (`integrations/opencode/graph-indexer.js`, written by
  `init --hooks` to `.opencode/plugins/` or `.kilo/plugin/`): after a read, a search or an edit it
  appends to the tool's output what the Claude Code hooks add as context, answered by the resident
  process; with none running it adds nothing and starts one.
- **Benchmarks** (`bench/`): symbol-search suites (377 queries, 9 repositories), reference
  accuracy against the TypeScript compiler, and localization replayed from real commits, with
  pinned fixtures (`bench/fixtures.mjs`). An agentic benchmark (`bench/agentic/`): code questions
  graded by the TypeScript compiler, multi-site refactors graded by differential `tsc`, and real
  issues from after the model's training cutoff graded by the hidden tests of their fix, with and
  without grep, paired statistics and acceptance gates. The model's output is recovered from the
  growth of the context between calls (transcripts keep only the first streamed usage and redact
  reasoning), and `anatomy.mjs` reports where cost and time go, the calls before the first edit
  and the share of code read that the fix changes.

### Results (see docs/BENCHMARKS.md)

- References vs the TypeScript compiler (nestjs, 400 symbols): precision 0.997, recall 0.962
  (grep: 0.128 / 0.993; name-only: 0.252 / 0.975); on Twenty's server 0.999 / 0.924 (grep
  0.009).
- Localization over 169 real commits: file Acc@1 0.544, function MRR@10 0.432 (grep-style
  ranking 0.485 / 0.374; BM25 0.373 / 0.290).
- Symbol search (377 queries): rank-1 0.700, MRR 0.759 (2.x on the same queries: 0.552 / 0.646).
- Agents, four rounds (88 tasks, 359 runs; docs/AGENTIC-BENCHMARK.md). In the fourth (19 new
  tasks, 122 runs, all solved), graph-indexer as `init` installs it answers code questions at
  0.44 of the cost of grep alone (95% CI 0.32–0.67) and 0.37 of the time, with half the model's
  reasoning; questions and refactors together at 0.48; real issues at 0.85 (0.76–0.96), the same
  as the lookup rules alone (0.86); one-file fixes at 0.85. On questions and refactors it cost
  0.76, 0.81 and 0.73 of grep in the first three rounds.
- Agents with a smaller model at half the price per token (25 earlier tasks, 61 runs): code
  questions at 0.26 of grep's cost (0.18–0.50) and 0.32 of the time, answered exactly in 7 of 7
  against 5 of 7 with grep alone — a tenth of what the usual model spent with grep; multi-site
  refactors at 0.69 (0.56–0.87); real issues at 1.05 (0.82–1.46), and 1.19 with the lookup rules
  alone.
- Delegated code questions (24 new, 72 runs, all on the smaller model): the structural helper
  answered 20 of 24 exactly, as many as a general-purpose sub-agent with grep, at 0.24 (0.18–0.33)
  of its cost and 0.28 of its time; Claude Code's Explore agent came to 0.76. Each handed back
  about 170 tokens, against the 23k that looking the answer up adds to the asking agent's context.
  After the fixes that followed the round, the index alone answers all 24 exactly.
- Real Claude Code sessions (`bench/agentic/session-round.mjs`; 12 new questions and 8 refactors,
  60 runs): with graph-indexer as `init` installs it every question was answered exactly, 9 of 12
  without it (the misses were the three two-level caller questions), at 0.86 (0.81–0.92) of the
  cost and 0.68 of the time; refactors were all solved either way at the same cost. The main agent
  never handed a question to the structural helper or to Explore on these short tasks.
- Against graph-indexer 2.x (docs/BENCHMARKS.md section 5): references on 8 repositories in
  TypeScript, Go and Java at precision 0.955–1.000, where 2.x is at 0.02–0.70 (it lists every chunk
  that mentions a name; in Go it misses most method calls), with answers of a few hundred tokens
  (2.x: up to 12,000 on average); symbol search MRR 0.760 against 0.646; localization file Acc@1
  0.544 against 0.473; 1,200 tokens added to each session against 10,600–11,300; an unchanged
  repository re-synced in 0.2–1.8 s where 2.x rebuilds (9–180 s). In real Claude Code sessions
  (nestjs and Twenty, 40 tasks, 120 runs), 3.0 cost 0.43 of 2.x on code questions and 0.46 on
  refactors, and 0.84–0.86 of no index with half the tokens spent looking code up; 2.x cost
  1.86–1.97 of no index.
- Real sessions on the fourth round's 11 issues (66 runs): every run fixed its issue with or without
  graph-indexer, and no agent called it; its tool definitions, instructions and CLAUDE.md block
  alone made those sessions cost 1.07–1.10. With the lean surface (below) that fell to 1.02–1.05,
  and the questions stayed exact at 0.80–0.84 of the cost (126 runs).

---

## [Unreleased 2.x — superseded by 3.0.0]

### Install-size fix: heavy optional packages no longer ship by default

- **`@huggingface/transformers` (→ onnxruntime-node, ~950 MB with the full model/runtime chain)
  and `hnswlib-node` are no longer `optionalDependencies`.** npm's `optionalDependencies`
  install eagerly regardless of the name — "optional" only means "don't fail the whole install
  if this can't build on this platform" — so every `npm i graph-indexer` was downloading the
  local-embeddings/cross-encoder-rerank stack even for lexical-only and Ollama-only users. They
  are now `devDependencies` (available for this repo's own tests/CI, never installed as a
  dependent). The runtime already lazy-`import()`s them with a clear "install it or change
  provider" error — that design was correct; only the packaging contradicted it. New
  `npm run embed:setup:local` one-liner installs it on demand, mirroring `embed:setup:mlx`; the
  `init.mjs` wizard now offers to install it inline when "Local (in-process)" embeddings are
  selected (or "Auto" falls through because Ollama isn't reachable).
- **The 15 Tree-sitter language grammars (~250 MB combined) are also no longer bundled.** Same
  fix, larger surface: `parse/languages.mjs` now resolves each grammar ambiently first (this
  repo's own devDependencies, or a project that installed one directly), then from a scoped
  `.graph-indexer/node_modules` install dir, auto-installing whatever's missing there on the
  first `idx-index`/`idx-mcp`/daemon run for the languages actually selected/detected — cached
  from then on, works identically whether graph-indexer is a project dependency, a global
  install, or run via bare `npx` (the install always targets the repo being indexed, not
  graph-indexer's own location). Each grammar installs independently, so one platform-
  incompatible package (no native toolchain) only skips that language, not the whole batch — the
  same graceful degradation `optionalDependencies` used to give for free, now paired with a
  negative-install-cache so a known-unbuildable grammar isn't retried on every run. `--sealed`
  disables auto-install entirely and fails the run with the exact remedy command if a configured
  language's grammar isn't already resolvable, rather than silently shipping a partial index.
  Verified end-to-end: a fresh `npm install graph-indexer` drops from ~1.5 GB to ~27 MB of
  `node_modules`; `test:all` (including `test:languages` and `test:seal`) stays green.

---

## [2.1.0] — 2026-06-25

Frontier upgrade (Phases 1–3). Every item is **opt-in**: the default path stays lexical-only,
in-memory, zero-dependency, with byte-identical `npm run test:eval` output and byte-identical
memory↔sqlite top-5 parity. Headline additions: code-aware retrieval knobs (B1/B2), an
inter-procedural receiver-type fixpoint (A3), a **persistent resolved symbol graph** with
symbol-level **centrality** (A4/A5), a **precise resolver** + cross-file **SCIP** resolution
(A1/A2), `impact_of_edit` / `explain_symbol` / `tests_for` MCP tools (C1/C4/C5/D1), **sealed mode**
with a runtime egress guard and **signed attestation** (F1), **taint analysis** (`trace_taint` /
`find_tainted_sinks`) with index-time serialization across JS/TS/Python/Java/Go (C2), an opt-in
**learned ranker** (D3, measured a tie — RRF stays the default), **SCIP-backed precise cross-file
references** for `find_references` (A2 v2), an opt-in **learned-sparse** vocabulary-expansion
channel (B3, measured net-neutral — lexical stays the default), and a **ColBERT-style
late-interaction reranker** (B4, measured helps-Go / neutral-JS at production depth — opt-in, default
off). Every capability ships behind a flag + env + config key with the trade-off printed at startup;
nothing changes the default path.

### Code-specialized embedding models — documented; NL vector-weight re-tune evaluated and rejected (B1)

- **Code-specialized embedders are now documented as a first-class opt-in.** `qwen3-embedding`,
  `nomic-embed-code`, and `jina-embeddings-v2-base-code` embed code semantics more faithfully than
  the general-purpose `nomic-embed-text` default. They are selected with `--embed-model <name>`
  (no new code — Ollama models are chosen by name) and stamped into the index meta so query and
  document vectors always share a space. **Measured (honest):** on a clean `qwen3-embedding:16k`
  re-embed, semantic rank-1 lifted on Go (`gin` 0.20 → 0.40, MRR 0.41 → 0.67) but was neutral on
  Python (`django` rank-1 0.33 → 0.33) and JavaScript (`express-js` 0.43 → 0.43); it also indexes
  substantially slower. So a code embedder is a *measure-first* opt-in, not a default.
- **Rejected: re-weighting the NL vector channel upward for code embedders.** We implemented an
  opt-in weight profile and swept the natural-language vector weight from 0.4 → 1.2 on
  `gin`/`django` with `qwen3-embedding`. There was **no recall@5 gain at any weight** (gin s@5 flat
  at 1.00, django at 0.83); rank-1 was flat-to-negative and symbolic regressed at higher weights
  (`django` symbolic rank-1 0.72 → 0.61). The existing default weighting (`NL_VECTOR_WEIGHT_PLAIN
  = 0.4`) is already optimal even for the stronger embedder — the vector channel's job here is
  low-weight *rescue*, and recall is already saturated. The profile was therefore **not shipped**
  (no placebo knob); the ranking core is unchanged. Full write-up:
  `docs/internals/IMPROVEMENT_CODE_EMBED.md`.

### Local cross-encoder reranker provider (B2)

- **`--rerank-provider cross-encoder`** (`RERANK_PROVIDER` / `rerank.provider` config) adds a
  second, **air-gapped** reranker alongside the generative LLM judge. It scores each
  (query, candidate) pair with a local MS-MARCO cross-encoder
  (`Xenova/ms-marco-MiniLM-L-6-v2`, via the optional `@huggingface/transformers` — the same dep
  as the in-process embedder) and sorts by score. No Ollama, no daemon, **deterministic**, fast
  (~tens of ms per NL query); the model downloads once on first use.
- **Measured (honest), core suites, lexical channel:** agent-style semantic rank-1 0.19 → 0.26
  (held-out 0.30 → 0.35; held-out s@5 0.48 → 0.52), strongest on Go (gin 0.20 → 0.40) and Python
  (fastapi 0.14 → 0.29). It is **weaker than the generative 7B judge** (0.42 agent-style rank-1)
  and shows the usual reranker behaviour on JavaScript (mixed) plus a small symbolic wobble (long
  symbolic queries that pass the NL gate). The generative judge stays the higher-reasoning tier;
  the cross-encoder is the no-LLM-in-the-loop option. Full write-up:
  `docs/internals/IMPROVEMENT_CROSS_ENCODER.md`.
- Implementation: `rerankCrossEncoder` / `crossEncoderScore` in `enrichment.mjs` (sibling to the
  generative `rerankResults`, lazy-loads transformers, deterministic score-desc/id-asc sort,
  never mutates the fused score, degrades gracefully); dispatched in `mcp/tools.mjs` on
  `rerank.provider`, reusing the existing over-fetch pool unchanged. Default path (provider
  `generative`, reranker off) is byte-identical; memory↔sqlite parity unaffected. New
  `test/unit.mjs` tests inject the scorer (no model in CI).

### Inter-procedural receiver-type fixpoint (A3)

- **`--interprocedural`** (`INDEXER_INTERPROCEDURAL` / `interprocedural` config) adds an
  index-time, whole-program fixpoint that propagates function return types along **factory call
  chains**, so a call-site receiver whose type comes from a multi-hop or unannotated factory
  resolves to its concrete class. Example: `makeRepoIndirect()` returns `makeRepo()` returns
  `new OrderRepo()` — the indirect factory has no return type to read, but the fixpoint resolves
  the chain, so `const m = makeRepoIndirect(); m.save()` is now a **high-confidence** caller of
  `OrderRepo.save` in `get_call_graph` / `find_references` instead of a name-only match.
- **Design:** a new `parse/interprocedural.mjs` runs a bounded (`MAX_ITERS = 8`), monotone,
  deterministic worklist over a per-symbol return-type lattice (conflicts — ≥2 distinct types —
  are conservatively dropped). It writes `recv_resolved_type` onto the relevant call sites;
  because `call_sites` is serialized identically by both backends, the resolved data is
  **parity-free**. `classifyCallers` prefers `recv_resolved_type` and keeps the existing 1-hop
  `recv_via_call` fallback, so an index built without the pass (or a per-file daemon update) is
  never worse. The transient capture (`_return_via`) is stripped before serialization.
- **Invariants:** OFF by default → the index and `get_call_graph` output are byte-identical, and
  `npm run test:eval` is unchanged (search ranking never reads receiver types). Air-gapped,
  zero new runtime deps. **Residual limitation (documented):** the watch daemon re-indexes one
  file at a time and does not re-run the whole-program pass, so cross-file chains refresh on the
  next full `idx-index`. New `test/callgraph.mjs` tests prove a 2-hop chain promotes only with the
  fixpoint, the conflict guard holds, and `resolveReturnTypes` is order-independent. Write-up:
  `docs/internals/IMPROVEMENT_INTERPROCEDURAL.md`.

### Test→code mapping + two compound MCP tools (C5 + D1)

The MCP tool surface grows from 11 to 13. Both new tools are read-only and compose existing
store primitives — no ranking, parity, or default-path impact.

- **`tests_for(symbol)`** — the test/spec chunks that exercise a symbol: a chunk under a
  test path (`TEST_FILE_RE`) that calls or references it. Reuses `findCallers` + `findReferers`
  filtered to tests, deterministically ordered (file, line, id). Tells an agent which tests to
  run or update before a change, and how the symbol is meant to behave.
- **`explain_symbol(symbol, target_class?)`** — a single-round-trip overview that previously took
  four tool calls: signature(s) (`resolve_symbol`), callees (the symbol's `calls`), callers /
  blast radius + subclasses + type users (`find_references` / `classifyCallers`), the HTTP routes
  it handles (`find_routes`), the tests that exercise it (`tests_for`), and git recency/co-change.
  Both `markdown` and `json` (`structuredContent`) formats.
- `test/mcp.mjs` asserts the 13-tool surface; `test/references.mjs` adds a test→code fixture
  proving `tests_for` returns only the test chunk (not the production caller) and `explain_symbol`
  composes definition + callees + callers + tests, in both response formats.

### Persistent resolved symbol graph (A4) — Phase 2

- **`--symbol-graph`** (`INDEXER_SYMBOL_GRAPH` / `symbolGraph` config) materializes a resolved
  **chunk→chunk** graph at index time: one edge `{from_chunk_id, to_chunk_id, kind, confidence}`
  per resolved reference, where `kind` ∈ `calls` | `extends` | `type` and `confidence` ∈
  `high` | `name_only`. It is built by **reusing the query-time resolvers** (`classifyCallers` /
  `findReferences`) over every defined symbol, so an edge's confidence is identical to what
  `get_call_graph` / `find_references` report — no logic duplication, no drift.
- New store method **`getEdges(chunkId, { kind?, direction })`** (`direction: 'in'` = referrers,
  `'out'` = referents) on both backends, deterministically ordered → byte-identical
  memory↔sqlite. Stored in a SQLite `edges` table / the in-memory index JSON.
- `findCallers` / `findReferers` now **read the edge graph when present**, returning the *same*
  sets as the name-match scan (a set-equivalence test is the load-bearing guard), and **fall back
  to the scan** when the graph is absent or the name is undefined — so the default path is
  byte-identical and an undefined-symbol lookup never returns empty-by-edges.
- **Invariants:** OFF by default → index + call graph byte-identical, `test:eval` unchanged
  (edges never touch search). Air-gapped, zero new deps. Deterministic edge order. A per-file
  daemon update **invalidates** the graph (it would otherwise go stale) so callers fall back to
  the always-correct scan until the next full `idx-index`. New `test/edges.mjs` (6 tests):
  set-equivalence, getEdges direction/kind/confidence, undefined-name fallback, memory↔sqlite
  parity, daemon invalidation, deterministic ordering. Foundation for `impact_of_edit` (C4) and
  symbol-level PageRank (A5). Write-up: `docs/internals/IMPROVEMENT_SYMBOL_GRAPH.md`.

### `impact_of_edit` — precise blast radius (C1 + C4) — Phase 2

- New MCP tool **`impact_of_edit({ symbols?, files? })`** (13 → 14 tools): pass what you are
  about to change and get the **transitively-affected** code (callers, subclasses, type users by
  hop depth), the HTTP routes that reach it, the tests to run, the direct same-named referrers to
  verify, and git co-change — in one call instead of recursively walking `get_call_graph`.
- It follows **high-confidence** edges transitively (a precise closure that does not explode on
  ambiguous names) and lists direct `name_only` referrers separately. It is **chunk-precise on a
  `--symbol-graph` index** (walks `getEdges`) and falls back to query-time `classifyCallers` /
  `findReferences` otherwise — a new `buildImpact` in `mcp/topology.mjs`, plus a `hasSymbolGraph()`
  store predicate. Deterministic ordering (depth, file, line, id); both response formats.
- Additive and read-only — no ranking/parity/default-path impact. `test/edges.mjs` adds 4 tests
  (transitive depth via the graph AND the fallback, the two agreeing, and the tool composing
  changed + impacted + tests + routes); `test/mcp.mjs` asserts the 14-tool surface.

### Symbol-level centrality (A5) — Phase 2

- On a `--symbol-graph` index, the indexer now also computes **symbol centrality**: a
  confidence-weighted **PageRank over the resolved chunk→chunk edges** (`high` edges weighted
  1.0, `name_only` 0.5). A definition referenced — called / extended / used as a type — by many
  *other central* symbols scores high; it surfaces the program's load-bearing hubs. New module
  `mcp/centrality.mjs` (`computeSymbolCentrality`). This is **distinct** from the existing
  file-level `computePageRank` (import graph): A5 is symbol-granular and call/type-aware.
- **Surfaced** through two existing tools (no new tool — the surface stays at 14): `explain_symbol`
  attaches each definition's `{ score, rank, total }` (markdown shows `🎯 centrality #R/T`, with a
  `(hub)` tag in the top decile); `get_repo_map`'s unfiltered view lists the most-central symbols.
  Both **omit** centrality entirely when the graph is absent → default output unchanged.
- **Parity-free, like the edges:** computed **once at index time** and serialized
  (memory `centrality` map; SQLite `centrality(chunk_id, score, rank)` table), so both backends
  read byte-identical scores and ranks. It never touches `searchHybrid`, so `test:eval` and the
  search parity gate are unaffected. New store methods `hasCentrality()`, `getCentrality(id)`,
  `topCentral(limit)` on both backends. Deterministic (sorted node set, fixed-order power
  iteration, rounded scores, rank tie-broken by id).
- **Daemon staleness:** a per-file update invalidates the centrality alongside the edges
  (it is a whole-program quantity) — both engines drop it until the next full `idx-index`.
- `test/edges.mjs` adds 8 tests (PageRank determinism, hub-outranks-leaf, confidence weighting,
  serialization round-trip + store methods, memory↔sqlite parity, daemon invalidation, default-path
  gating, and the two tools surfacing/omitting it). Full write-up:
  `docs/internals/IMPROVEMENT_SYMBOL_CENTRALITY.md`.

### Precise resolver provider + impact precision dial (A1) — Phase 2

- **`--resolver precise`** (`INDEXER_RESOLVER` / `resolver` config) adds a pluggable resolver
  provider for the symbol graph. The default `heuristic` provider keeps edge confidence exactly
  `{ high, name_only }` (byte-identical). `precise` lifts the **provably-unambiguous** subset into
  a third, stronger tier — **`resolved`** — a reference is `resolved` when there is no question
  *which* definition it binds to: a **sole definition** (no same-named rival), or a **type-pinned
  receiver** (typed receiver, the A3 inter-procedural fixpoint, `this.m()` inside the class, or an
  explicit target class — type-resolved, so shadow-immune). `high` then means "ambiguous name,
  import/proximity-disambiguated"; `name_only` means "ambiguous, no evidence."
- **`impact_of_edit` gains a `precision` dial:** `standard` (default) follows the high-confidence
  closure (`resolved` + `high`); **`strict`** follows **only `resolved`** edges — a
  false-positive-free blast radius ("what *definitely* breaks"). Without a graph, `strict` follows
  the `proven` query-time callers, so it degrades gracefully. Measured on the repo's own source:
  of 325 `high` calls/refs edges, 303 are provably unambiguous (→ `resolved`), 22 remain heuristic
  `high`; `name_only` is never promoted.
- **Additive and parity-free:** the resolver only changes the `confidence` STRING on edges that
  already exist (never adds, drops, or reorders them), so `findCallers`/`findReferers`
  set-equivalence holds and both backends round-trip the `resolved` tier identically. `resolved`
  carries the same A5 centrality weight as `high`, so enabling it does not perturb centrality. The
  symbol-graph dedupe now keeps the **strongest** confidence (`resolved > high > name_only`); on the
  default path the values are unchanged so the dedupe is identical. New module `mcp/resolver.mjs`;
  `classifyCallers` / `findReferences` gain an additive `proven` flag.
- **Honest scope:** v1 ships the unambiguous-binding tier the engine can already prove from
  index-time signals. Detecting a local variable that **shadows** an import (and *refuting* that
  edge), and cross-file precise resolution via stack-graphs, are the documented next layers — both
  need per-language AST/scope analysis and an external toolchain that does not fit the air-gapped
  default. `tree-sitter-stack-graphs` has no production Node binding, so a literal integration would
  require a Rust CLI sidecar (rejected for v1). `test/edges.mjs` adds 5 tests; full write-up:
  `docs/internals/IMPROVEMENT_PRECISE_RESOLVER.md`.

### Sealed mode (F1) — Phase 3

- **`--sealed [strict|local]`** (`INDEXER_SEALED`) turns graph-indexer's air-gapped default from a
  behaviour you *trust* into a guarantee you can *verify and enforce*. Two tiers: **`strict`** =
  zero network egress (lexical-only); **`local`** = loopback only (local Ollama/MLX on this box are
  allowed, nothing leaves it). Bare `--sealed` = `strict`.
- **Fail-closed**: `resolveConfig` refuses to construct a sealed config whose enabled features would
  egress beyond the tier — the build exits 2 with a message naming each offending feature
  (embeddings/enrichment/rerank/hyde), its reach (loopback vs off-box), and the remedy. No silent
  downgrade.
- **Runtime egress guard**: a deny-by-default hook on the in-process network paths (`net`/`tls`
  sockets, `http(s)`, `fetch`) installed before any provider loads, so even an *accidental* call is
  caught — turning "we don't call out" into "we *can't*." A best-effort `child_process` denylist
  covers the obvious out-of-process egress tools (documented limitation: a child has its own socket
  layer). `list_index_stats` reports `sealed` + `egress_guard: active`.
- **Attestation**: `idx-index --attest` prints a deterministic manifest (tier, providers, egress
  posture, any egressing features) — an auditor/CI artifact for regulated/air-gapped deployments.
- **Opt-in, zero default impact**: `sealed: 'off'` default; sealing only *removes* capability
  (fail-closed), never changes the store or ranking. The default lexical path is already
  strict-compatible. New module `seal.mjs`; `test/seal.mjs` adds 11 tests (loopback classifier,
  per-tier validation, guard block/permit/restore, child denylist, manifest, resolveConfig
  fail-close). Design: `docs/internals/PHASE3_SEALED_MODE.md`.

### Taint analysis (C2) — Phase 3

- Two new **security** MCP tools (14 → 16): **`trace_taint`** traces untrusted data from a SOURCE
  (request body/query/params, argv/env, stdin, socket/file reads) to a dangerous SINK (eval/exec,
  SQL, fs/path, HTML, outbound request) across the call graph, returning the concrete source→sink
  path tagged with category (rce/sqli/xss/path/ssrf) and confidence. **`find_tainted_sinks`** lists
  every dangerous sink grouped by category, each flagged with whether an untrusted source reaches
  it — the attack-surface map.
- **Confidence model**: a same-function source→sink is `high` (`direct`); a source function that
  transitively calls a sink function is `medium` (`reachable`); a sanitizer
  (escape/encode/parameterise/`Number()`/`int()`…) on the path drops it to `low`. Flows are
  deterministically ordered by category severity, then confidence, then location.
- **Query-time, read-only, zero default cost**: implemented as on-demand tools (like
  `get_call_graph`) — no index-time work, no serialization, **no parity surface**, the default index
  is byte-identical, and the tools cost nothing unless invoked. **Air-gapped** (pure regex catalogs
  + call-graph traversal; no model, no network). Walks A4 `getEdges` when present, else `chunk.calls`.
- **Honest scope**: a **finder, not a verifier** (JS/TS + Python in v1). It favours precision but
  misses flows through dynamic dispatch, reflection, ORM/query-builder indirection, and untyped
  collections — every tool response says so, and "0 findings" ≠ "no vulnerabilities." New modules
  `parse/taint-patterns.mjs`, `mcp/taint.mjs`; `test/taint.mjs` adds 9 tests; `test/mcp.mjs` asserts
  the 16-tool surface. Design: `docs/internals/PHASE3_TAINT_ANALYSIS.md`.

### Learned re-ranker — opt-in, measured ≈neutral, RRF stays default (D3)

- **`--ranker learned` / `INDEXER_RANKER`** adds an opt-in, **zero-dependency** post-fusion
  learning-to-rank layer: a small linear model re-orders the fused top-N using the RRF score plus the
  program-structure signals the earlier phases produced — symbol **centrality** (A5), **resolved** /
  SCIP **in-degree** (A4/A1) — and git recency. It is a *post-fusion* re-rank in the tool layer (like
  the git boost / LLM reranker — never inside `db.searchHybrid`), so the **default RRF ordering is
  byte-identical** and inference is a deterministic dot product (parity-safe). New module surface in
  `search-core.mjs` (`learnedRerank`, `scoreLearned`, `extractRankerFeatures`,
  `DEFAULT_RANKER_MODEL`); an offline trainer `bench/train-ranker.mjs` (zero-dep logistic regression,
  **not shipped at runtime**); `test/ranker.mjs` (6 tests).
- **Honest measurement (the headline):** the trainer was run over all five eval fixtures built with
  `--symbol-graph` (3 161 candidates, 410 positives). Held-out rank-1 (95 queries, grouped per
  query) — **RRF-only 0.579 vs the data-fit model 0.579**: the learned model **ties** RRF, it does
  not beat it. The structure features get near-zero learned weight because the correct symbol is
  usually *not* the most central / most-called one. Per the honest-metrics + sacred-default
  invariants, a tie is no reason to displace the simpler, faster default — **RRF remains the default
  ranker.** What
  ships is the *capability*: the shipped `DEFAULT_RANKER_MODEL` is conservative + RRF-dominant and
  measures **byte-identical to RRF** on the benchmark (a safe, never-regressing opt-in), and the
  trainer lets users fit a *repo-specific* model where their call structure does carry signal. Full
  write-up: `docs/internals/IMPROVEMENT_LEARNED_RANKER.md`.

### Learned-sparse vocabulary expansion — opt-in, measured net-neutral, lexical stays default (B3)

- **`--learned-sparse` / `INDEXER_LEARNED_SPARSE`** adds an opt-in, **zero-dependency, air-gapped**
  learned-sparse channel (SPLADE / uniCOIL family): a model expands an NL query into a *weighted term
  set* — the literal terms plus learned associates — fused as an extra sparse channel via RRF, to
  close lexical-gap misses the Porter-stemming bridge cannot (stemming normalises morphology; it
  cannot connect `auth` → `credential`/`token`). Rather than a neural MLM (which needs a downloaded
  model + `@huggingface/transformers` and can't be measured air-gapped), the shipped provider **learns
  the associations FROM THE CORPUS** at index time via positive PMI over chunk co-occurrence — genuine
  learned-sparse, zero new dependency, deterministic. New module `search-sparse.mjs`
  (`buildSparseModel`, `expandSparseQuery`) + a shared `scoreSparseExpanded` in `search-core.mjs`; the
  model serialises as an **isolated `sparse_model` artifact** (memory JSON key / single-row sqlite
  table) so it cannot perturb the lexical postings; `test/sparse.mjs` (7 tests).
- **Presence-gated + NL-asymmetric + parity-by-construction.** A default index has no model → the
  channel is inert → `test:eval` **byte-identical**. The channel fires only for natural-language
  queries with a real expansion, so symbolic/exact lookups are byte-identical. Both backends score
  through the *same* `scoreSparseExpanded` over identically-ordered terms → memory↔sqlite byte-identical.
- **Honest measurement (the headline):** in-process A/B over the five core eval suites, swept across
  the fusion weight — **the learned-sparse channel does not beat the lexical baseline at any weight.**
  Higher weights regress semantic s@5 (the co-occurrence associates add noise: axios semantic s@5
  90.9→72.7, gin 83.3→33.3 at 0.5); the best case is ≈neutral at the shipped weight 0.2 (semantic +
  symbolic rank-1 both exactly preserved). Like BM25F / AST / the code-embedding NL weight before it,
  this measured net-neutral-to-negative, so **lexical stays the default and B3 is opt-in only.** What
  ships is the air-gapped infrastructure + the seam for a neural SPLADE provider + the honest finding;
  a repo with genuine query/code vocabulary mismatch (which the benchmark fixtures lack) may see the
  recall win — *measure on your own repo*. Full write-up:
  `docs/internals/IMPROVEMENT_LEARNED_SPARSE.md`.

### ColBERT-style late-interaction reranker — opt-in, measured helps-Go / neutral-JS (B4)

- **`--rerank-provider late-interaction`** adds a third reranker provider (sibling to the generative
  judge and the B2 cross-encoder): the multi-vector **MaxSim** idea from ColBERT, deployed as a
  reranker over the over-fetched pool. It keeps MULTIPLE vectors per side and scores
  `Σ_qi max_dj cos(qi, dj)`, so each query sub-vector finds its best document sub-vector — the
  compositional-query win single-vector pooling loses. New module `colbert.mjs` (`maxSimScore`,
  `encodeMultiVector`, `loadChunkVectors`, `rerankLateInteraction`) + `collectVectorsByKey` in
  `engine/binary.mjs` + `embeddingBinPath()` on both engines; `test/colbert.mjs` (7 tests).
- **No storage blow-up** (ColBERT's canonical cost): it reuses the document sub-vectors the engine
  ALREADY stores (base + `|s` summary + `|wN` windows), reading a candidate's vectors from the shared
  `.embeddings.bin` in one pass. **Air-gapped** (query multi-vectors from the same local embedder, no
  new model/network), **parity-by-construction** (both backends read the same bin; MaxSim is
  order-independent → identical re-order), and a post-retrieval re-order that **never mutates
  `r.score`** and degrades to the original order on any shortfall → **default path byte-identical**.
- **Honest measurement (at production retrieval depth):** a reranker can only re-order the pool it is
  handed, so the measurement uses production's over-fetch (pool 15 / topM 12; the harness default of
  10/8 manufactured a *false* JS regression that vanishes at the right depth). On real Ollama indexes,
  `gin` (Go) improves — semantic rank-1 **0.00 → 0.40**, overall **0.68 → 0.77**, with **no symbolic
  regression** (0.88 → 0.88) — while `express-js` (JS) is **neutral** (every metric unchanged: overall
  0.65, semantic rank-1 0.43, s@5 0.57). **At production depth B4 helps Go and is neutral on
  JavaScript — the "helps Go/Python" half of the known reranker profile without the JS regression the
  other rerankers show.** Small-n (gin semantic n=5), so directional. It still needs a query-time
  model and does not uniformly win across languages, so it stays opt-in (default off), the trade-off
  is printed at startup, and the default path is byte-identical. Requires `--embeddings` (a no-op
  without it). Approximates true token-level ColBERT with a sentence embedder over query sub-units; a
  token-level model is a clean future drop-in behind `encodeMultiVector`. Full write-up:
  `docs/internals/IMPROVEMENT_LATE_INTERACTION.md`.

### Taint analysis hardening — index-time serialization + Java/Go (C2)

- **Opt-in index-time serialization (`--taint` / `INDEXER_TAINT`).** The taint flow set can now be
  precomputed once at index time and **serialized into the index** (a `taint` table in SQLite, a
  `taint` JSON key in memory) so `trace_taint` / `find_tainted_sinks` answer **instantly** instead of
  walking the call graph per query — the flagship win for large, security-sensitive repos. Computed
  against the symbol-graph edges when `--symbol-graph` is on (cross-function precision), else
  `chunk.calls`. Like A4 edges / A5 centrality: **computed once → both backends serve byte-identical
  flows** (`hasTaint()` / `getTaintFlows()` added to the store contract; an incremental file update
  clears it; the tools fall back to a live scan when absent). `buildTaintGraph` gains a fast path
  that serves cached flows filtered to the query's category/depth envelope (a deeper `max_depth` or
  direct-only query transparently recomputes). **Default index byte-identical** (off → no
  serialization, query-time as before); air-gapped; `list_index_stats` surfaces the flow count.
- **`trace_taint` / `find_tainted_sinks` now cover Java and Go** in addition to JS/TS and Python.
  `parse/taint-patterns.mjs` gains `java` and `go` source / sink / sanitizer catalogs: Java —
  `request.getParameter` / `@RequestParam` / `System.getenv` sources, `Runtime.exec` / `ProcessBuilder`
  (rce), JDBC/JPA statement execute (sqli), servlet/JSP writers (xss), `File`/`Paths`/`Files` (path),
  `URL`/`RestTemplate`/`HttpClient` (ssrf), with `PreparedStatement` / `URLEncoder` / `Integer.parseInt`
  sanitizers; Go — `r.URL.Query()` / `r.FormValue` / gin·gorilla helpers / `os.Getenv` sources,
  `exec.Command` (rce), `db.Query`/`Exec` (sqli, with a lookbehind so `r.URL.Query()` is not mistaken
  for a DB call), response-writer / `template.HTML` (xss), `os.Open`/`filepath.Join` (path),
  `http.Get`/`client.Do` (ssrf), with `strconv.Atoi` / `html.EscapeString` / `filepath.Clean`
  sanitizers. `test/taint.mjs` adds Java + Go scan/flow/sanitizer tests plus serialization tests
  (cache == live, fast-path category/depth filtering, memory↔sqlite parity, incremental-clear).
  Design: `docs/internals/PHASE3_TAINT_ANALYSIS.md`.

### SCIP resolver provider (A2) — Phase 3

- **`--resolver scip` + `--scip-index <path>`** (`INDEXER_SCIP_INDEX` / `scipIndex` config)
  completes the A1 precision story with the realistic, air-gapped cross-file backend. Where
  `--resolver precise` only *relabels* edges the heuristic emitted, `scip` ingests a
  **locally-generated SCIP index** (the user's own `scip-typescript` / `scip-python` /
  `scip-java` / `rust-analyzer --scip` — produced out of band, on-box) and resolves edges by
  **real cross-file bindings**: it promotes a confirmed `calls` edge to the `resolved` tier **and
  suppresses the wrong-target fan-out** an ambiguous same-name reference would otherwise emit —
  the disambiguation the index-time heuristic structurally cannot do. (Scoped to `calls` edges in
  v1; `extends`/`type` edges stay heuristic because the binding relation is kind-agnostic.)
- **Zero new dependency.** The `.scip` protobuf is decoded by a **hand-rolled, zero-dependency**
  wire reader (`parse/scip.mjs`) that walks only the four fields A2 needs; a SCIP-shaped JSON file
  is also accepted. Occurrences align to chunks by 1-based line range (SCIP is 0-based; chunks
  store no columns → line granularity). Air-gapped (a local file read only) — so **`--sealed
  strict` + `--resolver scip` is a valid sealed, precisely-resolved index.**
- **Parity-free, default byte-identical, never-worse.** Like A1, it runs once at index time and
  serializes one edge list into both backends (no per-backend code; memory↔sqlite identical). The
  `resolveEdges` provider method exists only on the `scip` provider, so the default
  `heuristic`/`precise` path is byte-identical. **Absence ≠ refutation, even under partial
  coverage**: suppression requires that SCIP *actually recorded* the def it drops (`definedChunks`
  gate), so a covered caller referencing an *uncovered* def (a `.ts`-only run that never saw a
  `.js` def, a stale `.scip`) keeps the heuristic edge — never dropped. Coverage (matched docs,
  bindings, resolved-tier count) is printed at index time; a missing/unreadable/0-match index warns
  loudly and falls back to heuristic (the build never fails).
- **v2 — precise cross-file references for `find_references`.** The same binding relation is
  inverted (`buildScipReferers`) into a precise *referenced-by* map and surfaced by
  `find_references` (and `explain_symbol`) as a **`resolved`-tier reference dimension**. SCIP
  occurrences are kind-agnostic ("symbol used here"), which is exactly what `find_references`
  answers — so this single dimension both **disambiguates** same-named symbols (each referer is
  attached to the one definition SCIP bound it to, not every same-named def the name heuristic
  matches) and **recovers references the AST/name heuristic misses entirely** (the v1 "recall
  concern" — including type usages in languages whose `type_refs` channel is empty). It is
  serialized as an **isolated index artifact** (`scip_refs`), exactly like taint/centrality, so it
  **cannot perturb the A4 edges or A5 centrality** and is parity-free; empty (and so default
  byte-identical) on any index built without a SCIP resolver, and dropped on incremental update.
  `list_index_stats` reports the count.
- **Module surface:** `parse/scip.mjs` (`loadScip`, `buildScipBindings`, `buildScipReferers`,
  `normalizeScipPath`) + `createScipResolver` in `mcp/resolver.mjs`; the `scip_refs` artifact in
  both engines (`hasScipRefs`/`getScipReferers`/`scipRefCount`). `test/scip.mjs` adds 15 tests
  (protobuf round-trip, alignment, promote + suppress over a real ambiguous-name fixture,
  **partial-coverage soundness**, **calls-only cross-kind isolation**, memory↔sqlite parity, plus
  v2: inversion determinism, precise+attributed `find_references` dimension, references parity,
  **sacred-default byte-identity**, incremental staleness). Write-up:
  `docs/internals/IMPROVEMENT_SCIP_RESOLVER.md`.

### Sealed-mode attestation signing (F1 hardening)

- The sealed-mode attestation manifest can now be **cryptographically signed and verified** — turning
  "here is my air-gapped posture" into a tamper-evident, auditor-verifiable statement. `seal.mjs`
  adds `signManifest` (Ed25519 / RSA / EC) → a `{ manifest, signature: { alg, keyType,
  publicKeyFingerprint, value } }` envelope, and `verifySignedManifest` → `{ valid, reason }` (never
  throws). The signature is taken over a `canonicalJson` (recursively key-sorted) form, so it
  survives a file round-trip and any future manifest key-order change.
- **CLI:** `idx-index --gen-attestation-key <prefix>` writes an Ed25519 keypair (`.key` private /
  `.pub` public); `idx-index --attest --sign-key <path>` prints the signed envelope;
  `idx-index --verify-attestation <file> --pub-key <path>` verifies the signature **and** reports
  whether the attested manifest still matches the current effective config (policy drift → exit 3).
- **Zero dependency, air-gapped** (`node:crypto` only — no network, works under `--sealed strict`);
  the default path is untouched (these are pre-indexing CLI actions that exit before any build).
  `test/seal.mjs` adds 4 tests (canonical JSON, Ed25519 + RSA sign/verify, tamper/wrong-key/alg
  rejection, JSON round-trip). Design: `docs/internals/PHASE3_SEALED_MODE.md`.

## [2.0.0] — 2026-06-21

This is a major release. The public API (MCP tools, CLI flags, config keys) has grown significantly, but the default behaviour — lexical-only search, in-memory store, zero external dependencies — is backward-compatible. Internal modules were reorganized into `engine/`, `mcp/`, and `parse/` (see [Module reorganization](#module-reorganization-breaking-only-for-deep-imports) below) — breaking only for code that deep-imported internal files.

### Onboarding (`graph-indexer init`) — environment-agnostic setup

The first-run setup now produces a working configuration in **any** repository, not just a Node repo that already has graph-indexer installed.

- **Self-contained MCP launch command.** The wired command is now decided per-project. When graph-indexer is resolvable as a local dependency, the wiring keeps using `npm run mcp:start`. Otherwise — **non-Node repos** (Python, Go, Rust, …) and **npx-only Node repos** — it wires a self-contained `npx -y -p graph-indexer idx-mcp --repo <abs path>` that launches the real server regardless of ecosystem. The same decision drives the npm scripts (wrapped in `npx -p` when not a local dep, so they aren't broken) and the global Claude Desktop config.
- **Subcommand dispatch.** `graph-indexer <idx-mcp|idx-index|idx-watch|idx-daemon> …` now delegates to the real bin (previously these tokens were swallowed by the init wizard, because `npx <pkg> <x>` runs the package's same-named bin, not the `<x>` bin). This makes the documented `npx -y graph-indexer idx-mcp` form work too.
- **Target a repo + CI flags.** `init` now honors a positional path and `--repo <path>` (resolved to an absolute root used everywhere), adds `--help`, and adds `--yes` / `--non-interactive` (a non-TTY stdin already implied this) for scripted/CI runs.
- **Claude Code MCP target.** Project-scoped servers are now written to `.mcp.json` (the file Claude Code reads for project MCP servers) instead of `.claude/settings.json`.
- **Claude Desktop on Linux.** Added the `~/.config/Claude` path (honoring `$XDG_CONFIG_HOME`); Linux users with Claude Desktop installed now get wired instead of reported "not installed".
- **Node version guard.** Selecting (or auto-resolving on a large repo to) the SQLite backend on Node < 22 now surfaces a clear warning in the summary instead of failing later at runtime.
- **Faster default path + ready to use.** The engine step opens with a single "Use recommended defaults?" confirm that skips the ~10 follow-up prompts, and the run ends by offering to build the index so the flow finishes genuinely ready to use. Editor wiring now distinguishes "detected" from "ready if you use it" in the summary.

Idempotency, merge-safe config writes, air-gapped defaults, and `--dry-run` are all preserved.

### New MCP tools

| Tool | Purpose |
|------|---------|
| `find_references` | Where a symbol is used: callers, subclasses, and type-annotation references, split into high-confidence vs name-only blast radius. |
| `find_routes` | HTTP routes mapped to their handler chunks — NestJS, Express/Koa, FastAPI/Flask, and Spring (Java); the controller/router prefix is joined onto the method path. Attribute-routed C#/ASP.NET, PHP (Laravel/Symfony), Rails, and Django URLconf are out of scope. |
| `get_subgraph` | Bounded connected subgraph (callers + callees + type/inheritance referers) around a seed symbol, in one call. Replaces multi-hop `search_code → get_call_graph → find_references` round-trips. |

HTTP route extraction (`parse/routes.mjs`) parses route definitions from the AST so `find_routes` can resolve an endpoint straight to its handler chunk; coverage is per-framework as noted above.

**All tools** now support a `response_format: 'json'` parameter that returns typed structured fields instead of markdown prose, for programmatic clients.

All tool responses carry an **index-freshness signal** (age, commit it was built at, pending uncommitted changes). The freshness footer is omitted on up-to-date indexes to keep card sizes lean.

### New language support

Added three languages, bringing the total to 14:

- **C** (`.c`, `.h`) — struct/function/declaration extraction with declarator name descender
- **Bash** (`.sh`, `.bash`) — command and function extraction with built-ins filter
- **Swift** (`.swift`) — class/struct/enum/function extraction

Existing language support: TypeScript/JavaScript, Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, CSS/SCSS.

### Prompt suite (new `prompts/` directory)

Replaced the single `PROMPT.md` with a structured, composable **3-layer prompt suite**:

- **`prompts/CORE.md`** — universal rules (4-call budget, batch-don't-iterate, consume-before-call, rule-of-one). Always required.
- **`prompts/languages/`** — 13 language-specific overlays: BASH, C, C#, CSS/SCSS, Go, Java, JavaScript/TypeScript, Kotlin, PHP, Python, Ruby, Rust, Swift
- **`prompts/frameworks/`** — 8 framework-specific overlays: Android, ASP.NET Core, FastAPI/Django, Laravel/Symfony, Node/Express/NestJS, Rails, React, Spring Boot
- **`prompts/DOMAIN_TEMPLATE.md`** — a copy-and-fill template for project-specific rules
- **`prompts/INTEGRATION.md`** — guide explaining the 3-layer architecture and how to compose the layers

### Embedding provider abstraction (`embeddings.mjs`)

New module with an `auto` provider selection policy:

1. Ollama (user's running daemon, highest quality)
2. In-process local model via the optional `@huggingface/transformers` dependency (`Xenova/all-MiniLM-L6-v2` by default) — runs with no external daemon
3. Lexical-only fallback (logged, never silent)

Embeddings remain **off by default**. The index stamps the resolved `{ provider, model, dim }` into its metadata; the server reads it back on load so index time and query time always use the same model.

New `--embed-provider <auto|ollama|local|off>` flag and `INDEXER_EMBED_PROVIDER` env variable to override provider selection.

New `mlx` provider uses a dedicated Python virtualenv (`embedders/venv-mlx/`) and the `mlx_embeddings` library to embed via the Apple Metal GPU as a persistent subprocess — no Ollama daemon required. Measured throughput on an **Apple M2 Mac mini (24 GB)**, `express-js` fixture, median of 3 cold builds: `mlx` **~42 ch/s** vs in-process Xenova **~18 ch/s** vs Ollama/nomic **~14 ch/s** (throughput is hardware-dependent — expect different figures on other chips). Note: on Apple Silicon, Ollama also uses the Metal GPU internally; the `mlx` provider's advantage is a smaller 4-bit model and no HTTP round-trip, not GPU vs CPU.

**Bug fix:** `indexer.mjs` (and the eval harness) now calls `_resetSubprocesses()` after encoding completes so the MLX Python subprocess is killed and the Node.js event loop can drain. Previously `npx idx-index --embed-provider mlx` would hang indefinitely after building a correct index.

**Setup & onboarding.** Install the MLX virtualenv with `npm run embed:setup:mlx` (`node embedders/setup-mlx.mjs`), or accept it during `graph-indexer init` when you select the MLX provider (onboarding also lets you choose the MLX embed model, default `mlx-community/all-MiniLM-L6-v2-4bit`, 384-dim). New MLX implementation files: `embedders/setup-mlx.mjs` (venv installer), `embedders/python/mlx_embed_server.py` (persistent MLX subprocess server), `embedders/python/requirements-mlx.txt`, `embedders/python/test_servers.mjs`.

**Graceful per-batch degradation.** Embedding generation no longer aborts the whole index when a batch fails or times out — those chunks are indexed lexical-only and retried on the next run, with a per-batch warning and an end-of-run summary of how many batches were skipped.

### Git signals (`git-signals.mjs`)

New module that computes three per-file ranking signals from the local git log (no network, no remote):

- **churn** — commit count per file
- **recency** — time since last commit
- **co-change** — files that historically change together

Signals are collected once at index time into a sidecar file (`code-index.git.json`). The co-change hint is surfaced in tool blast-radius responses. The recency/churn ranking weight is **off by default** (`gitRankBoost: 0`) — enable with `--git-rank-boost <0..1>` or `INDEXER_GIT_RANK_BOOST`.

### Daemon control CLI (`daemon-ctl.mjs` / `idx-daemon`)

New `idx-daemon` binary with subcommands:

```
idx-daemon start      Start the watch daemon (no-op if already running)
idx-daemon stop       Gracefully stop it
idx-daemon restart    Stop then start
idx-daemon status     Show daemon + index state (default)
idx-daemon logs [-f]  Print recent daemon logs
```

New `daemon-lock.mjs` ensures exactly one daemon runs per project — `start` is safe to call repeatedly. New npm scripts: `mcp:daemon`, `mcp:daemon:start`, `mcp:daemon:stop`, `mcp:daemon:restart`, `mcp:daemon:status`, `mcp:daemon:logs`.

### Directory layout (`layout.mjs`)

New `layout.mjs` is the single source of truth for on-disk paths. All machine-generated runtime files (index, vectors, SQLite database, enrichment cache, daemon PID/log, resolved config) now live under `.graph-indexer/` at the project root instead of being scattered at the root level. `migrateLegacyLayout()` relocates pre-v1.4 artifacts transparently on next run. The config file is `config.json` inside that directory; the legacy `.graph-indexer.json` root file is still read as a fallback for backward compatibility.

### CLI UI (`cli-ui.mjs`)

New dependency-free shared console styling module for CLI utilities (init, daemon control). Provides ANSI colour with graceful degradation when stdout is not a TTY or `NO_COLOR` is set, plus boxed banners, rules, and status glyphs for a consistent look.

### Receiver-aware call graph

`get_call_graph` now uses receiver hints captured by the parser (`this.X()`, `Receiver.X()`, free-function `X()`) to classify callers as **high-confidence** (the real blast radius) vs **name-only** (callers of a same-named symbol elsewhere). Eliminates false positives on methods with common names (e.g., `save`, `find`, `validate`).

### Lexical search improvements

- **Porter stemming** — language-agnostic Porter stemmer (steps 1–5 plus an agent-noun `-or` rule for code) bridging vocabulary gaps: `"intercepting"` ↔ `Interceptor`, `"managing"` ↔ `Manager`, `"injection"` ↔ `Injectable`. Applied **additively** (raw token always emitted alongside the stem) so exact matches, IDF statistics, and name boosts are byte-for-byte unchanged.
- **IDF-gated path boost** — for NL queries, the path-segment boost is restricted to file-path terms that are rare in the corpus (high IDF). Symbol/keyword queries keep the original path boost unchanged — the IDF gate, not the boost itself, is NL-only.
- **NL-adaptive vector weight** — the semantic channel weight is `0.4` for plain lexical text and `0.6` for LLM-enriched chunks (the joint optimum across the eval suites), so the embedding signal matters most where the index has a rich semantic representation.
- **Dense-channel window sub-chunking** — oversized definitions (beyond the single-vector context limit) are embedded as up to 4 overlapping windows and retrieved by the maximum cosine across windows (max-sim), recovering tail recall that single-vector truncation lost. Window 0 is byte-identical to the prior single vector, so existing head vectors are unchanged; extra windows are stored under `<key>|w1..|wN` keys in the embeddings binary.

### LLM rerank: over-fetch + pool rescue

When `rerank` is enabled, the server now **over-fetches** a deeper candidate pool (configurable `poolSize`, default 15) and lets the LLM judge reorder it before truncating to `top_k`. This lets the reranker rescue a correct-but-deep result that would never reach the agent otherwise.

### HyDE (Hypothetical Document Embedding)

New opt-in query-side technique: generate a hypothetical code snippet for the NL query, embed it, and blend with the query vector to bridge vocabulary gaps. Off by default. Enable with `hyde: { enabled: true }` in config or the `hyde` parameter in `search_code`. The HyDE prompt is **language-aware** — the repo's dominant language (detected from extension counts and chunk metadata) selects a per-language hypothetical-snippet template, with a generic, never-regressing fallback when the language is unknown.

### Configuration overhaul

Default values changed:

| Key | Old default | New default | Reason |
|-----|-------------|-------------|--------|
| `storage` | `'memory'` | `'auto'` | Auto-selects SQLite above ~15k chunks |
| `embeddings` | (on unless `INDEXER_EMBEDDINGS=off`) | `false` | Explicit opt-in, lexical-first default |
| `embedProvider` | (none — Ollama was the only path) | `'auto'` | Falls back to local model, then lexical |
| `embedModel` | `'nomic-embed-text'` | `'nomic-embed-text'` | Unchanged |
| `rerank.topM` | `8` | `12` | Wider rerank pool |
| `rerank.poolSize` | (none) | `15` | New over-fetch parameter |

CLI flag rename: `--llm-enrichment` (and `--enrich`) → `--enrichment`. The old forms are no longer accepted.

Startup logging now prints the **effective configuration** (storage backend, model names, which optional features are active) and emits a warning for any opt-in feature with a known trade-off.

New embedding/enrichment flags and environment variables:

- `--mlx-embed-model` / `INDEXER_MLX_EMBED_MODEL` — MLX model id (default `mlx-community/all-MiniLM-L6-v2-4bit`).
- `EMBED_MODEL` — env alias for `--embed-model`.
- `ENRICH_MODEL` — env that enables enrichment and names its model. Setting `enrichment.model: 'auto'` probes the local Ollama and picks the strongest available code model (preference ladder `qwen2.5-coder:7b → 3b → deepseek-coder-v2 → 1.5b`), falling back to the `qwen2.5-coder:1.5b` floor — best-effort and non-throwing.
- `INDEXER_EMBED_CONCURRENCY` (parallel embed batches, default `4`), `INDEXER_EMBED_TIMEOUT_MS` (per-batch timeout, default `120000`), `INDEXER_MLX_BATCH_SIZE` (default `32`), `INDEXER_EMBED_STARTUP_TIMEOUT_MS` (default `120000`).

Fixed the Ollama endpoint in the embeddings test scripts from the non-default `:11435` to Ollama's real default `:11434` (`OLLAMA_HOST`).

### Symbol references (`find_references`)

`find_references` (`findReferences` in `mcp/topology.mjs`) fuses three reference kinds, combining `classifyCallers` (calls) with the new `db.findReferers` storage method (which returns the non-call referers — `extends` and `type_refs` matches):

- **calls** — `findCallers` + high/name-only classification
- **inherits** — chunks whose `extends` names the target (subclasses / implementers)
- **types** — chunks whose `type_refs` names the target (params, returns, fields)

Heritage is indexed for TS/JS, Python, Java, C#, Kotlin, Swift, Ruby, PHP, Rust, and Go (Go via struct/interface embedding rather than an inheritance keyword). Type-annotation users for TS/JS, Python, Java, C#, Kotlin, Swift, PHP, Rust, Go, and C (C# is field-precise: params, fields, properties, returns, base list).

### Symlink path traversal hardening

`get_file_skeleton` now resolves symlinks with `realpath` on both the project root and the requested target, then re-verifies containment. A symlink inside the project pointing outside it can no longer escape the sandbox.

### Benchmarking harness (`bench/`)

New reproducible benchmarking suite:

- `bench/cell.mjs` — cold-build per config, runs one fixture × one config combination
- `bench/configs.mjs` — config matrix definitions
- `bench/synth.mjs` / `bench/synth-agent.mjs` / `bench/synth-best.mjs` — report generators (cross-language, agent-facing, per-fixture best-config)
- `bench/tokens.mjs` — token-savings measurement (drives the token-savings tables below)
- `bench/repeat-score.mjs`, `bench/query.mjs`, `bench/dump-chunks.mjs`, `bench/fixtures-doc.mjs`, `bench/_confidence.mjs` — scoring, query, and reporting helpers
- `bench/verify-suite.mjs` / `bench/verify-ground-truth.mjs` / `bench/verify-structural.mjs` — fabrication guards: ensure query answers actually exist in the index
- `bench/structural.mjs` — structural fixture verifier
- `bench/parity.mjs` — byte-identical parity check between backends
- `bench/provenance.mjs` / `bench/provenance.json` — query provenance tracking
- Shell runners: `run-all.sh`, `run-costly.sh`, `run-final.sh`, `run-focused.sh`, `run-list.sh` (plus internal `_rerun-v2.sh`)

### Test suite expansion

New test files:

| File | What it covers |
|------|----------------|
| `test/callgraph.mjs` | Receiver-aware call graph, `classifyCallers` |
| `test/references.mjs` | `find_references` / `findReferers` |
| `test/routes.mjs` | `find_routes` / HTTP route extraction per framework |
| `test/json-output.mjs` | `response_format: 'json'` across all tools |
| `test/git-signals.mjs` | Git churn/recency/co-change sidecar |
| `test/security.mjs` | Path-traversal / symlink escape guard |
| `test/embeddings.mjs` | Embedding provider abstraction |
| `test/languages.mjs` | Per-language parsing (all 14 languages) |

(`test/unit.mjs` and `test/metrics.mjs` already existed in v1.2.0 and were extended, not added.)

New test suites for additional frameworks/languages: `alamofire`, `android`, `aspnet`, `cjson`, `css`, `django`, `laravel`, `nvm`, `rails`, `react`, `rust`, `spring`, `symfony`. (The `axios`, `express-js`, `fastapi`, `gin`, and `nestjs` suites already shipped in v1.2.0 and had their query sets expanded.)

New npm test scripts: `test:callgraph`, `test:references`, `test:routes`, `test:jsonout`, `test:gitsignals`, `test:security`, `test:embed`, `test:languages`.

### Agent benchmark harness (`test/agent/`)

New end-to-end agent benchmark that drives real MCP tools and traces an agent's call chain:

- `test/agent/agent-cli.mjs` — CLI entry point
- `test/agent/benchmark.config.mjs` — fixture and config registry
- `test/agent/fixtures.manifest.mjs` / `test/agent/setup-fixtures.mjs` — fixture manifest and setup
- `test/agent/search-cases.mjs` — search case definitions
- `test/agent/search-eval.mjs` — search evaluation with MRR/success@k scoring
- `test/agent/parse-eval.mjs` / `test/agent/score-answers.mjs` / `test/agent/se-mrr.mjs` — eval parsing and scoring
- `test/agent/analyze.mjs` / `assemble.mjs` — analysis pipeline
- `test/agent/tool-bridge.mjs` — bridges the agent to the MCP server under test

### Documentation

- **README.md** — rewritten to roughly a third its previous length (~700 → ~310 lines). Focused on the quick start, MCP tool reference, configuration trade-offs table, CLI flags, and environment variables. Benchmark numbers verifiable via `npm run test:eval`.
- **`docs/benchmarks/`** — new directory with detailed benchmark reports: `BENCH_BASELINE.md`, `BENCH_FULL_SUITE.md`, `BENCH_LANGUAGES.md`, `BENCH_SUMMARY.md`, `BENCH_AGENT.md`, `BENCH_PER_FIXTURE.md`, `FIXTURES.md`.
- **`docs/internals/IMPROVEMENT_STEMMING.md`** — internal design note for the Porter stemming bridge.
- **SECURITY.md** — updated to document the git-signals subprocess, the one-time model-weight download for the local embedding provider, and the strengthened symlink path guard.

### CI

- `.github/workflows/ci.yml` — verifies all 14 languages are present in `parse/languages.mjs`, checks the `.graph-indexer/` data directory is created (not the legacy root layout), validates that `prompts/CORE.md` and `prompts/INTEGRATION.md` are present, and runs a package-integrity step that `npm pack`s the tarball and asserts the `engine/`, `mcp/`, and `parse/` subdir modules ship and every entrypoint resolves its imports from the package.
- Removed `.github/workflows/publish-with-provenance.yml` (deprecated).

### Dependencies

New optional and production dependencies:

| Package | Version | Type | Purpose |
|---------|---------|------|---------|
| `tree-sitter-bash` | 0.23.3 | optional | Bash language parser |
| `tree-sitter-c` | 0.21.4 | optional | C language parser |
| `tree-sitter-swift` | 0.5.0 | optional | Swift language parser |
| `tree-sitter-scss` | 1.0.0 | optional | SCSS language parser |
| `@huggingface/transformers` | 3.8.1 | optional | In-process local embedding model |

(`hnswlib-node` 3.0.0, the optional approximate-nearest-neighbour vector index, already shipped in v1.2.0 — it is not new in v2.0.0.)

### Module reorganization (breaking only for deep imports)

Internal source files were grouped into directories. The CLI bins, the MCP server, and the default behaviour are unchanged; only code that imported a specific internal file path is affected. The package entry point (`import 'graph-indexer'`) now resolves to `engine/memory.mjs`.

| Old path | New path |
|----------|----------|
| `core-engine.mjs` | `engine/memory.mjs` |
| `sqlite-store.mjs` | `engine/sqlite.mjs` |
| `mcp-tools.mjs` | `mcp/tools.mjs` |
| `parser-utils.mjs` | split into `parse/extractor.mjs`, `parse/imports.mjs`, `parse/languages.mjs`, `parse/metadata.mjs`, `parse/routes.mjs` |

New modules added in the reorg: `engine/binary.mjs` (embedding binary codec + vector index), `mcp/format.mjs`, `mcp/topology.mjs`, `embeddings.mjs`, `git-signals.mjs`, `layout.mjs`, `daemon-ctl.mjs`, `daemon-lock.mjs`, `cli-ui.mjs`. (`config.mjs` and `storage.mjs` already existed in v1.2.0 and were extended, not added.)

---

### Metrics

#### Honesty note

v1.2.0 reported benchmark numbers using the enrichment + rerank path (the "best" configuration). v2.0.0 adopts a lexical-first honest baseline: the default path is lexical-only (zero dependencies), and opt-in configurations (embeddings, rerank, enrichment) are measured separately.

#### 5-suite benchmark (axios, express, NestJS, FastAPI, gin — 100 queries: 69 symbolic + 31 semantic)

This is the primary eval harness (`npm run test:eval`). All numbers are strict symbol-level (a hit requires the exact symbol, not just the correct file).

| Channel | s@1 | s@5 | MRR | Semantic rank-1 | Semantic s@5 | File-only inflation |
|---|---|---|---|---|---|---|
| **v1.2.0 — Hybrid + enrichment + rerank (best path)** | — | **0.82** | 0.73 | 0.35 | 0.65 | ~11.6% |
| **v2.0.0 — Lexical default (+ stemming + IDF path boost)** | 0.58 | **0.81** | 0.65 | 0.19 | **0.61** | ~11.6% |
| v2.0.0 — Hybrid nomic, no rerank | 0.60 | 0.79 | 0.68 | 0.23 | 0.58 | ~11.6% |
| v2.0.0 — Hybrid nomic + LLM rerank | 0.64 | 0.80 | 0.71 | 0.35 | 0.61 | ~11.6% |

Key changes vs v1.2.0:

- **Lexical s@5 reaches 0.81** (within 1 point of v1.2.0's best path of 0.82) with zero external dependencies, driven by Porter stemming and the IDF-gated path boost.
- **Semantic s@5 (lexical):** 0.48 floor → **0.61** from stemming + the IDF-gated path boost combined (+13 points, +27%); the path boost alone contributes +0.097 (0.516 → 0.613).
- **Overall s@5 (lexical):** 0.775 → **0.807** after IDF-gated path boost (+0.032, ≈+3 points).
- **Symbolic rank-1 unchanged** at 0.75 (byte-identical — stemming and path boost are additive and non-destructive to exact-match ranking).
- **File-only inflation corrected:** the v1.2.0 `0.1%` figure was a 100× display-formatting bug (`fmtPct` rendered a 0–1 fraction without the ×100 scale); the true lexical value is **~11.6%** overall, while the held-out validation set has **0.0%** inflation. The hybrid path does not increase inflation over lexical.
- **Backend parity:** memory vs SQLite results are byte-identical on all 100 queries (enforced in CI).

#### Stemming: held-out semantic recall

Porter stemming was validated on the **held-out query set** (15 queries, never used for tuning):

| Metric | Before stemming | After stemming | Δ |
|---|---|---|---|
| Held-out rank-1 (overall) | 0.733 | **0.800** | **+0.067** |
| Held-out semantic rank-1 | 0.200 | **0.400** | **+0.20 (+100%)** |
| Held-out MRR (overall) | 0.789 | **0.833** | +0.044 |
| Symbolic rank-1 / MRR (strict, tuning) | 0.755 / 0.807 | 0.755 / 0.807 | 0 (byte-identical) |

#### IDF-gated path boost delta (lexical, tuning channel)

| Metric | Before | After | Δ |
|---|---|---|---|
| Overall s@5 | 0.7749 | **0.8065** | **+0.0316** |
| Semantic s@5 (31q) | 0.5161 | **0.6129** | **+0.0968** |
| Semantic rank-1 | 0.1935 | 0.1935 | 0 |
| Symbolic rank-1 | 0.7536 | 0.7536 | 0 (byte-identical) |

#### Embedding quality: qwen3-embedding:4b (express suite, 21 queries)

| Channel | Semantic rank-1 | Semantic s@5 | Symbolic rank-1 |
|---|---|---|---|
| Lexical floor | 0.43 | 0.57 | 0.79 |
| nomic-embed-text (768-dim) | 0.43 | 0.57 | 0.79 |
| **qwen3-embedding:4b (2560-dim)** | 0.43 | **0.71** | 0.79 |

qwen3-embedding:4b raises express semantic s@5 from 0.57 to 0.71 (+24%) while holding rank-1 and symbolic precision. Cost: qwen3 4b is **~23× slower** than nomic-embed-text. The embedding channel is **off by default**; enable with `--embed-provider ollama --embed-model qwen3-embedding:4b` or the equivalent config.

#### Enrichment + HyDE (gin suite, semantic, opt-in)

| Config | Semantic rank-1 | Semantic MRR | Semantic s@5 |
|---|---|---|---|
| Lexical floor | 0.20 | 0.30 | 0.60 |
| Plain + rerank (7B) | 0.60 | 0.80 | 1.00 |
| Enriched (7B) + rerank | **0.80** | **0.87** | 1.00 |
| HyDE (qwen2.5-coder:7B), enriched corpus | **0.00** | 0.34 | **1.00** |

Key finding: enrichment **inverts** depending on embedder strength — it helps with weak embedders (MiniLM) but **regresses** with strong ones (qwen3). Enrichment and rerank remain correctly off by default.

#### Cross-language benchmark (18 fixtures, new in v2.0.0)

A new reproducible 18-language × 8-config matrix (`bench/`), covering all 14 supported languages and 8 frameworks on pinned OSS fixtures. All cells are cold, isolated builds; scoring is strict (exact symbol). Backend parity is 18/18 byte-identical.

| Metric (default lexical path, 18 languages) | Mean | Min | Max |
|---|---|---|---|
| Symbolic rank-1 | **70%** | 43% | 86% |
| Semantic rank-1 | **22%** | 0% | 67% |
| Semantic s@5 | **60%** | 0% | 100% |

Per-language symbolic rank-1 highlights (default path):

| Language | Fixture | Symbolic rank-1 | Semantic rank-1 | Semantic s@5 |
|---|---|---|---|---|
| Go | gin | 85% | 20% | 100% |
| Java/Spring | spring | 86% | 25% | 100% |
| Python/Django | django | 83% | 33% | 67% |
| Swift | alamofire | 78% | 67% | 100% |
| TypeScript | nestjs | 57% | 14% | 43% |
| SCSS | css | 43% | 25% | 50% |
| Bash | nvm | 44% | 33% | 67% |

Known structural gaps (invocation-verified, per `docs/benchmarks/BENCH_LANGUAGES.md` — the single source of truth): `get_call_graph` is effectively empty for SCSS (only 6 trivial `@include`/`@function` edges) and degraded to class-granularity for Java/Spring (call edges resolve, but methods aren't their own chunks). C#/ASP.NET, PHP/Laravel, and PHP/Symfony all resolve call edges (the Tier-1 C# and PHP call-graph fixes landed in v2.0.0). The `find_references` type-usage (`type_refs`) channel is empty for express-js, Django, Rails, SCSS, and Bash.

#### Token savings (18 languages)

Savings are measured as the token footprint of top-5 compact cards vs reading the full source files of those hits. The amortized column models one `get_chunk` full-body expansion (the recommended agent pattern).

| Language | Top-5 vs full files | Amortized (net 1 `get_chunk`) |
|---|---|---|
| Bash | 95.9% | 98.2% |
| C | 91.9% | 96.8% |
| Rust | 89.2% | 95.0% |
| Express (JS) | 88.9% | 93.5% |
| Go | 87.9% | 91.0% |
| FastAPI (Python) | 84.0% | 91.4% |
| Swift | 83.1% | 94.2% |
| Django (Python) | 78.1% | 90.9% |
| axios (JS) | 73.1% | 85.2% |
| NestJS (TS) | 66.7% | 84.4% |
| SCSS | 65.4% | 79.4% |
| Kotlin/Android | 62.7% | 82.3% |
| Ruby/Rails | 58.6% | 81.3% |
| PHP/Symfony | 57.6% | 86.1% |
| React (TS) | 56.4% | 82.1% |
| Java/Spring | 50.8% | 79.8% |
| PHP/Laravel | 32.4% | 72.7% |
| C#/ASP.NET | 19.3% | 65.1% |

v1.2.0 reported a mean of 79.0% (gross, 5 suites). v2.0.0's gross mean across the original 5 suites is 79.6%. The amortized figure (new metric) accounts for get_chunk expansions and is 65%–98% across languages.

#### End-to-end agent trace (real MCP tools, LLM sub-agent)

New in v2.0.0. Tested on 3 fixtures with real MCP tool calls traced through a sub-agent:

| Fixture | Tasks | Success | Avg tool calls | Avg tokens/task |
|---|---|---|---|---|
| gin (Go) | 2 | 100% | 4.0 | 4,286 |
| express-js (JS) | 2 | 100% | 3.5 | 2,089 |
| django (Python) | 2 | 100% | 5.0 | 1,763 |

---

## [1.2.0] — (main branch baseline)

Initial stable release with:

- AST indexing for 11 languages (TypeScript/JavaScript, Python, Go, Rust, Java, Kotlin, C#, Ruby, PHP, CSS/SCSS)
- Hybrid lexical + optional dense-vector search with RRF fusion
- 8 MCP tools: `search_code`, `get_chunk`, `resolve_symbol`, `get_chunk_summary`, `get_file_skeleton`, `get_call_graph`, `get_repo_map`, `list_index_stats`
- In-memory and SQLite storage backends with backend parity
- Optional LLM enrichment and reranker
- Watch daemon with file-change tracking
- Interactive `npx graph-indexer` setup wizard

### Metrics (v1.2.0, 5 suites — 100 queries)

Measured with the enrichment + rerank path active (the "best" configuration at the time).

| Channel | Strict s@5 | Rank-1 | MRR | Symbolic rank-1 | Semantic rank-1 | Semantic s@5 |
|---|---|---|---|---|---|---|
| Hybrid + enrichment + rerank | 0.82 | 0.66 | 0.73 | 0.80 | 0.35 | 0.65 |
| Hybrid (no rerank) | — | — | — | — | 0.23 | 0.55 |
| Lexical-only | — | — | — | — | 0.19 | 0.48 |

Token savings: 79.0% (gross, top-5 cards vs full-file reads). Loose recall@5: 0.90.

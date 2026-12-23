# Security Policy

## Reporting a vulnerability

We take the security and privacy of this project seriously. If you discover a
security vulnerability, please do **not** open a public issue. Instead, report it
privately by emailing the maintainer at **nicolopezdelerma@gmail.com**.

Please include:

- A description of the vulnerability and its impact.
- Steps to reproduce (a minimal proof of concept if possible).
- The affected version (`graph-indexer status` prints it, or see the `version` field in `package.json`).

You can expect an initial acknowledgement within **5 business days**. Coordinated
disclosure is appreciated — we will work with you on a fix and credit before any
public discussion.

## Supported versions

Security fixes are applied to the latest published `3.x` release. Older versions
are not maintained; please upgrade to the latest version.

## Security posture

graph-indexer is a local developer tool. Its threat model follows from a few deliberate choices:

- **No network.** graph-indexer makes no outbound connections: no telemetry, no grammar
  installs. The tree-sitter runtime and all grammars ship inside the package as WebAssembly
  (versions and SHA-256 checksums in `vendor/grammars/manifest.json`), so there is no install-time
  or first-run download and no native build step. The one exception is explicit and opt-in:
  `graph-indexer semantic install` downloads the optional embedding model from huggingface.co at a
  pinned revision and installs it only if every file's SHA-256 matches the digest in the source.
- **No dependencies.** The package has no npm dependencies; it uses only Node.js built-ins
  (`node:sqlite`, `node:fs`, `node:child_process`, …) and the vendored WebAssembly runtime.
- **No code execution.** Source files are parsed into syntax trees; the indexed code is never
  imported, evaluated or run. The only subprocesses are read-only git commands
  (`git rev-parse`, `git ls-files`, `git status`, `git diff`, `git log`, `git show`, and for the hooks
  `git reflog`, `git rev-list`, `git diff-tree`, `git ls-tree`) run in the
  indexed repository with fixed arguments, all through one function (`src/util/git.mjs`). The only
  tool input they take is the `base` revision of `check_changes`, which is refused when git could
  read it as an option. Every git call switches off what the repository's own git config could
  run: `core.fsmonitor`, hooks, signature verification, clean/smudge/process filters, `diff.external`
  and textconv drivers. git never fetches (`GIT_NO_LAZY_FETCH=1`): a partial clone would otherwise
  fetch a missing object through the transport its config names; a git older than 2.44, which cannot
  be told so, gets no git call on a repository that declares itself a partial clone. The overrides are passed through git's environment (`GIT_CONFIG_COUNT`), which
  holds any driver name verbatim, including one containing `=`; with a git older than 2.31 that
  cannot, a repository naming such a driver gets no git call at all. git does not descend into
  submodules (`--ignore-submodules=all`), whose own config the overrides do not cover. On Windows,
  `git` and `npx` are looked up on PATH only, never in the repository (the working directory); without
  git on PATH no git command runs.
- **No code from the repository through npx.** Every `npx` command graph-indexer runs or writes into
  an agent's configuration passes `--prefix`, so a `node_modules/graph-indexer` that the repository
  ships is never run in place of the published package. The prefix is `/` on Unix and the user's
  profile on Windows (where `/` is `C:\`, open to every user).
- **Stays inside the repository.** Only files listed by git (or found by a `.gitignore`-aware
  walk) under the repository root are indexed. Every component of a file's path is resolved, so
  neither a symbolic link to a file elsewhere on the machine nor a file under a linked directory is
  read, indexed or served; devices and FIFOs are skipped. Paths given to the tools
  (`read_code "file.ts:42"`, `outline`, `change_impact`) are resolved the same way and must stay
  inside the repository; `.git/` and `.graph-indexer/` are never served, at any depth (a repository
  nested in the root) and in any letter case on a case-insensitive file system. A file whose name
  holds a control or bidi character is not indexed. Manifests and other files read outside the index (`package.json`,
  `tsconfig.json`, `go.mod`, `Cargo.toml`, `svelte.config.*`, `pom.xml`, `build.gradle`, `.gitignore`,
  Prisma schemas, migrations) are read only as small regular files inside the repository.
- **Bounded work.** A regular expression given to `search_text` and a glob given to `find_files`
  run under a 5 s budget, `.gitignore` patterns are matched without backtracking, `search_text`
  annotates at most 50,000 matching lines, and a file whose syntax makes the structural queries
  super-linear is given up after 15 s and one whose parse takes longer than 5 s is given up too, so
  none of them can block the server. Recursive resolution (`export *` chains, `tsconfig` `extends`)
  visits each file once, and the parsers of Markdown headings, signatures and identifiers are linear. Tool arguments are held
  to the bounds their schema declares (depths, limits, list lengths) whatever the client sends,
  numbers sent as text included.
- **Repository text is shown, not obeyed.** Tool results and hook context write terminal control
  characters, bidi overrides and line separators from the repository as visible escapes (`\u202e`).
- **One tool writes, when asked to.** Every MCP tool is read-only (`readOnlyHint: true`) and
  never modifies the repository, except `rename_symbol`: called with `apply: true` it rewrites
  the lines that name the symbol, and it is declared accordingly (`readOnlyHint: false`,
  `destructiveHint: true`), so a client that asks before running such a tool asks. Without
  `apply` it lists the edits and changes nothing. The same rename is
  `graph-indexer rename … --write` on the command line (when a resident process holds the index,
  the command line asks it over the local socket, and it is that process that writes). Either
  way it edits only regular files the index holds, inside the repository and never through a
  link, at positions it has checked against each file's text as read from disk at that moment;
  it writes all of them or none (through a temporary file beside each one, putting back what it
  wrote if a later write fails). The temporary file has a random name and is created exclusively,
  never through a link a repository could plant there, and a file that is not valid UTF-8 is not
  rewritten. Apart from that temporary file it creates, deletes and moves no file, and it runs
  nothing.
  `graph-indexer serve --read-only` (or `GRAPH_INDEXER_READ_ONLY=1`) starts a server none of
  whose tools write: `rename_symbol` is then declared read-only, has no `apply`, and lists its
  edits whatever it is sent, over MCP and to a `rename --write` the command line sends to its
  local socket.
- **stdio transport.** The MCP server talks to the local client over stdin/stdout. It does not
  open a network socket.
- **The reminder at the end of a change is a fixed text.** `hook session-start` notes, in a folder of
  the temporary directory only the user can enter, the commit a session starts on and a hash of each file that was
  already edited; `hook stop` compares with it, to know whether the session changed code. Nothing of the repository is in what it
  hands to the agent.
  The one thing it reads outside the repository is the session's own transcript, whose path the host gives: the names of the
  tools called, to stay silent when the session only looked. Nothing of it is kept. The Claude Code plugin does not read it: a
  hook of its own (`hook acted`) notes that a tool that can change files was called.
  It writes nothing in the repository, and any failure or delay ends in silence. `init` merges the two hooks into
  `.claude/settings.json` and leaves a file it cannot parse as it is; `--no-hooks` leaves them out.
- **Local socket for hooks and the CLI.** The MCP server, or `graph-indexer daemon` started by the
  hooks, also answers hook and CLI queries over a Unix domain socket (a named pipe on Windows),
  never TCP. The socket lives in `<repo>/.graph-indexer/` with mode 0600; when that path is too
  long for a socket, in a per-user directory in the temp dir with mode 0700 whose owner and mode
  both sides check before using it. On Windows the pipe's name carries a random id that each
  resident writes to the user's profile (`%LOCALAPPDATA%\graph-indexer\pipes`), so another user of the machine cannot create the pipe first
  and answer in its place. It answers the same queries as the CLI, the one write among them
  (`rename --write`) only when the resident is not a server started read-only.
  `GRAPH_INDEXER_RESIDENT=0` disables it.
- **Local artifacts.** The index is a SQLite database in `<repo>/.graph-indexer/` (git-ignored by
  `init`, mode 0700; a `.graph-indexer` that is a symbolic link is refused, symbolic links inside it
  are removed before anything is written there, and an index committed to the repository, in any
  letter case, is not opened). It contains excerpts of your source code — treat it with the same sensitivity as the
  repository itself and do not commit or share it. Deleting the directory is always safe; it is
  rebuilt on the next run.

## Runtime

graph-indexer runs in the Node.js the user installs. It requires a release that includes the
November 2026 Node.js security fixes (22.23.5+, 24.22.3+ or 26.13.1+; CVE-2026-123864,
CVE-2026-126051 and others), which include October's (CVE-2026-111497).
Keep Node.js updated to the latest patch release of a supported line.

## Operational guidance

- Run the server only on repositories you trust and intend to index.
- Keep secrets out of indexed source files (graph-indexer indexes what git tracks or what a
  `.gitignore`-aware walk finds; ignored paths, `node_modules`, build output and dot-directories
  are skipped).

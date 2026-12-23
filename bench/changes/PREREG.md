# Final test of the radical phase: what does graph-indexer do to a change? (preregistration)

Second version, 2026-12-22 05:40, before any session on these repositories and before anybody read their code. The first one
(`PREREG-v1-unused.md`, not published, 02:14 the same night) was never run; what changed and why is at the end. Whatever changes after the first session is
listed there too, with its reason, and may not depend on a result.

("3.3.0" here is the internal build `8fddc62`. It was never published: the 3.3.0 on npm has none of its hooks. Note added on 2026-12-23.)

## Question

When Claude Code (Haiku 5.5) makes a change in a repository the model has never seen, is the change more complete with graph-indexer,
and at least as right? And did the redesign change that, against graph-indexer 3.3.0?

## Arms

| arm | sessions per task | what it has |
|---|---|---|
| `cc` | 2 | Claude Code 2.1.354 as it ships. Its two sessions are also the control: compared with each other they show the noise |
| `gi33` | 1 | graph-indexer 3.3.0 (commit 8fddc62) as its `init --agents claude --hooks --local` and `index` leave it |
| `new` | 1 | the new build, frozen before the first session, as its own `init --agents claude --hooks --local` and `index` leave it (the same commands) |

Frozen (sha1 over the sha1 of each file): `new` = `gi/c10` 6e7df3066be462458c78c889c70b4701306ea818; `gi33` = `ext/gi-8fddc62` 33ce84a2a5c2c4b9434b4bc38b8aabd901dce07e; the runner, the readings, the
analysis and the 84 tasks 0e6173717410719c36665f7223fa80e4d2a19796. The development tree may go on changing; these copies do not.

## Repositories (14)

Public, created on or after 2026-08-05 (the model's knowledge ends in June 2026), chosen by `pickrepos.py` from GitHub's
search on 2026-12-22 (300 stars or more, no forks, not archived), walking each language's list by stars and keeping the
first that meet: at most 80 MB, a standard open licence, pushed in December 2026, 300 to 6,000 commits, not used in the
development of graph-indexer, and not about a subject the model may refuse (words fixed in the script). TypeScript 4, Python 3, Go 2,
Rust 2, Java 1, Kotlin 1, Swift 1. The walk with the reason for each rejection is in the lab’s records. Until the last session is over only file names,
manifests and counts are looked at.

## Tasks (6 per repository, 84)

Drawn at random (`pick.py`, seed 20261222) among the commits since 2026-10-15 that are not merges nor housekeeping by their
subject, modify 1 to 5 existing source files and change 8 to 200 lines of source. Whether the commit also changed tests, documents
or data plays no part in the draw (of the 84 drawn, 44 changed tests and 34 documents or data). The request is written by Haiku 5.5 from the commit's message and the diff of its source
and tests, as the person who wanted the change would have typed it, with every visible text and decision a developer could not guess
and no file, function or place named (`requests_.py`). The writer is not shown the documents or data files the commit changed
and hears of them only if the message does. Where the commit's tests can be run, the names those tests call and nothing
else gives are added (`fair.py`).

## Session

`claude -p`, Haiku 5.5, in a checkout that holds the history up to the commit's parent and nothing later; no remote. The repository's own instructions
(CLAUDE.md, AGENTS.md, .claude/rules) stay, in every arm; what could run a program outside the sandbox (settings with hooks, MCP servers,
skills, agents, commands) is taken out, in every arm. What an arm installs is committed before the session starts; if its installer fails,
the session goes on with what it left. Bash inside Claude Code's sandbox without network. Dependencies are installed beforehand where the package manager
can do it without running scripts, the same for every arm (`envs.sh`, `pyenv.py`; one Rust repository of 997 crates is left without them: its build does not fit
on the disk). At most $0.35 and 15 minutes a session. The prompt is the request and "Make this change in this repository. Nobody can answer questions while you work: decide what is left
open and finish it." The sessions of a task run together, in an order drawn per task (`run2.py`).

## Measures

A file counts as covered when the session's change touches it. Lock files, pictures and fonts never count.

- **P1, whole change**: the session's change covers every existing file the real commit modified, and has tests if the commit had. All tasks.
- **P2, blind reading, complete**: Haiku 5.5 is given the request, the merged change and two changes without knowing which arm made
  which, in both orders, and says which one leaves a maintainer less to ask for, or neither (`judge.py`; first sessions). Balance from -1 to +1.
- **P3, blind reading, correct**: the same, for which one is more right in what it does.
- Secondary: tests touched where the commit touched them; share of the documents and data files of the commit covered; share of its source files covered; share of the
  files the session touched that the commit touched too (tests count as right); documents and data files touched that the commit did not; sessions that change nothing; hidden tests of the commit passed, where
  they can be run (tests that need a choice the request does not state are left out before any session, by `fair.py`), and tests that passed before and fail after.
- Cost (US dollars at list price; and at the price without the step above 100,000 tokens), turns, wall clock (indicative: the Mac is shared).
- Check of the reader: a stronger model (Opus 5.5, with the code before the change at hand) reads 28 of the pairs `cc`/`new`, two per repository drawn at random, blind.

## Analysis

`report.py` (with `analyze.py` and `judge.py`), written before the first session. Each arm's value for a task is the mean of its sessions. Paired by task: difference of means, 95 % bootstrap interval
over tasks (10,000), sign-flip permutation test; the interval is also given resampling whole repositories. Main comparison `new` against `cc`, Holm over P1, P2 and P3. Secondary comparisons: `gi33` against `cc`, `new` against `gi33`, and
`cc`'s first session against its second as the measure of noise. No task, repository or measure is dropped after results are seen. A session that fails before its first turn is run once more; a refusal or a
session that changes nothing counts as it is.

**The improvement counts as shown** if P1 and P2 are better with p < .05 after Holm and their intervals over repositories do not reach zero, and P3 is not worse: its
interval over tasks is not all below zero and its lower end is above -0.25. Whatever comes out is reported, losses included.

What development says to expect (50 tasks of 7 other repositories, the build before its last corrections, installed whole, against plain): P1 .34 -> .50, P2 +.28, P3 +.01, cost x1.57 (x1.22 without the price step). The full install of 3.3.0 with a first version of the review, on 24 tasks: P3 -.42.

## Budget

Within the $50 approved for the phase, $26.4 of them spent. No session starts after $45.5, so that the readings fit; the tasks run one of each repository at a time, so
if it comes to that, the ones left out are the last drawn of every repository, and nothing else decides it.

## Changes from the first version, all before any session

- P1 left tests apart. A development round showed a build that made the agents write fewer tests while its "complete change" went up: tests are part of a change, and now count.
- The blind reading becomes a main measure: it was what caught that, and a stronger model with the code at hand agreed with it (never the opposite on what is correct, 2 of 24 on complete).
- The repositories' own instructions stay. Taking them out made plain Claude Code weaker than it is in use: they often say themselves to update documents.
- 84 tasks instead of 112 and one session of `new` instead of two, for money.
- "Nobody can answer questions": some repositories' instructions ask for the owner's approval of designs, and sessions stopped to ask.

## Changes after the first session

- 08:04, the last session started before $45.5: 82 of the 84 tasks have their four sessions. The two left out by the money are the last ones drawn of two repositories (motty, sculta), by the rule above.
- `blind.py` draws its 28 pairs among those 82 (as written it would have stopped at a task that was not run). Changed before drawing.
- The blind readings were made in the order registered (`new` against `cc`, `gi33` against `cc`, `new` against `gi33`); the money ends before the reading of `cc` against itself, so its noise is only told by the coverage measures.
- After the results were written: git quotes names with letters outside ASCII, and `analyze.py` took a document so named for code. It now reads the name. One figure changes: documents and data files touched that the commit had not, 0.585 to 0.598 a session of `new`.

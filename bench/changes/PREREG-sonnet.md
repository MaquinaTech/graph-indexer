# Does the review help a larger model, and does the index add anything to it? (preregistration)

Written on 2026-12-22, before any session on these repositories and before anybody read their code. What changes after the first session is listed at the
end with its reason, and may not depend on a result. The test before this one: [PREREG.md](PREREG.md).

## Questions

1. Does the review that graph-indexer asks for at the end of a change help Claude Code with Sonnet 5.6, as it did with Haiku 5.5?
2. Does what the index and the history know of the repository add anything to a fixed reminder that knows nothing of it?

## Arms

| arm | what it is |
|---|---|
| `cc` | Claude Code 2.1.354 as it ships |
| `generic` | the `cc` session gone on with from where it ended, with a fixed reminder: go over the request, and over what goes with the change (tests, documents, translations, changelogs, configuration) |
| `review` | the same session gone on with what graph-indexer's hook says at its end (commit fe59c03): it names what usually changes along with what changed, the tests, and the documents that describe it; in a repository with a hundred commits or more it leaves most of the general list out |
| `wide` | the same, with the whole general list and then what the hook names. Where the hook names nothing, the words are those of `generic`, and the session is the same one |
| `new` | a session of its own with graph-indexer as its own `init --agents claude --local --no-demo --hooks` and `index` leave it |

`generic`, `review` and `wide` start from the same finished session, on the same files, so whatever differs between them comes from the words. The words reach the model in the message Claude Code
writes for a hook at the end; the prompt cache stays. Where a notice says nothing (nothing changed, or the session ends by asking), the arm is `cc` as it is. Two arms with the same words are one session.

Build: `gi/fe59c03`, sha1 over the sha1 of each file 70c22ffc2eab571920f3e6bda4889517fdc841b0.

## Repositories (17)

From the same 480 candidates as the last test (GitHub's search of 2026-12-22: 300 stars or more, created on or after 2026-08-05, no forks, not archived), walking each language's list by stars and keeping the first
that meet: not used before by graph-indexer's development or tests, nor a copy by its name of one that was; 80 MB at most; a standard licence; pushed in December 2026; 300 to 6,000 commits; no subject a model may refuse
(`pick_repos.py`); at least 6 commits to draw from. TypeScript 5, Python 4, Go 2, Rust 2, JavaScript, Java, Kotlin and Swift 1 each: KKKKhazix/agent-autoloop, anmolkapil/plexo, AhmadHassan-BTed/Jantt, INK-Q/agy-fast,
ZiChuanLan/freebie-radar, yi1108/printfilm, ChiefGyk3D/Clouds-Against-Humanity, scenario-labs/skills, pierridotite/mobile-agent-testers, xmwengxing/CFPilot, HelixDB/helix-foundry, Koimsurai/Arke, storytold/gridcraft,
InukaAsith/TwinDesk, Leviidev/Husk, rushiranpise/Shizuku-Next, Saffsanity/sill.

## Tasks (50)

Three per repository (two of the last one), drawn at random (`draw.py`, seed 20261223) among the commits since 2026-11-01, after what the model knows (October 2026), that are not merges nor housekeeping by their subject, modify 1 to 5
existing source files and change 8 to 200 lines of source. Whether the commit also changed tests, documents or data plays no part in the draw: 33 changed tests, 13 documents or data. The request is written by Haiku 5.5 from the message
and the diff of source and tests, without files or places named, and without being shown the documents (`write_requests.py`). `tasks/sonnet.json`, sha1 1568f9467cd59ad96c99b6b55839387671b294ff.

## Session

`claude -p`, Sonnet 5.6 (`claude-sonnet-5-6`) at medium effort, which is what Claude Code uses with it when nothing is said. As in the last test: history up to the parent commit and nothing later; the repository's own instructions stay and what
could run a program outside the sandbox goes, in every arm; Bash in Claude Code's sandbox without network; "Make this change in this repository. Nobody can answer questions while you work: decide what is left open and finish it."
What differs from it: the checkouts are outside the home directory, so that no CLAUDE.md of the owner of the Mac is read; no budget is shown to the model (a watchdog stops a session at $2.5 or 25 minutes); the prompt cache lasts five minutes.
Dependencies (`envs.sh`): those of the lock files of eleven repositories (agent-autoloop, plexo, Jantt, agy-fast, freebie-radar, printfilm, Clouds-Against-Humanity, skills, CFPilot, helix-foundry, TwinDesk), from the official registries, without running installation
scripts, as they are at the newest commit; Go's modules also as each task's parent commit has them. They are linked into every checkout alike. Two need none (mobile-agent-testers, sill) and four go without: Arke and gridcraft, whose build does not fit on the disk, Husk and Shizuku-Next, which need Android's
tools. Tests that need a database, a browser or Electron do not run in any arm.

## Measures

- **Main: net of what a notice did** (`weigh.py`). Opus 5.6 is given the request, the merged change, the change of `cc` and what each notice did on top, unnamed and in random order. It lists what a maintainer would still ask for in the
  change of `cc` (2 if the merge would wait for it, 1 if not), which of those things each one settles, and what each one did that would have to be corrected or taken out, weighed the same way. The net is what it settles less its faults; `cc` has 0. Two readings per
  task, each in its own order; their mean.
- `new` against `cc`, two sessions apart: the blind reading of the last test (`judge.py`: which one leaves less to ask for, which one is more right), by Opus 5.6 in one order drawn per task, and by Haiku 5.5 in both, to compare with that test.
- Secondary: the coverage measures of the last test (`analyze.py`); files of the commit that `cc` lacked and each notice added, and files the commit did not have; cost at list price, turns and time that each arm adds.
- No hidden tests this time: in the last test only 20 of 82 tasks had ones that could be run and answered from the request.

## Analysis (`report.py sonnet tasks/sonnet.json --pairs cc:generic,cc:review,cc:wide,generic:review,generic:wide --forks generic,review,wide`, and `--pairs cc:new`)

Paired by task; 95 % bootstrap intervals over tasks, given over whole repositories too; sign-flip tests. No task, repository or measure is dropped after results are seen.

1. **The review helps Sonnet** if the interval of the net of `review` is above zero. The same is told of `generic` and `wide`.
2. **The index adds something** if the net of `review` or of `wide` is better than that of `generic`: interval of the difference above zero and p below .05 after Holm over the two. If both intervals end below +0.25 (one small thing more settled every four tasks) it
   adds nothing worth its cost. Anything else is not decided, and is said so.

Told apart, without a verdict of their own: the tasks where the index names something and those where it names nothing; and a mixture, `review` where it names something and `generic` where it does not.

What can be seen: in the pilot the difference between two notices had a standard deviation of about 1.3 of weight a task, so with 50 tasks only differences of about 0.35 or more will show. A smaller one, real or not, will end as not decided.

## Order and money

$80 in all, approved by the owner; $7.54 were spent before the first session (pilot, trials of the bench and of the readers, requests). First `cc` with its three notices, one task of each repository at a time; then `new`, in the same order; then the readings.
No session starts once $64 are spent, so that the readings fit: what the money leaves out are `new` sessions of the last drawn tasks, and nothing else decides it. Sessions wait while the account has used 80 % of a window of its plan. A session cut
by the service or by the plan is not a result and is run again; one cut by the watchdog, a refusal or one that changes nothing counts as it is.

## Checks

Ten readings drawn at random (seed 10) are checked against the code: whether what they say is missing and what they call a fault is so. Transcripts are searched for looks at anything outside the checkout.

## What was known before

The pilot: three tasks of the last test's repositories, Sonnet 5.6, without dependencies (`wide` did not exist yet). Net of `generic` +1.00, of `review` -0.17; the two readings agreed in all three. That is why `wide` is here: the last version of the hook said less than the generic reminder in a
repository whose history it knows, and a loss of `review` alone would not tell whether the index or the shortened words are to blame. Cost a task: `cc` $0.61, and on top `generic` $0.14 and `review` $0.09; `new` $0.57 (with the hour-long cache).

## Changes after the first session

- 2026-12-22 16:30, after 14 tasks, seeing costs only and no change nor reading. One task was void and is run again whole (helix-foundry 5df8ffa). Its `cc` session had edited AGENTS.md, which has 518 KB in that repository, and Claude Code, when a finished session is gone on with, reads again the
  whole of an AGENTS.md or CLAUDE.md that the session had edited: the conversation went past its limit and was summarised before the notice was acted on, at ten times the usual cost. A session that never ended does not read it again (a trial on a toy project: 162 tokens written after a hook in a live
  session, 16,425 when it was gone on with). From now on, where the `cc` session edited such a file, what goes on from it has `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`: what the file said at the start is in the conversation already, and nothing is read twice (163 tokens in the same trial). None of the other 13 tasks was
  touched by this: their `cc` sessions edited no such file.
- 2026-12-22 18:31, with the 50 `cc` and their notices done, 17 `new`, and no reading yet: only costs, times, numbers of files and technical flags had been looked at. The owner gave $100 of API credit, valid for 24 hours, to pay for this test in place of the plan. With it:
  1. The sample grows from 50 tasks to 102: the rest of those already drawn, six per repository, with `cc` and its three notices. With 50 tasks only differences of about 0.35 would show; with 102, of about 0.25. The analysis is the one above, over the 102; the first 50 are told apart too. `tasks/more.json`,
     sha1 342fe5c35b842ccf888ea70bc18c021b8290b0ce; the requests written in the same way.
  2. `new` runs on the whole of the first 50, and goes on over the others in the drawn order until $70 of the credit are spent. The readings come after.
  3. The $80 are no longer the limit: $59.00 went on the plan and nothing more does; no more than $97 of the credit are spent.
  4. With a key a session has the same model, effort and version, and lacks the tool and the skill that schedule agents in the cloud (646 tokens). In 33 of the first 50 tasks `cc` was with the plan and `new` with the key; the notices of a task and its `cc` are always with the same one.
- 2026-12-22 22:19, with every session done (102 `cc` with their notices, 69 `new`: the first 50 and 19 more) and no reading yet: only costs, times, numbers of files and technical flags had been looked at.
  1. In five tasks the `cc` session was stopped by the clock (agent-autoloop 05ea262, 0599cf4, 2c5c621 and c53448c, sill 98558d2). In the three looked at, Claude had started the project's whole test suite in the background and ended its turn to wait for it, and the suite did not end in the 25 minutes.
     No notice was sent, so all four arms are the same change and count 0, as written above. The figures without these five are told apart.
  2. The readings go in this order: `weigh.py` with its two readings a task; Haiku's of `cc` and `new` in both orders; Opus's of `cc` and `new` in one. If the $97 are reached, what is left out is the last of these, for the last drawn tasks.

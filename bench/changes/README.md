# What graph-indexer does to a change

Does an agent's change come out more complete with graph-indexer, and at least as right? Each task is a real commit of a
repository younger than the model's knowledge: the agent gets a request written from it and the repository as it was
before, and its change is set against the one the maintainers merged.

Two tests so far, each with its protocol fixed before the first session and what changed later at its end:

| test | question | protocol | rows |
|---|---|---|---|
| Haiku 5.5, 82 tasks | does the review at the end help, against Claude Code alone and against an internal build of 3.3 (`8fddc62`, never published)? | [PREREG.md](PREREG.md) | [results/2026-12-22](results/2026-12-22) |
| Sonnet 5.6, 102 tasks | does it help a larger model, and does the index add anything to a fixed reminder? | [PREREG-sonnet.md](PREREG-sonnet.md) | [results/2026-12-22-sonnet](results/2026-12-22-sonnet) |

The rows are the tasks (repository, commit, request), one line per session, the blind readings with their reasons, and the report they give. The
sessions' patches and transcripts are not published: they hold other projects' code. What the results say is in
docs/AGENTIC-BENCHMARK.md: [Haiku 5.5](../../docs/AGENTIC-BENCHMARK.md#the-review-at-the-end-of-a-change-final-2026-12-22-82-tasks-328-sessions),
[Sonnet 5.6](../../docs/AGENTIC-BENCHMARK.md#the-review-on-a-larger-model-against-a-fixed-reminder-2026-12-22-102-tasks-400-sessions).

| script | what it does |
|---|---|
| `pick_repos.py` | walks GitHub's search and keeps the repositories that meet the rule |
| `envs.sh`, `pyenv.py` | their dependencies, from lock files, running nobody's scripts |
| `draw.py` | draws commits at random within the filters |
| `write_requests.py` | the request behind a commit, by a model that is not shown its documents |
| `validate.py`, `fair.py`, `testrun.py` | which of a commit's tests can be run, tell the change apart, and can be passed from the request |
| `run.py` | the sessions: one checkout each, history up to the parent commit, no network, arms in random order. An arm can also go on from where the plain session ended, so that several notices are tried on the same change |
| `generic_stop.mjs` | the fixed reminder that knows nothing of the repository, to compare with. Since the second test it is what graph-indexer says |
| `judge.py`, `blind.py` | the blind reading of two changes, and the sample for a stronger reader |
| `weigh.py` | the blind reading of what each notice did on top of the same change: what was missing, what it settled, what it spoiled |
| `grade.py`, `analyze.py`, `report.py` | hidden tests, coverage and the registered analysis |

Everything lives under `$GI_CHANGES_WORK` (default `~/.gi-agentic/changes`): clones in `repos/`, tasks in `tasks/`, sessions in `out/`. The checkouts are made
under `$GI_CHANGES_RUNS` (default `/Users/Shared/work`), outside the home directory, so that no session reads the CLAUDE.md of whoever runs the test;
`$GI_CHANGES_MODEL` is the model of the sessions and `$GI_CHANGES_CAP` the money, at list price, that nothing goes past. Both reports can be made again from the
published rows:

```bash
export GI_CHANGES_WORK=$(mktemp -d) && mkdir -p $GI_CHANGES_WORK/tasks $GI_CHANGES_WORK/out
cp bench/changes/results/2026-12-22/tasks.json $GI_CHANGES_WORK/tasks/final.json
cp -R bench/changes/results/2026-12-22 $GI_CHANGES_WORK/out/final
python3 bench/changes/report.py

cp bench/changes/results/2026-12-22-sonnet/tasks.json $GI_CHANGES_WORK/tasks/sonnet.json
cp -R bench/changes/results/2026-12-22-sonnet $GI_CHANGES_WORK/out/sonnet
python3 bench/changes/report.py sonnet $GI_CHANGES_WORK/tasks/sonnet.json --pairs cc:generic,cc:review,cc:wide,generic:review,generic:wide --forks generic,review,wide
python3 bench/changes/report.py sonnet $GI_CHANGES_WORK/tasks/sonnet.json --pairs cc:new
```

macOS only as it is (`sandbox-exec`, APFS clones). The scripts are the ones that ran, laid out by a formatter, with the paths made general. `report.py` takes from the rows whether a notice changed anything, since the patches are
not published. `checked.json` is the check of ten readings against the code.

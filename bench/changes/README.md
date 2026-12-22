# What graph-indexer does to a change

Does an agent's change come out more complete with graph-indexer, and at least as right? Each task is a real commit of a
repository younger than the model's knowledge: the agent gets a request written from it and the repository as it was
before, and its change is set against the one the maintainers merged.

- **Protocol**: [PREREG.md](PREREG.md), fixed before the first session; what changed later is at its end.
- **Results**: [results/2026-12-22](results/2026-12-22): the tasks (repository, commit, request), one row per session, the blind
  readings with their reasons, the hidden tests, and the report they give. The sessions' patches and transcripts are not
  published: they hold other projects' code.
- **What it says**: [docs/AGENTIC-BENCHMARK.md](../../docs/AGENTIC-BENCHMARK.md#the-review-at-the-end-of-a-change-final-2026-12-22-82-tasks-328-sessions).

| script | what it does |
|---|---|
| `pick_repos.py` | walks GitHub's search and keeps the repositories that meet the rule |
| `envs.sh`, `pyenv.py` | their dependencies, from lock files, running nobody's scripts |
| `draw.py` | draws commits at random within the filters |
| `write_requests.py` | the request behind a commit, by a model that is not shown its documents |
| `validate.py`, `fair.py`, `testrun.py` | which of a commit's tests can be run, tell the change apart, and can be passed from the request |
| `run.py` | the sessions: one checkout each, history up to the parent commit, no network, arms in random order |
| `judge.py`, `blind.py` | the blind reading, and the sample for a stronger reader |
| `grade.py`, `analyze.py`, `report.py` | hidden tests, coverage and the registered analysis |

Everything lives under `$GI_CHANGES_WORK` (default `~/.gi-agentic/changes`): clones in `repos/`, tasks in `tasks/`, sessions in `out/`.
The report can be made again from the published rows:

```bash
export GI_CHANGES_WORK=$(mktemp -d) && mkdir -p $GI_CHANGES_WORK/tasks $GI_CHANGES_WORK/out
cp bench/changes/results/2026-12-22/tasks.json $GI_CHANGES_WORK/tasks/final.json
cp -R bench/changes/results/2026-12-22 $GI_CHANGES_WORK/out/final
python3 bench/changes/report.py
```

macOS only as it is (`sandbox-exec`, APFS clones). The scripts are the ones that ran, laid out by a formatter, with the paths made general.

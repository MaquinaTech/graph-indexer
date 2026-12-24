#!/usr/bin/env python3
"""pick.py REPO --out F [--n 10] [--seed 1] [...]: commits that change several existing source files, drawn at random within the filters (no look at their content)."""

import argparse, json, os, random, re, subprocess

ap = argparse.ArgumentParser()
ap.add_argument("repo")
ap.add_argument("--out", required=True)
ap.add_argument("--n", type=int, default=10)
ap.add_argument("--seed", type=int, default=1)
ap.add_argument("--min-src", type=int, default=2)
ap.add_argument("--max-src", type=int, default=8)
ap.add_argument("--min-lines", type=int, default=20)
ap.add_argument("--max-lines", type=int, default=400)
ap.add_argument("--since", default="2026-10-01")
ap.add_argument("--need-test", action="store_true")
ap.add_argument("--need-other", action="store_true")
a = ap.parse_args()
ANYSRC = re.compile(r"\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|cs|rb|php|c|cc|cpp|h|m|vue|svelte|sql|css|scss)$")
TEST = re.compile(
    r"(^|/)(tests?|__tests__|spec|e2e|testdata|fixtures?|__snapshots__|testutil)(/|$)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|/)test_[^/]*\.py$|_test\.py$|(^|/)conftest\.py$"
)
HOUSE = re.compile(
    r"^(chore|docs?|release|ci|build|style|bump|merge|revert|test|tests)\b|^(release|bump|version)|\bchangelog\b", re.I
)


def git(*x):
    return subprocess.run(["git", "-C", a.repo, *x], capture_output=True, text=True, errors="replace").stdout


c = []
for line in (
    git("log", "--no-merges", "--format=%H%x02%P%x02%ad%x02%s", "--date=iso-strict", "--since", a.since)
    .strip()
    .split("\n")
):
    sha, par, date, subj = line.split("\x02")
    if not par or " " in par or HOUSE.search(subj):
        continue
    ns = [
        l.split("\t")
        for l in git("diff-tree", "--no-commit-id", "-r", "-M", "--name-status", sha).strip().split("\n")
        if l
    ]
    num = {
        l.split("\t")[-1]: l.split("\t")[:2]
        for l in git("diff-tree", "--no-commit-id", "-r", "--numstat", sha).strip().split("\n")
        if l
    }
    src = [x for x in ns if ANYSRC.search(x[-1]) and not TEST.search(x[-1])]
    tst = [x for x in ns if TEST.search(x[-1])]
    mod = [x[-1] for x in src if x[0] == "M"]
    lines = sum(int(n) for x in src for n in num.get(x[-1], ["0", "0"]) if n.isdigit())
    if (
        len(mod) < a.min_src
        or len(src) > a.max_src
        or not (a.min_lines <= lines <= a.max_lines)
        or (a.need_test and not tst)
    ):
        continue
    othM = [
        x[-1]
        for x in ns
        if x[0] == "M"
        and x not in src
        and x not in tst
        and re.search(r"\.(md|mdx|json|ya?ml|toml|po|tsv|csv|strings|xcstrings|txt)$", x[-1])
        and not re.search(r"lock", x[-1])
    ]
    if a.need_other and not othM:
        continue
    c.append(
        dict(
            sha=sha,
            parent=par,
            date=date,
            subject=subj,
            body=git("log", "-1", "--format=%b", sha).strip(),
            src=[x[-1] for x in src],
            status=[x[0] for x in src],
            mod=mod,
            tests=[x[-1] for x in tst],
            other=[x[-1] for x in ns if x not in src and x not in tst],
            otherM=othM,
            lines=lines,
        )
    )
random.Random(a.seed).shuffle(c)
name = os.path.basename(a.repo.rstrip("/"))
pick = c[: a.n]
for i, t in enumerate(pick):
    t["id"] = f"{name}-{t['sha'][:7]}"
    t["repo"] = os.path.abspath(a.repo)
json.dump(pick, open(a.out, "w"), indent=1, ensure_ascii=False)
print(name, "eligible", len(c), "picked", len(pick))
for t in pick:
    print(" ", t["id"], len(t["src"]), "src", t["lines"], "lines", len(t["tests"]), "tests |", t["subject"][:90])

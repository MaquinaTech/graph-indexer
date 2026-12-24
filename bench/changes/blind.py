#!/usr/bin/env python3
"""blind.py : 28 pairs cc/new (first sessions), two per repository drawn at random (seed 28), in four folders of seven, unnamed and in random order, for a stronger reader. The key goes to out/final/blind-key.json."""

import json, os, sys, random, collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import git, load_tasks, ROOT
from judge import cut

T = load_tasks(ROOT + "/tasks/final.json")
have = {(r["id"], r["arm"], r["rep"]) for r in map(json.loads, open(ROOT + "/out/final/runs.jsonl"))}
rnd = random.Random(28)
by = collections.defaultdict(list)
for t in T:
    if (t["id"], "cc", 1) in have and (t["id"], "new", 1) in have:
        by[t["repo"]].append(t)
pick = [t for r in sorted(by) for t in rnd.sample(sorted(by[r], key=lambda t: t["id"]), 2)]
rnd.shuffle(pick)
key = {}
for n, t in enumerate(pick):
    assert (t["id"], "cc", 1) in have and (t["id"], "new", 1) in have, t["id"]
    f = f"{n//7+1}/{n%7+1}"
    d = f"{ROOT}/blind/final/{f}"
    os.makedirs(d, exist_ok=True)
    arms = ["cc", "new"]
    rnd.shuffle(arms)
    key[f] = dict(id=t["id"], A=arms[0], B=arms[1])
    open(d + "/request.md", "w").write(
        t["request"]
        + (("\n\nNames other code will rely on:\n" + "\n".join("- " + x for x in t["names"])) if t.get("names") else "")
        + "\n"
    )
    open(d + "/merged.diff", "w").write(cut(git(t["repo"], "diff", "-M", t["parent"], t["sha"]), 200000))
    for x, a in zip("AB", arms):
        open(f"{d}/{x}.diff", "w").write(
            cut(open(f"{ROOT}/out/final/patches/{t['id']}__{a}__r1.diff", errors="replace").read(), 200000)
        )
    open(d + "/where.txt", "w").write(f"clone: {t['repo']}\ncommit before the change: {t['parent']}\n")
json.dump(key, open(ROOT + "/out/final/blind-key.json", "w"), indent=1)
print(len(key), "pairs")

#!/usr/bin/env python3
"""grade.py LABEL PICK.json,... : hidden tests of the real change run on each session's source changes (its own test edits are left out)."""

import json, sys, os, shutil, subprocess, re

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, load_tasks, git
from testrun import run_tests
from validate import tree, put_tests

TEST = re.compile(
    r"(^|/)(tests?|__tests__|spec|e2e|testdata|fixtures?|__snapshots__|testutil)(/|$)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|/)test_[^/]*\.py$|_test\.py$|(^|/)conftest\.py$"
)
L = sys.argv[1]
T = {t["id"]: t for t in load_tasks(sys.argv[2])}
G = f"{ROOT}/out/{L}/graded.jsonl"
done = set()
if os.path.exists(G):
    done = {(r["id"], r["arm"], r["rep"]) for r in map(json.loads, open(G))}
for r in map(json.loads, open(f"{ROOT}/out/{L}/runs.jsonl")):
    k = (r["id"], r["arm"], r["rep"])
    t = T.get(r["id"])
    if k in done or not t or not t.get("f2p"):
        continue
    d = tree(t, f"{r['arm']}-{r['rep']}")
    p = f"{ROOT}/out/{L}/patches/{r['id']}__{r['arm']}__r{r['rep']}.diff"
    ok = True
    if os.path.getsize(p):
        ex = [x for f in r["files"] for x in f[1:] if TEST.search(x)]
        x = subprocess.run(
            ["git", "-C", d, "apply", "--whitespace=nowarn", *[f"--exclude={e}" for e in ex], p],
            capture_output=True,
            text=True,
        )
        ok = x.returncode == 0
        if not ok:
            print("patch does not apply", k, x.stderr[:200])
    put_tests(t, d)
    s, bad = run_tests(t["repo"], d, t["tests"])
    f = [x for x in t["f2p"] if s.get(x) == "pass"]
    reg = [x for x in t["p2p"] if s.get(x) != "pass"]
    row = dict(
        id=r["id"],
        arm=r["arm"],
        rep=r["rep"],
        applied=ok,
        f2p=len(f),
        f2pOf=len(t["f2p"]),
        regress=len(reg),
        p2pOf=len(t["p2p"]),
        notLoading=[b for b in bad if b not in t.get("goldBad", [])],
        solved=ok and len(f) == len(t["f2p"]) and not reg,
        failed=[x for x in t["f2p"] if s.get(x) != "pass"][:40],
        regressed=reg[:20],
    )
    open(G, "a").write(json.dumps(row, ensure_ascii=False) + "\n")
    shutil.rmtree(d, ignore_errors=True)
    print(
        f"{r['id']} {r['arm']} r{r['rep']} solved={row['solved']} f2p {row['f2p']}/{row['f2pOf']} regress {row['regress']}/{row['p2pOf']} notLoading {row['notLoading']}",
        flush=True,
    )

#!/usr/bin/env python3
"""report.py : the registered analysis of the final test, from out/final (runs, readings, hidden tests). Prints everything; nothing is chosen here."""

import json, os, sys, random, statistics as st, collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT
import analyze

F = ROOT + "/tasks/final.json"
T, S = analyze.load("final", F)
O = ROOT + "/out/final"
R = [json.loads(l) for l in open(O + "/runs.jsonl")]
print(
    "tasks",
    len(T),
    "sessions",
    collections.Counter(r["arm"] for r in R),
    "| cut by the clock",
    collections.Counter(r["arm"] for r in R if r["killed"]),
    "| installer failed",
    collections.Counter(r["arm"] for r in R if r.get("installFailed")),
    "| over the money of a session",
    collections.Counter(r["arm"] for r in R if r["subtype"] and "budget" in r["subtype"]),
)
full = {i: v for i, v in S.items() if all(a in v for a in ("cc@1", "cc@2", "gi33", "new"))}
print("tasks with every session", len(full))
M = [
    "whole",
    "tests",
    "complete",
    "companions",
    "companionsAll",
    "source",
    "recall",
    "precision",
    "extraDocs",
    "nothing",
    "cost",
    "flat",
    "turns",
    "wall",
]
print(f"{'':14s}" + "".join(f"{a:>10s}" for a in ("cc", "cc@1", "cc@2", "gi33", "new")))
for m in M:
    print(
        f"{m:14s}"
        + "".join(
            f"{(analyze.mean(analyze.mean(x[m] for x in v[a]) for v in full.values()) or 0):10.4f}"
            for a in ("cc", "cc@1", "cc@2", "gi33", "new")
        )
    )


def readings(pair):
    J = collections.defaultdict(dict)
    for l in open(O + "/judged.jsonl"):
        r = json.loads(l)
        if r["pair"] == pair and r["id"] in T:
            J[r["id"]][r["order"]] = r
    return {i: v for i, v in J.items() if len(v) == 2}


def balance(pair, k, n=10000):
    J = readings(pair)
    X = [(os.path.basename(T[i]["repo"]), st.mean(r[k] for r in v.values())) for i, v in J.items()]
    if not X:
        return None
    x = [v for _, v in X]
    rnd = random.Random(1)
    boot = sorted(st.mean(rnd.choices(x, k=len(x))) for _ in range(n))
    by = collections.defaultdict(list)
    for r, v in X:
        by[r].append(v)
    K = list(by)
    cl = sorted(st.mean([y for q in rnd.choices(K, k=len(K)) for y in by[q]]) for _ in range(n))
    m = st.mean(x)
    p = (1 + sum(abs(st.mean(v * rnd.choice((1, -1)) for v in x)) >= abs(m) - 1e-12 for _ in range(20000))) / 20001
    return dict(
        n=len(x),
        est=m,
        lo=boot[int(0.025 * n)],
        hi=boot[int(0.975 * n)],
        clo=cl[int(0.025 * n)],
        chi=cl[int(0.975 * n)],
        p=p,
        up=sum(v > 0 for v in x),
        down=sum(v < 0 for v in x),
        same=sum(v == 0 for v in x),
        agree=sum(v[0][k] == v[1][k] for v in J.values()),
    )


P = {}
for b, a, title in (
    ("cc", "new", "MAIN: new against cc"),
    ("cc", "gi33", "3.3.0 against cc"),
    ("gi33", "new", "new against 3.3.0"),
    ("cc@1", "cc@2", "NOISE: the second session of cc against the first"),
):
    print("\n---", title)
    for m in M:
        r = analyze.paired(full, T, a, b, m, ratio=m in ("cost", "flat", "turns", "wall"))
        if not r:
            continue
        if m == "whole":
            P[(title, "whole")] = r["p"]
        print(
            f"  {m:14s} n {r['n']:3d}  {r['b']:.4f} -> {r['a']:.4f}  {'x' if r['p'] is None else ''}{r['est']:+.3f} [{r['lo']:+.3f}, {r['hi']:+.3f}] by repository [{r['clo']:+.3f}, {r['chi']:+.3f}]"
            + (f" p {r['p']:.4f}" if r["p"] else "")
        )
    pair = {"cc": "cc", "new": "new", "gi33": "gi33", "cc@1": "cc", "cc@2": "cc@2"}
    for k in ("complete", "correct"):
        r = balance(f"{pair[b]}|{pair[a]}", k)
        if r:
            P[(title, k)] = r["p"]
            print(
                f"  read blind, {k:9s} n {r['n']:3d}  {a} better {r['up']}  {b} better {r['down']}  neither {r['same']}  balance {r['est']:+.3f} [{r['lo']:+.3f}, {r['hi']:+.3f}] by repository [{r['clo']:+.3f}, {r['chi']:+.3f}] p {r['p']:.4f}  same answer in both orders {r['agree']}"
            )
main = [(k, P.get(("MAIN: new against cc", k))) for k in ("whole", "complete", "correct")]
main = sorted([x for x in main if x[1] is not None], key=lambda x: x[1])
prev = 0
print("\nHolm over P1 (whole), P2 (complete, read), P3 (correct, read):", end=" ")
for i, (k, p) in enumerate(main):
    prev = max(prev, min(1, p * (len(main) - i)))
    print(f"{k} {prev:.4f}", end="  ")
print()
if os.path.exists(O + "/graded.jsonl"):
    G = collections.defaultdict(lambda: collections.defaultdict(list))
    for l in open(O + "/graded.jsonl"):
        g = json.loads(l)
        fair = set(T[g["id"]].get("fair", []))
        if not fair:
            continue
        bad = [x for x in g["failed"] if x in fair]
        G[g["id"]][g["arm"]].append(
            dict(
                solved=float(g["applied"] and not bad and not g["regress"]),
                share=1 - len(bad) / len(fair) if g["applied"] else 0.0,
                regress=float(g["regress"] > 0),
            )
        )
    A = ("cc", "gi33", "new")
    H = {i: v for i, v in G.items() if all(a in v for a in A)}
    print("\nhidden tests of the commit, tasks where they can be run and answered:", len(H))
    for m in ("solved", "share", "regress"):
        print(
            f"  {m:8s}" + "".join(f"{a:>7s} {st.mean(st.mean(x[m] for x in v[a]) for v in H.values()):.3f}" for a in A)
        )

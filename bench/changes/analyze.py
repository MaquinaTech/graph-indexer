#!/usr/bin/env python3
"""analyze.py LABEL TASKS.json,... [--arms a,b] [--graded F] : the registered analysis. Per session: how much of the real change the session's change covers; per arm and task: the mean of its
sessions; between arms: paired by task, bootstrap 95 % interval (10,000 resamples of tasks), sign-flip permutation test, and the same resampling whole repositories.
"""

import json, sys, os, re, random, statistics as st, collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, load_tasks, plain
from kinds import NOISE, cls


def opt(n, d=None):
    return sys.argv[sys.argv.index(n) + 1] if n in sys.argv else d


def measure(r, t):
    files = [[f[0], *map(plain, f[1:])] for f in r["files"]]
    ch = {f[-1] for f in files if not NOISE.search(f[-1])}
    touched = ch | {f[1] for f in files if len(f) > 2}
    gold = [(s, plain(p)) for s, p in t["gold"] if not NOISE.search(plain(p))]
    mod = [p for s, p in gold if s == "M"]
    allg = {p for _, p in gold}
    kind = lambda k: [p for p in mod if cls(p) in k]
    rec = lambda P: sum(p in touched for p in P) / len(P) if P else None
    comp = kind(("doc", "data"))
    src = kind(("code",))
    tests = float(any(cls(p) == "test" for p in ch)) if t.get("tests") else None
    # Haiku 5.5 without its step in price above 100,000 tokens of prompt
    flat = ((r["out"] or 0) * 5 + (r.get("cw") or 0) * 2 + (r.get("cr") or 0) * 0.1 + (r.get("in") or 0)) * 1e-7 if "haiku" in r.get("model", "haiku") else None
    return dict(
        recall=rec(mod),
        complete=float(all(p in touched for p in mod)) if mod else None,
        companions=rec(comp),
        companionsAll=float(all(p in touched for p in comp)) if comp else None,
        source=rec(src),
        tests=tests,
        whole=(float(all(p in touched for p in mod) and tests != 0.0) if mod else None),
        precision=(sum(p in allg or cls(p) == "test" for p in ch) / len(ch)) if ch else None,
        extraDocs=float(sum(1 for p in ch if cls(p) in ("doc", "data") and p not in allg)),
        nothing=float(not ch),
        cost=r["cost"],
        flat=flat,
        turns=r["turns"] or 0,
        wall=r["wall"],
        api=r["api"],
        out=r["out"] or 0,
    )


def load(label, files):
    T = {t["id"]: t for t in load_tasks(files)}
    for t in T.values():
        t.setdefault(
            "gold",
            [[s, p] for s, p in zip(t["status"], t["src"])]
            + [["M", p] for p in t.get("otherM", [])]
            + [["?", p] for p in t["other"] if p not in t.get("otherM", [])]
            + [["T", p] for p in t["tests"]],
        )
    S = collections.defaultdict(lambda: collections.defaultdict(list))
    for l in open(f"{ROOT}/out/{label}/runs.jsonl"):
        r = json.loads(l)
        if r["id"] in T:
            m = measure(r, T[r["id"]])
            S[r["id"]][r["arm"]].append(m)
            S[r["id"]][f"{r['arm']}@{r['rep']}"].append(m)  # an arm, and each of its sessions
    return T, S


def mean(xs):
    xs = [x for x in xs if x is not None]
    return st.mean(xs) if xs else None


def paired(S, T, a, b, m, ratio=False, n=10000, seed=1):
    ids = [i for i in S if S[i].get(a) and S[i].get(b)]
    X = [(i, mean(x[m] for x in S[i][a]), mean(x[m] for x in S[i][b])) for i in ids]
    X = [x for x in X if x[1] is not None and x[2] is not None]
    if not X:
        return None
    rnd = random.Random(seed)
    f = (
        (lambda v: sum(x[1] for x in v) / max(1e-12, sum(x[2] for x in v)))
        if ratio
        else (lambda v: st.mean(x[1] - x[2] for x in v))
    )
    boot = sorted(f(rnd.choices(X, k=len(X))) for _ in range(n))
    by = collections.defaultdict(list)
    for x in X:
        by[os.path.basename(T[x[0]]["repo"])].append(x)
    K = list(by)
    cl = sorted(f([y for k in rnd.choices(K, k=len(K)) for y in by[k]]) for _ in range(n))
    est = f(X)
    if ratio:
        p = None
    else:
        d = [x[1] - x[2] for x in X]
        o = abs(st.mean(d))
        p = (1 + sum(abs(st.mean(v * rnd.choice((1, -1)) for v in d)) >= o - 1e-12 for _ in range(4000))) / 4001
    q = lambda s, x: s[min(len(s) - 1, int(x * len(s)))]
    return dict(
        n=len(X),
        a=st.mean(x[1] for x in X),
        b=st.mean(x[2] for x in X),
        est=est,
        lo=q(boot, 0.025),
        hi=q(boot, 0.975),
        clo=q(cl, 0.025),
        chi=q(cl, 0.975),
        p=p,
    )


if __name__ == "__main__":
    T, S = load(sys.argv[1], sys.argv[2])
    arms = (opt("--arms") or ",".join(sorted({a for v in S.values() for a in v if "@" not in a}))).split(",")
    both = {i: v for i, v in S.items() if all(a in v for a in arms)}
    print("tasks with every arm", len(both), "of", len(T))
    M = [
        "whole",
        "tests",
        "recall",
        "complete",
        "companions",
        "companionsAll",
        "source",
        "precision",
        "extraDocs",
        "nothing",
        "cost",
        "flat",
        "turns",
        "wall",
        "api",
    ]
    print(f"{'':16s}" + "".join(f"{a:>12s}" for a in arms))
    for m in M:
        print(
            f"{m:16s}" + "".join(f"{(mean(mean(x[m] for x in v[a]) for v in both.values()) or 0):12.4f}" for a in arms)
        )
    base = arms[0]
    for a in arms[1:]:
        print(f"--- {a} against {base}")
        for m in M:
            r = paired(both, T, a, base, m, ratio=m in ("cost", "flat", "turns", "wall", "api"))
            if r:
                print(
                    f"  {m:14s} n {r['n']:3d}  {r['b']:.4f} -> {r['a']:.4f}  {'x' if r['p'] is None else ''}{r['est']:+.3f} [{r['lo']:+.3f}, {r['hi']:+.3f}] by repository [{r['clo']:+.3f}, {r['chi']:+.3f}]"
                    + (f" p {r['p']:.4f}" if r["p"] else "")
                )

#!/usr/bin/env python3
"""report.py [LABEL TASKS.json,...] [--pairs a:b,...] [--main a:b] [--forks a,b,c] : the registered analysis of a test, from out/LABEL (runs, readings, hidden tests). Prints everything; nothing is
chosen here. --forks: the arms that go on from where a `cc` session ended, the control first (weigh.py). A pair is what the second arm does against the first; `ARM@2`, that arm's second session. Only the tasks with a session of every arm named count. The defaults are the test of
2026-12-22 (label `final`).
"""

import json, os, sys, random, statistics as st, collections

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, SMALL, plain
from kinds import NOISE, cls
import analyze, weigh
from analyze import opt

GIVEN = len(sys.argv) > 1 and not sys.argv[1].startswith("--")
L, F = (sys.argv[1], sys.argv[2]) if GIVEN else ("final", ROOT + "/tasks/final.json")
PAIRS = [tuple(p.split(":")) for p in opt("--pairs", "cc:new,cc:gi33,gi33:new,cc@1:cc@2").split(",")]
MAIN = tuple(opt("--main", "cc:new").split(":"))
T, S = analyze.load(L, F)
O = f"{ROOT}/out/{L}"
R = [r for r in map(json.loads, open(O + "/runs.jsonl")) if r["id"] in T]
count = lambda f: dict(sorted(collections.Counter(r["arm"] for r in R if f(r)).items()))
print("tasks", len(T), "sessions", count(lambda r: True), "| cut by the clock or the money", count(lambda r: r["killed"] or "budget" in (r["subtype"] or "")), "| installer failed", count(lambda r: r.get("installFailed")))
ARMS = list(dict.fromkeys(a for p in PAIRS for a in p))
full = {i: v for i, v in S.items() if all(a in v for a in ARMS)}
print("tasks with every session", len(full), "of", len({T[i]["repo"] for i in full}), "repositories")
M = ["whole", "tests", "complete", "companions", "companionsAll", "source", "recall", "precision", "extraDocs", "nothing", "cost", "flat", "turns", "wall"]
print(f"{'':14s}" + "".join(f"{a:>10s}" for a in ARMS))
for m in M:
    print(f"{m:14s}" + "".join(f"{(analyze.mean(analyze.mean(x[m] for x in v[a]) for v in full.values()) or 0):10.4f}" for a in ARMS))


def balance(pair, k, reader, n=10000):
    J = collections.defaultdict(dict)
    for r in map(json.loads, open(O + "/judged.jsonl")) if os.path.exists(O + "/judged.jsonl") else []:
        if r["pair"] == pair and r["id"] in T and r.get("reader", SMALL) == reader:
            J[r["id"]][r["order"]] = r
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
    return dict(n=len(x), est=m, lo=boot[int(0.025 * n)], hi=boot[int(0.975 * n)], clo=cl[int(0.025 * n)], chi=cl[int(0.975 * n)], p=p, up=sum(v > 0 for v in x), down=sum(v < 0 for v in x), same=sum(v == 0 for v in x), agree="%d of %d" % (sum(v[0][k] == v[1][k] for v in J.values() if len(v) == 2), sum(len(v) == 2 for v in J.values())))


READERS = sorted({r.get("reader", SMALL) for r in map(json.loads, open(O + "/judged.jsonl"))}) if os.path.exists(O + "/judged.jsonl") else []
P = {}
for b, a in PAIRS:
    print(f"\n--- {a} against {b}" + (" (MAIN)" if (b, a) == MAIN else ""))
    for m in M:
        r = analyze.paired(full, T, a, b, m, ratio=m in ("cost", "flat", "turns", "wall"))
        if not r:
            continue
        if m == "whole":
            P[(b, a, m)] = r["p"]
        print(
            f"  {m:14s} n {r['n']:3d}  {r['b']:.4f} -> {r['a']:.4f}  {'x' if r['p'] is None else ''}{r['est']:+.3f} [{r['lo']:+.3f}, {r['hi']:+.3f}] by repository [{r['clo']:+.3f}, {r['chi']:+.3f}]"
            + (f" p {r['p']:.4f}" if r["p"] else "")
        )
    name = lambda x: x.removesuffix("@1")
    for reader in READERS:
        for k in ("complete", "correct"):
            r = balance(f"{name(b)}|{name(a)}", k, reader)
            if r:
                P[(b, a, k)] = r["p"]
                print(
                    f"  read blind by {reader.removeprefix('claude-')}, {k:9s} n {r['n']:3d}  {a} better {r['up']}  {b} better {r['down']}  neither {r['same']}  balance {r['est']:+.3f} [{r['lo']:+.3f}, {r['hi']:+.3f}] by repository [{r['clo']:+.3f}, {r['chi']:+.3f}] p {r['p']:.4f}  same answer in both orders {r['agree']}"
                )
if not GIVEN:
    main = sorted([(k, P.get((*MAIN, k))) for k in ("whole", "complete", "correct") if P.get((*MAIN, k)) is not None], key=lambda x: x[1])
    prev = 0
    print("\nHolm over P1 (whole), P2 (complete, read), P3 (correct, read):", end=" ")
    for i, (k, p) in enumerate(main):
        prev = max(prev, min(1, p * (len(main) - i)))
        print(f"{k} {prev:.4f}", end="  ")
    print()

# the arms that go on from where a `cc` session ended: what those turns alone did and used
own = collections.defaultdict(dict)
for r in R:
    if r.get("own"):
        own[r["arm"]][r["id"]] = r
if own:
    first = {r["id"]: r for r in R if r["arm"] == "cc" and r["rep"] == 1}
    seen = lambda r: {plain(x) for f in r["files"] for x in f[1:] if not NOISE.search(plain(x))}
    print("\nwhat the turns after the notice did, over the same session before it")
    for arm, by in own.items():
        by = {i: r for i, r in by.items() if i in full}
        n = collections.Counter()
        for i, r in by.items():
            gold = {plain(p): s for s, p in T[i]["gold"] if not NOISE.search(plain(p))}
            before, now = seen(first[i]), seen(r)
            n["said"] += r["said"]
            # the published rows say it themselves: the patches are not among them
            n["changed something"] += r["changed"] if "changed" in r else open(f"{O}/patches/{i}__{arm}__r1.diff", errors="replace").read() != open(f"{O}/patches/{i}__cc__r1.diff", errors="replace").read()
            for p, s in gold.items():
                if s == "M" and p not in before:
                    n["files of the commit missing before"] += 1
                    n["of them, touched after"] += p in now
                    n["of them, " + cls(p)] += p in now
            for p in now - before:
                n["other files touched after: " + cls(p)] += p not in gold
        n["with the words of another arm"] = sum("sameAs" in r for r in by.values())
        add = {k: st.mean(r["own"][k] for r in by.values()) for k in ("cost", "turns", "wall", "out")}
        print(f"  {arm}: tasks {len(by)}; " + "; ".join(f"{k} {v}" for k, v in sorted(n.items()) if v) + f"; added a task ${add['cost']:.4f}, {add['turns']:.1f} turns, {add['wall']:.0f} s, {add['out']:.0f} tokens written")

W = O + "/weighed.jsonl"
FORKS = opt("--forks").split(",") if "--forks" in sys.argv else []
if FORKS and os.path.exists(W):
    W = [r for r in map(json.loads, open(W)) if r["id"] in full]
    names = {r["id"] for r in R if r["arm"] == "review" and r.get("names")}
    for r in W:  # the review where the index names something, the control where it does not
        r["arms"]["mixed"] = r["arms"]["review" if r["id"] in names else FORKS[0]]
    print(f"\nweighed by {', '.join(sorted({r['reader'] for r in W}))}: what each notice settled of what was missing, and what it spoiled")
    X = weigh.tell(W, T, FORKS)
    print(f" where the index names something, {len(names & set(full))} tasks")
    weigh.tell(W, T, FORKS, names)
    print(" where it names nothing")
    weigh.tell(W, T, FORKS, set(T) - names)
    print(" the review where the index names something, the generic words where it does not")
    weigh.tell(W, T, [FORKS[0], "mixed"])
    again = collections.defaultdict(dict)
    for r in W:
        again[r["id"]][r["time"]] = weigh.nets([r], FORKS)[r["id"]]
    two = [v for v in again.values() if len(v) == 2]
    for a in FORKS[1:]:
        d = [[v[k][a]["net"] - v[k][FORKS[0]]["net"] for k in (1, 2)] for v in two]
        print(f"  two readings of {a} less {FORKS[0]}: the same sign in {sum((x > 0) == (y > 0) and (x < 0) == (y < 0) for x, y in d)} of {len(d)}, opposite in {sum(x * y < 0 for x, y in d)}")
    main = sorted((X[FORKS[0], a]["p"], a) for a in FORKS[1:])
    prev = 0
    for i, (p, a) in enumerate(main):
        prev = max(prev, min(1, p * (len(main) - i)))
        x = X[FORKS[0], a]
        print(f"  {a} less {FORKS[0]}: {weigh.said(x)}, after Holm over {len(main)}: {prev:.4f} -> " + ("better" if x["lo"] > 0 and prev < 0.05 else "worse" if x["hi"] < 0 and prev < 0.05 else "nothing worth it" if x["hi"] < 0.25 else "not decided"))

if os.path.exists(O + "/graded.jsonl"):
    G = collections.defaultdict(lambda: collections.defaultdict(list))
    for l in open(O + "/graded.jsonl"):
        g = json.loads(l)
        fair = set(T[g["id"]].get("fair", [])) if g["id"] in T else None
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
    A = [a for a in ARMS if "@" not in a]
    H = {i: v for i, v in G.items() if all(a in v for a in A)}
    print("\nhidden tests of the commit, tasks where they can be run and answered:", len(H))
    for m in ("solved", "share", "regress") if H else ():
        print(f"  {m:8s}" + "".join(f"{a:>7s} {st.mean(st.mean(x[m] for x in v[a]) for v in H.values()):.3f}" for a in A))

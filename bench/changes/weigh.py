#!/usr/bin/env python3
"""weigh.py LABEL TASKS.json,... --arms generic,review [--reader MODEL] [--times 2] [--par 6] : what each arm did from where the same `cc` session ended.
A model is given the request, what the repository's own people merged for it, the change of the `cc` session and what each arm did on top of it, unnamed and in random order. It says what a
maintainer would still ask for in that change, which of those things each arm settles, and what each arm did that would have to be corrected or taken out; each thing weighs 2 if the merge
would wait for it and 1 if not. An arm's net is what it settles less its faults; an arm that did nothing has 0, and so has `cc`. Writes out/LABEL/weighed.jsonl (resumable) and prints each
arm's net and the differences between them; each task is the mean of its readings.
"""

import collections, itertools, json, os, random, statistics as st, sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, ask, git, load_tasks
from analyze import opt
from judge import cut, pieces

SYSTEM = "You are the maintainer of a repository of code, reviewing changes made to it."
P = """A developer was asked for a change in a repository and made it: THE CHANGE. Before it was handed in, the work went on from that same point in separate ways: {names}. For each one you are shown only what it did on top of THE CHANGE; the rest stayed as it was.

You also have what the repository's maintainers merged for the same request. It is a reference: other ways of doing it are as good, and it may hold things that nobody asked for.

1. `missing`: what you would ask for before merging THE CHANGE as it stands: parts of the request not done or done wrongly, bugs, and places of the repository (code, tests, documents, catalogs, configuration) that had to follow the change and did not. Only what you would really ask for, the most important first, eight things at most; an empty list if there is nothing. For each, `what` in 20 words at most, and `weight`: 2 if you would hold the merge for it, 1 if you would only mention it.
2. For each of {names}: `settles`, the numbers (from 1) of the things in `missing` that it settles in full; and `faults`, what it did that you would ask to correct or to take out: something false written in a document, a bug, a test that proves nothing, a change that does not belong here; each with `what` and `weight` as above. Doing more is not a merit in itself, and neither is doing nothing.

Answer with JSON only, in this form:
{{"missing": [{{"what": "...", "weight": 2}}], {form}}}

REQUEST
{req}

MERGED BY THE MAINTAINERS
{gold}

THE CHANGE
{change}
{more}"""


def weigh(t, texts, change, reader, seed):
    """One reading: what is missing from `change`, and for each text what it settles and spoils. Same texts are shown once; an empty one has nothing to be read."""
    show = sorted({x for x in texts.values() if pieces(x)})
    random.Random(seed).shuffle(show)
    if not show:
        return dict(missing=None, arms={a: dict(settles=[], faults=[]) for a in texts})
    tags = "ABCDEF"[: len(show)]
    p = P.format(
        names=", ".join(tags[:-1]) + " and " + tags[-1] if len(tags) > 1 else tags,
        form=", ".join(f'"{x}": {{"settles": [1], "faults": [{{"what": "...", "weight": 1}}]}}' for x in tags),
        req=t["request"],
        gold=cut(git(t["repo"], "diff", "-M", t["parent"], t["sha"]), 60000),
        change=cut(change, 60000),
        more="".join(f"\nWHAT {x} DID ON TOP OF THE CHANGE\n{cut(d, 40000)}\n" for x, d in zip(tags, show)),
    )
    for _ in range(3):
        s = ask(p, f"weigh {t['id']}", system=SYSTEM, model=reader)
        try:
            r = json.JSONDecoder().raw_decode(s[s.index("{") :])[0]
            ok = lambda f: isinstance(f["what"], str) and f["weight"] in (1, 2)
            assert all(map(ok, r["missing"])) and len(r["missing"]) <= 8
            for x in tags:
                assert all(isinstance(n, int) and 1 <= n <= len(r["missing"]) for n in r[x]["settles"]) and all(map(ok, r[x]["faults"]))
        except Exception:
            continue
        none = dict(settles=[], faults=[])
        return dict(missing=r["missing"], arms={a: r[tags[show.index(x)]] if x in show else none for a, x in texts.items()}, shown=[next(a for a in texts if texts[a] == x) for x in show])


def nets(rows, arms):
    """For each task and arm, over its readings: what it settles, its faults, the net; and what was missing."""
    by = collections.defaultdict(list)
    for r in rows:
        if all(a in r["arms"] for a in arms):
            by[r["id"]].append(r)
    out = {}
    for i, R in by.items():
        w = lambda r, a: sum(r["missing"][n - 1]["weight"] for n in set(r["arms"][a]["settles"]))
        f = lambda r, a: sum(x["weight"] for x in r["arms"][a]["faults"])
        known = [r for r in R if r["missing"] is not None]
        out[i] = {a: dict(settled=st.mean(w(r, a) for r in R), faults=st.mean(f(r, a) for r in R), net=st.mean(w(r, a) - f(r, a) for r in R)) for a in arms}
        out[i]["missing"] = st.mean(sum(x["weight"] for x in r["missing"]) for r in known) if known else None
    return out


def spread(X, n=10000):
    """Mean of values given with their repository: 95 % interval over tasks and over whole repositories, and a sign-flip test."""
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
    q = lambda s, k: s[int(k * n)]
    return dict(est=m, lo=q(boot, 0.025), hi=q(boot, 0.975), clo=q(cl, 0.025), chi=q(cl, 0.975), p=p)


said = lambda s: f"{s['est']:+.3f} [{s['lo']:+.3f}, {s['hi']:+.3f}] by repository [{s['clo']:+.3f}, {s['chi']:+.3f}] p {s['p']:.4f}"


def tell(rows, T, arms, ids=None):
    """Prints it for some tasks and returns the figures: each arm's net, and each pair's difference."""
    out = {}
    N = {i: v for i, v in nets(rows, arms).items() if i in T and (ids is None or i in ids)}
    if not N:
        print("  no readings")
        return out
    repo = lambda i: os.path.basename(T[i]["repo"])
    known = [v["missing"] for v in N.values() if v["missing"] is not None]
    print(f"  tasks {len(N)}; what a maintainer would still ask for in the change of `cc`: {st.mean(known) if known else 0:.2f} of weight a task ({sum(m > 0 for m in known)} of {len(known)} with something)")
    total = sum(known)
    for a in arms:
        c = lambda k: st.mean(v[a][k] for v in N.values())
        out[a] = spread([(repo(i), v[a]["net"]) for i, v in N.items()])
        print(f"  {a:8s} settles {c('settled'):.3f} ({100 * sum(v[a]['settled'] for v in N.values()) / max(total, 1e-9):.0f} % of what was missing), faults {c('faults'):.3f}, net {said(out[a])}")
    for a, b in itertools.combinations(arms, 2):
        D = [(repo(i), v[b]["net"] - v[a]["net"]) for i, v in N.items()]
        out[a, b] = spread(D)
        print(f"  {b} less {a}: {said(out[a, b])}; {b} better in {sum(d > 0 for _, d in D)}, {a} in {sum(d < 0 for _, d in D)}, the same in {sum(d == 0 for _, d in D)}")
    return out


if __name__ == "__main__":
    L, F = sys.argv[1], sys.argv[2]
    T = {t["id"]: t for t in load_tasks(F)}
    arms, reader, times = opt("--arms").split(","), opt("--reader", "claude-opus-5-6"), int(opt("--times", "2"))
    O = f"{ROOT}/out/{L}"
    W = f"{O}/weighed.jsonl"
    rows = [json.loads(l) for l in open(W)] if os.path.exists(W) else []
    R = {(r["id"], r["arm"]): r for r in map(json.loads, open(O + "/runs.jsonl")) if r["rep"] == 1}
    done = {(r["id"], r["time"], r["reader"]) for r in rows}
    todo = [(i, n) for n in range(1, times + 1) for i in T if all((i, a) in R for a in ("cc", *arms)) and (i, n, reader) not in done]
    diff = lambda i, a, more="": open(p, errors="replace").read() if os.path.exists(p := f"{O}/patches/{i}__{a}__r1{more}.diff") else ""

    def go(x):
        i, n = x
        r = weigh(T[i], {a: diff(i, a, ".more") for a in arms}, diff(i, "cc"), reader, f"{i} {n}")
        if r is None:
            return print("no answer that can be read:", i, n)
        row = dict(id=i, time=n, reader=reader, **r)
        rows.append(row)
        open(W, "a").write(json.dumps(row, ensure_ascii=False) + "\n")

    with ThreadPoolExecutor(int(opt("--par", "6"))) as ex:
        list(ex.map(go, todo))
    tell([r for r in rows if r["reader"] == reader], T, arms)

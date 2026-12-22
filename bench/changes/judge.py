#!/usr/bin/env python3
"""judge.py LABEL TASKS.json,... --arms cc,gi [--reader MODEL] [--once [--ids a,b]] [--par 6] : blind reading of the first session of two arms.
A model (Haiku 5.5 unless --reader says another) is given the request, what the repository's own people changed for it and the two changes, unnamed, in both orders, with the names of the
files in which they are not the same, and says which one leaves a maintainer less to ask for and which one is more correct, or neither. Two changes that are the same to the letter are not
read. --once: in one order, drawn for each task, instead of both. `ARM@2`: that arm's second session. Writes out/LABEL/judged.jsonl (resumable) and prints the balance: +1 the second arm, -1 the first, 0 neither; each task is the mean of its two orders.
"""

import json, sys, os, random, re, statistics as st, collections
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, SMALL, load_tasks, ask, git, plain
from kinds import NOISE


def opt(n, d=None):
    return sys.argv[sys.argv.index(n) + 1] if n in sys.argv else d


P = """A developer was asked for a change in a repository. Two developers, A and B, each did it on their own. Below are the request, the change that the repository's maintainers merged for the same purpose (a reference: other ways of doing it are as good), and the changes of A and B.

Compare A and B as the maintainer who has to review them. Judge only what the diffs show. Do not prefer one for being longer, or for touching more files: what is not needed is a fault.

1. `complete`: which of the two leaves you less to ask for before merging: parts of the request not done, other places of the repository that had to follow the change (code, documents, catalogs, configuration) and did not, or followed wrongly?
2. `correct`: in which of the two is what it does more right: behaviour asked for, no bugs, nothing false written in a document, nothing broken?

Answer with JSON only: {{"complete": "A" or "B" or "same", "correct": "A" or "B" or "same", "why": "one sentence"}}

REQUEST
{req}

MERGED BY THE MAINTAINERS
{gold}

CHANGE OF A
{a}

CHANGE OF B
{b}

FILES IN WHICH A AND B ARE NOT THE SAME
{where}
"""
SYSTEM = "You compare changes made to repositories of code."


def pieces(d):
    """The diff of each file, by its path, without pictures and lock files."""
    out = {}
    for x in re.split(r"(?=^diff --git )", d, flags=re.M):
        head = x.split("\n", 1)[0]
        p = plain('"b/' + head.split(' "b/')[-1]) if head.endswith('"') else head.split(" b/")[-1]
        if x.startswith("diff --git") and not NOISE.search(p) and "GIT binary patch" not in x[:600]:
            out[p.removeprefix("b/")] = x
    return out


def cut(d, n, first=()):
    """The diff without pictures and lock files, each file cut so that the whole fits; the files in `first` before the rest."""
    parts = pieces(d)
    if not parts:
        return "(nothing changed)"
    out, left = [], n
    for group in ([x for p, x in parts.items() if p in first], [x for p, x in parts.items() if p not in first]):
        each = max(1500, left // max(1, len(group)))
        for i, x in enumerate(sorted(group, key=len)):
            k = min(len(x), max(each, left // (len(group) - i)), max(0, left))
            left -= k
            out.append(
                x if k == len(x) else x[:k] + "\n[… cut …]\n" if k > 200 else x.split("\n", 1)[0] + "\n[… not shown …]\n"
            )
    return "".join(out)


def differ(a, b):
    """The files in which two changes are not the same."""
    a, b = pieces(a), pieces(b)
    return sorted(p for p in a.keys() | b.keys() if a.get(p) != b.get(p))


if __name__ == "__main__":
    L = sys.argv[1]
    T = {t["id"]: t for t in load_tasks(sys.argv[2])}
    one, two = opt("--arms").split(",")
    READER = opt("--reader", SMALL)
    orders = lambda i: (random.Random(f"{i} {one}|{two}").randrange(2),) if "--once" in sys.argv else (0, 1)
    F = f"{ROOT}/out/{L}/judged.jsonl"
    J = {}
    if os.path.exists(F):
        for r in map(json.loads, open(F)):
            J[(r["id"], r["pair"], r["order"], r.get("reader", SMALL))] = r
    have = {(r["id"], r["arm"], r["rep"]) for r in map(json.loads, open(f"{ROOT}/out/{L}/runs.jsonl"))}
    rep = lambda a: (a.partition("@")[0], int(a.partition("@")[2] or 1))
    todo = [
        (i, o)
        for i in (opt("--ids").split(",") if "--ids" in sys.argv else T)
        for o in orders(i)
        if (i, *rep(one)) in have and (i, *rep(two)) in have and (i, f"{one}|{two}", o, READER) not in J
    ]

    def go(x):
        i, o = x
        t = T[i]
        d = [
            open(f"{ROOT}/out/{L}/patches/{i}__{rep(a)[0]}__r{rep(a)[1]}.diff", errors="replace").read()
            for a in (one, two)
        ]
        where = differ(*d)
        if not where:
            r = {"complete": "same", "correct": "same", "why": "identical"}
        else:
            if o:
                d.reverse()
            p = P.format(
                req=t["request"],
                gold=cut(git(t["repo"], "diff", "-M", t["parent"], t["sha"]), 60000),
                a=cut(d[0], 60000, where),
                b=cut(d[1], 60000, where),
                where="\n".join(where),
            )
            r = None
            for _ in range(3):
                try:
                    s = ask(p, f"judge {i} {one}|{two}", system=SYSTEM, model=READER)
                    r = json.JSONDecoder().raw_decode(s[s.index("{") :])[0]
                    assert r["complete"] in ("A", "B", "same") and r["correct"] in ("A", "B", "same")
                    break
                except SystemExit:
                    raise
                except Exception:
                    r = None
            if r is None:
                return
        sign = lambda v: 0 if v == "same" else (1 if (v == "B") != bool(o) else -1)
        row = dict(
            id=i,
            pair=f"{one}|{two}",
            order=o,
            reader=READER,
            complete=sign(r["complete"]),
            correct=sign(r["correct"]),
            why=r.get("why", ""),
        )
        J[(i, row["pair"], o, READER)] = row
        open(F, "a").write(json.dumps(row, ensure_ascii=False) + "\n")

    with ThreadPoolExecutor(int(opt("--par", "6"))) as ex:
        list(ex.map(go, todo))
    by = collections.defaultdict(list)
    for (i, p, o, by_), r in J.items():
        if p == f"{one}|{two}" and i in T and by_ == READER:
            by[i].append(r)
    for k in ("complete", "correct"):
        x = [st.mean(r[k] for r in v) for v in by.values()]
        if not x:
            continue
        rnd = random.Random(1)
        boot = sorted(st.mean(rnd.choices(x, k=len(x))) for _ in range(10000))
        m = st.mean(x)
        p = (1 + sum(abs(st.mean(v * rnd.choice((1, -1)) for v in x)) >= abs(m) - 1e-12 for _ in range(4000))) / 4001
        agree = sum(v[0][k] == v[1][k] for v in by.values() if len(v) == 2)
        print(
            f"{k:9s} n {len(x)}  {two} better {sum(v>0 for v in x)}  {one} better {sum(v<0 for v in x)}  neither {sum(v==0 for v in x)}  balance {m:+.3f} [{boot[250]:+.3f}, {boot[9750]:+.3f}] p {p:.4f}  same answer in both orders {agree}"
        )

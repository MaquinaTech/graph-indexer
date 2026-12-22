#!/usr/bin/env python3
"""fair.py PICK.json : makes the hidden tests of each task answerable from its request.
Adds t['names'] (the new names the tests call, told to the agent) and t['unfair'] (tests that check a choice the request does not state: left out of the grade).
"""

import sys, json, os
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ask, git, last_json

P = """A developer will get only the REQUEST below and the repository as it was before the change, and their work will be graded with the TESTS. The developer never sees the tests.

1. `names`: every name the tests use that does not exist in the repository before the change and that the request does not give: functions, classes, parameters, options, fields, exported constants, with the file they are imported from and their signature, one line each, only what is needed to call them. Do not say how they work. Empty list if there is none.
2. `unfair`: from the list FAILING TESTS, the ones a correct implementation of the request (with those names) could still fail, because they check an exact text, value, order, internal structure or behaviour that neither the request, nor the names, nor the existing code gives. Copy the test ids exactly as listed. Empty list if there is none.

Answer with JSON only: {{"names": ["..."], "unfair": ["..."]}}

REQUEST
{req}

SOURCE CHANGE
{src}

TESTS CHANGE
{tests}

FAILING TESTS
{f2p}
"""
f = sys.argv[1]
T = json.load(open(f))


def one(t):
    if not t.get("f2p") or "names" in t:
        return
    s = git(t["repo"], "diff", "-M", t["parent"], t["sha"], "--", *t["src"])
    h = git(t["repo"], "diff", "-M", t["parent"], t["sha"], "--", *t["tests"])
    for _ in range(3):
        try:
            a = ask(
                P.format(req=t["request"], src=s[:30000], tests=h[:45000], f2p="\n".join(t["f2p"][:120])),
                "fair " + t["id"],
            )
            j = json.JSONDecoder().raw_decode(a[a.index("{") :])[0]
            assert isinstance(j, dict)
            break
        except SystemExit:
            raise
        except Exception as e:
            j = None
    if j is None:
        t["names"] = []
        t["unfair"] = t["f2p"]
        return
    t["names"] = [x for x in j.get("names", []) if isinstance(x, str)]
    u = set(j.get("unfair", []))
    t["unfair"] = [x for x in t["f2p"] if x in u]


with ThreadPoolExecutor(4) as ex:
    list(ex.map(one, T))
for t in T:
    if t.get("f2p") is not None and "names" in t:
        t["fair"] = [x for x in t["f2p"] if x not in t["unfair"]]
        print(
            t["id"],
            "f2p",
            len(t["f2p"]),
            "fair",
            len(t["fair"]),
            "| names",
            len(t["names"]),
            "|",
            " ;; ".join(t["names"])[:300],
        )
json.dump(T, open(f, "w"), indent=1, ensure_ascii=False)

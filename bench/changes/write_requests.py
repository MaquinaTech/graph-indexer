#!/usr/bin/env python3
"""requests_.py PICK.json : adds `request` to each task, what a person asking for the change would have written."""

import sys, json, os
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ask, git, load_tasks

P = """Below are the message and the diff of a change that was made to a repository. Write the request that led to it, as the person who wanted the change would have typed it to a developer who knows the repository.

Rules:
- Say WHAT should be different and WHY it matters, in terms of behaviour, not how to do it or where. Never name files, directories, functions, classes or variables of the solution, and never say how many places need to change.
- Include every decision that a developer could not work out alone from the repository: exact visible texts, limits, names of new settings, flags, fields or endpoints, edge cases that the change deliberately handles.
- Do not mention tests, commits, pull requests or that the change already exists.
- Plain English, 60 to 160 words, no headings, no lists unless the behaviour itself is a list.
Answer with the request only.

COMMIT MESSAGE
{msg}

DIFF
{diff}
"""
import re

META = re.compile(
    r"\b(I'm not going to|I am not going to|I can't|I cannot|I don't have (tools|access)|commit message|the diff|this diff|you paste|the request (asks|above))\b",
    re.I,
)
f = sys.argv[1]
T = load_tasks(f)


def one(t):
    if t.get("request"):
        return
    d = git(t["repo"], "diff", "-M", t["parent"], t["sha"], "--", *(t["src"] + t["tests"]))
    for _ in range(4):
        r = ask(P.format(msg=(t["subject"] + "\n\n" + t["body"])[:4000], diff=d[:45000]), "request " + t["id"]).strip()
        # an answer about the task instead of the request: asked for again
        if 120 <= len(r) <= 2500 and not META.search(r):
            t["request"] = r
            return
    t["request"] = ""  # left without one: the task is not used


with ThreadPoolExecutor(4) as ex:
    list(ex.map(one, T))
json.dump(T, open(f, "w"), indent=1, ensure_ascii=False)
for t in T:
    print("##", t["id"], t["subject"][:80], "\n", t["request"], "\n")

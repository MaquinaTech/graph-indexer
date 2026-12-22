#!/usr/bin/env python3
"""validate.py PICK.json : for each task, which of its hidden tests fail at the parent and pass with the change; writes t['f2p'], t['p2p'], t['load'] (test files that do not even load at the parent)."""

import json, sys, os, shutil, subprocess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, git, link_deps
from testrun import run_tests


def tree(t, name):
    d = f"{ROOT}/work/val/{t['id']}-{name}"
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(os.path.dirname(d), exist_ok=True)
    subprocess.run(["git", "clone", "-q", "--shared", "--no-checkout", t["repo"], d], check=True)
    git(d, "checkout", "-q", "--detach", t["parent"])
    link_deps(t["repo"], d)
    return d


def put_tests(t, d):
    for f in t["tests"]:
        if subprocess.run(["git", "-C", d, "cat-file", "-e", f"{t['sha']}:{f}"], capture_output=True).returncode == 0:
            git(d, "checkout", t["sha"], "--", f)
        elif os.path.exists(d + "/" + f):
            os.remove(d + "/" + f)


if __name__ == "__main__":
    for F in sys.argv[1:]:
        T = json.load(open(F))
        for t in T:
            if "f2p" in t or not t["tests"]:
                continue
            d = tree(t, "base")
            put_tests(t, d)
            b, bbad = run_tests(t["repo"], d, t["tests"])
            git(d, "checkout", "-q", "-f", "--detach", t["sha"])
            g, gbad = run_tests(t["repo"], d, t["tests"])
            t["f2p"] = sorted(k for k, v in g.items() if v == "pass" and b.get(k) != "pass")
            t["p2p"] = sorted(k for k, v in g.items() if v == "pass" and b.get(k) == "pass")
            t["load"] = bbad
            t["goldBad"] = gbad
            t["goldFail"] = sorted(k for k, v in g.items() if v == "fail")
            print(
                t["id"],
                "f2p",
                len(t["f2p"]),
                "of them ran and failed at the parent",
                sum(b.get(k) == "fail" for k in t["f2p"]),
                "p2p",
                len(t["p2p"]),
                "gold fails",
                len(t["goldFail"]),
                "not loading at the parent",
                bbad,
                "with the change",
                gbad,
                flush=True,
            )
            shutil.rmtree(d, ignore_errors=True)
            json.dump(T, open(F, "w"), indent=1, ensure_ascii=False)

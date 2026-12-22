#!/usr/bin/env python3
"""pyenv.py REPO : a virtual environment with what pyproject.toml and requirements.txt declare, wheels only (nothing of the project or its dependencies is built or run)."""

import os, re, subprocess, sys, tomllib

H = os.path.expanduser(os.environ.get("GI_CHANGES_WORK", "~/.gi-agentic/changes")) + "/repos"
r = sys.argv[1]
d = f"{H}/{r}"
v = f"{H}/venv-{r}"
want = []
if os.path.exists(d + "/pyproject.toml"):
    j = tomllib.load(open(d + "/pyproject.toml", "rb"))
    p = j.get("project", {})
    own = re.sub(r"[-_.]+", "-", p.get("name", "")).lower()
    want += p.get("dependencies", [])
    for g in p.get("optional-dependencies", {}).values():
        want += g
    for g in j.get("dependency-groups", {}).values():
        want += [x for x in g if isinstance(x, str)]
    want = [w for w in want if re.sub(r"[-_.]+", "-", re.split(r"[\s\[<>=!~;@]", w)[0]).lower() != own]
if os.path.exists(d + "/requirements.txt"):
    want += [l.strip() for l in open(d + "/requirements.txt") if l.strip() and l.strip()[0] not in "#-"]
want = sorted(set(want) | {"pytest"})
subprocess.run([sys.executable, "-m", "venv", v], check=True)
pip = [v + "/bin/pip", "install", "-q", "--only-binary", ":all:", "--disable-pip-version-check"]
r1 = subprocess.run(pip + want, capture_output=True, text=True)
if r1.returncode:  # one that has no wheel for this Mac does not leave the rest out
    bad = [w for w in want if subprocess.run(pip + [w], capture_output=True, text=True).returncode]
    print("without a wheel here:", bad)
print(
    r,
    len(want),
    "declared, in place",
    len(os.listdir(next(os.path.join(a, "site-packages") for a, b, _ in os.walk(v) if "site-packages" in b))),
)

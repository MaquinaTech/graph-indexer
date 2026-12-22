#!/usr/bin/env python3
"""pyenv.py REPO/.../FILE : a virtual environment, one per repository, with what a requirements file or a pyproject.toml declares, wheels only (nothing of the project or its dependencies is built or run)."""

import os, re, subprocess, sys, tomllib

H = os.path.realpath(os.path.expanduser(os.environ.get("GI_CHANGES_WORK", "~/.gi-agentic/changes")) + "/repos")
f = sys.argv[1]
r = f.split("/")[0]
v = f"{H}/venv-{r}"


def lines(p):
    """What a requirements file asks for, the files it includes too; without hashes: they are of other systems' wheels as well."""
    for l in open(p).read().replace("\\\n", " ").split("\n"):
        l = re.sub(r"\s--hash=\S+|\s#.*", "", l).strip()
        if m := re.match(r"-r\s*(\S+)", l):
            yield from lines(os.path.join(os.path.dirname(p), m.group(1)))
        elif l and l[0] not in "#-":
            yield l


if f.endswith(".toml"):
    j = tomllib.load(open(f"{H}/{f}", "rb"))
    p = j.get("project", {})
    own = re.sub(r"[-_.]+", "-", p.get("name", "")).lower()
    want = [*p.get("dependencies", []), *(x for g in p.get("optional-dependencies", {}).values() for x in g), *(x for g in j.get("dependency-groups", {}).values() for x in g if isinstance(x, str))]
    want = [w for w in want if re.sub(r"[-_.]+", "-", re.split(r"[\s\[<>=!~;@]", w)[0]).lower() != own]
else:
    want = list(lines(f"{H}/{f}"))
want = sorted({*want, *([] if any(re.match(r"pytest\b(?!-)", w) for w in want) else ["pytest"])})
subprocess.run([os.environ.get("PYTHON", "python3.12"), "-m", "venv", v], check=True)
pip = [v + "/bin/pip", "install", "-q", "--only-binary", ":all:", "--disable-pip-version-check"]
if subprocess.run(pip + want, capture_output=True, text=True).returncode:  # one that has no wheel for this Mac does not leave the rest out
    print("without a wheel here:", [w for w in want if subprocess.run(pip + [w], capture_output=True, text=True).returncode])
print(f, len(want), "declared, in place", len(os.listdir(next(os.path.join(a, "site-packages") for a, b, _ in os.walk(v) if "site-packages" in b))))

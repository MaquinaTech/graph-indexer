"""Shared helpers of the lab: headless Haiku calls without tools, the spending ledger, git."""

import json, os, subprocess, time, tempfile, threading

ROOT = os.path.expanduser(os.environ.get("GI_CHANGES_WORK", "~/.gi-agentic/changes"))
LEDGER = ROOT + "/spend.jsonl"
MODEL = "claude-haiku-5-5"
CAP = 50.0
_lock = threading.Lock()


def load_tasks(files):
    """The tasks of one or more files; a repository given by name is the clone prepared under repos/."""
    out = []
    for f in files.split(","):
        for t in json.load(open(f)):
            if not os.path.isabs(t["repo"]):
                t["repo"] = os.path.join(ROOT, "repos", t["repo"])
            out.append(t)
    return out


def plain(p):
    """A path as it is: git quotes the ones with letters outside ASCII ("docs/\\346\\211\\213.md")."""
    return p[1:-1].encode().decode("unicode_escape").encode("latin1").decode() if p.startswith('"') else p


def spent():
    try:
        return sum(json.loads(l)["usd"] for l in open(LEDGER) if l.strip())
    except FileNotFoundError:
        return 0.0


def charge(what, usd, **k):
    with _lock:
        with open(LEDGER, "a") as f:
            f.write(
                json.dumps(dict(at=time.strftime("%Y-%m-%dT%H:%M:%S"), what=what, usd=round(usd or 0, 6), **k)) + "\n"
            )


def ask(prompt, what, timeout=300, system=None):
    if spent() > CAP - 0.5:
        raise SystemExit("budget cap reached")
    empty = ROOT + "/empty"
    os.makedirs(empty, exist_ok=True)
    cmd = [
        "claude",
        "-p",
        "--output-format",
        "json",
        "--model",
        MODEL,
        "--tools",
        "",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--no-session-persistence",
    ]
    if system:
        cmd += ["--system-prompt", system]
    for attempt in range(3):
        r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, cwd=empty, timeout=timeout)
        try:
            j = json.loads(r.stdout)
        except Exception:
            time.sleep(5)
            continue
        charge(what, j.get("total_cost_usd", 0))
        if j.get("is_error"):
            time.sleep(5)
            continue
        return j["result"]
    raise RuntimeError("ask failed: " + (r.stderr or r.stdout)[:300])


def git(repo, *x, check=True):
    r = subprocess.run(
        ["git", "-C", repo, *x],
        capture_output=True,
        text=True,
        errors="replace",
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    )
    if check and r.returncode:
        raise RuntimeError("git " + " ".join(x)[:200] + ": " + r.stderr[:300])
    return r.stdout


def last_json(text):
    import re

    for m in reversed(list(re.finditer(r"[\{\[]", text))):
        try:
            return json.JSONDecoder().raw_decode(text[m.start() :])[0]
        except Exception:
            pass
    # the outermost object
    i = text.find("{")
    return json.JSONDecoder().raw_decode(text[i:])[0]


def link_modules(src, dst):
    """A real node_modules holding links to the entries of another one: tools may write their caches in it."""
    os.makedirs(dst, exist_ok=True)
    for n in os.listdir(src):
        if n in (".cache", ".vite", ".vite-temp", ".vitest"):
            continue
        t = os.path.join(dst, n)
        if not os.path.lexists(t):
            os.symlink(os.path.join(src, n), t)


def find_mods(repo):
    """Where a prepared clone has a node_modules (not one inside another): '' for the top, else the directory."""
    out = []
    for base, dirs, _ in os.walk(repo):
        rel = os.path.relpath(base, repo)
        rel = "" if rel == "." else rel
        if "node_modules" in dirs:
            out.append(rel)
        dirs[:] = [x for x in dirs if x not in ("node_modules", ".git")] if rel.count("/") < 3 else []
    return out


def link_deps(repo, d):
    """Every node_modules of a prepared clone, linked into a checkout of it, where the checkout has the directory. Returns the places."""
    out = []
    for rel in find_mods(repo):
        if os.path.isdir(os.path.join(d, rel)):
            link_modules(os.path.join(repo, rel, "node_modules"), os.path.join(d, rel, "node_modules"))
            out.append("/" + os.path.join(rel, "node_modules"))
    return out


def cost_of(out):
    """What a session that never told its cost spent, from the usage of its messages (these leave out part of the output: 1.35 times, as measured against sessions that did tell)."""
    M = {}
    for l in out.split("\n"):
        try:
            m = json.loads(l)
        except Exception:
            continue
        if m.get("type") == "assistant":
            M[m["message"]["id"]] = m["message"].get("usage", {})
    c = 0
    for u in M.values():
        i = u.get("input_tokens", 0)
        r = u.get("cache_read_input_tokens", 0)
        w = u.get("cache_creation_input_tokens", 0)
        o = u.get("output_tokens", 0)
        c += (5 if i + r + w > 100000 else 1) * (i * 0.1 + r * 0.01 + w * 0.2 + o * 0.5) / 1e6
    return 1.35 * c, len(M)

"""Shared helpers of the lab: headless calls without tools, the spending ledger, git."""

import json, os, subprocess, time, tempfile, threading

ROOT = os.path.expanduser(os.environ.get("GI_CHANGES_WORK", "~/.gi-agentic/changes"))
LEDGER = ROOT + "/spend.jsonl"
# where Claude Code runs: outside the home directory, because it reads the CLAUDE.md of every directory above, and ~/.claude/CLAUDE.md is one
RUNDIR = os.path.realpath(os.path.expanduser(os.environ.get("GI_CHANGES_RUNS", "/Users/Shared/work")))
assert not RUNDIR.startswith(os.path.expanduser("~") + "/"), "the checkouts must be outside the home directory"
MODEL = os.environ.get("GI_CHANGES_MODEL", "claude-haiku-5-5")  # the one that works in the sessions
SMALL = "claude-haiku-5-5"  # the one that writes the requests and reads the changes
CAP = float(os.environ.get("GI_CHANGES_CAP", "50"))
# dollars per million tokens at list price (2026-12-22): input, output, cache read, cache write kept five minutes, times these above 100,000 tokens of prompt
PRICES = {
    "claude-haiku-5-5": (0.1, 0.5, 0.01, 0.125, 5),
    "claude-sonnet-5-6": (2, 10, 0.1, 2.5, 1),
    "claude-opus-5-6": (4, 20, 0.2, 5, 1),
}
_lock = threading.Lock()


def load_tasks(files):
    """The tasks of one or more files; a repository given by name is the clone prepared under repos/."""
    out = []
    for f in files.split(","):
        for t in json.load(open(f)):
            if not os.path.isabs(t["repo"]):
                t["repo"] = os.path.join(ROOT, "repos", t["repo"])
            t["repo"] = os.path.realpath(t["repo"])
            out.append(t)
    return out


def plain(p):
    """A path as it is: git quotes the ones with letters outside ASCII ("docs/\\346\\211\\213.md")."""
    return p[1:-1].encode().decode("unicode_escape").encode("latin1").decode() if p.startswith('"') else p


HELPER = os.environ.get("GI_CHANGES_KEY_HELPER", "")  # a command that prints an API key, to pay with it; without it, the login of this machine


def spent():
    """What the ledger holds of the money in use: the key's or the login's."""
    try:
        return sum(r["usd"] for r in (json.loads(l) for l in open(LEDGER) if l.strip()) if bool(r.get("key")) == bool(HELPER))
    except FileNotFoundError:
        return 0.0


def charge(what, usd, **k):
    with _lock:
        with open(LEDGER, "a") as f:
            f.write(
                json.dumps(dict(at=time.strftime("%Y-%m-%dT%H:%M:%S"), what=what, usd=round(usd or 0, 6), **({"key": True} if HELPER else {}), **k)) + "\n"
            )


def ask(prompt, what, timeout=600, system=None, model=SMALL, effort="medium"):
    if spent() > CAP - 0.5:
        raise SystemExit("budget cap reached")
    empty = RUNDIR + "/empty"
    os.makedirs(empty, exist_ok=True)
    cmd = [
        os.environ.get("GI_CHANGES_CLAUDE") or "claude",
        "-p",
        "--output-format",
        "json",
        "--model",
        model,
        "--tools",
        "",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--effort",
        effort,
    ]
    if HELPER:
        cmd += ["--settings", json.dumps({"apiKeyHelper": HELPER})]
    if system:
        cmd += ["--system-prompt", system]
    for attempt in range(3):
        # each prompt is sent once: keeping it in the cache would only make it dearer
        r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, cwd=empty, timeout=timeout, env={**os.environ, "DISABLE_PROMPT_CACHING": "1"})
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
    """A real node_modules holding links to the entries of another one: tools may write their caches in it. A package of the repository itself is the checkout's own, not the clone's."""
    os.makedirs(dst, exist_ok=True)
    for n in os.listdir(src):
        if n in (".cache", ".vite", ".vite-temp", ".vitest"):
            continue
        f, t = os.path.join(src, n), os.path.join(dst, n)
        if n[0] == "@" and not os.path.islink(f):
            link_modules(f, t)
        elif not os.path.lexists(t):
            os.symlink(os.readlink(f) if os.path.islink(f) and not os.path.isabs(os.readlink(f)) else f, t)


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


def usd(u, model=MODEL):
    """What a message cost, from its usage."""
    i, o, r, w, step = PRICES[model]
    n = {k: u.get(k) or 0 for k in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")}
    long = n["input_tokens"] + n["cache_read_input_tokens"] + n["cache_creation_input_tokens"] > 100000
    c = n["input_tokens"] * i + n["output_tokens"] * o + n["cache_read_input_tokens"] * r + n["cache_creation_input_tokens"] * w
    return (step if long else 1) * c / 1e6


def cost_of(out, model=MODEL):
    """What a session that never told its cost spent, from the usage of its messages (these leave out part of the output: 1.35 times, as measured against sessions that did tell)."""
    M = {}
    for l in out.split("\n"):
        try:
            m = json.loads(l)
        except Exception:
            continue
        if m.get("type") == "assistant":
            M[m["message"]["id"]] = m["message"].get("usage", {})
    return 1.35 * sum(usd(u, model) for u in M.values()), len(M)

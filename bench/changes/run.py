#!/usr/bin/env python3
"""run2.py --tasks A.json[,B.json] --arms cc*2,gi=PRODUCT_DIR*2 --label L [--par 3] [--ids a,b] [--max-usd 0.5] [--keep]

End-to-end sessions: `claude -p` (Haiku 5.5) in a checkout that holds the repository up to the task's parent commit and nothing
after it. The repository's own instructions (CLAUDE.md, AGENTS.md, .claude/rules) stay, in every arm; what could run a program
outside the sandbox (settings with hooks, MCP servers, skills, agents, commands) is removed, in every arm. `NAME*N`: N sessions
of that arm per task. `NAME=DIR` installs that build with its own `init`; `NAME=DIR:stop` only its hook at the end of a session (and the silent one that notes
where the session starts); `NAME=DIR:review` the same with a reviewer of fresh context; `NAME=:generic` a hook at the end that says the same without anything of the repository. The sessions of a task run together, in an order drawn per task. What an arm installs is committed before the
session, so the saved patch is the agent's alone. Resumable. Results: out/<label>/runs.jsonl, patches and transcripts beside.
"""

import argparse, json, os, shutil, subprocess, sys, threading, time, glob

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, load_tasks, MODEL, CAP, spent, charge, git, link_deps, find_mods, cost_of

HOME = os.path.expanduser("~")
ap = argparse.ArgumentParser()
ap.add_argument("--tasks", required=True)
ap.add_argument("--arms", default="cc")
ap.add_argument("--label", required=True)
ap.add_argument("--reps", type=int, default=1)
ap.add_argument("--par", type=int, default=3)
ap.add_argument("--ids", default="")
ap.add_argument("--max-usd", type=float, default=0.5)
ap.add_argument("--wall", type=int, default=1500)
ap.add_argument("--keep", action="store_true")
ap.add_argument(
    "--tail",
    default="\n\nMake this change in this repository. Nobody can answer questions while you work: decide what is left open and finish it.",
)
a = ap.parse_args()
TASKS = load_tasks(a.tasks)
if a.ids:
    TASKS = [t for t in TASKS if t["id"] in a.ids.split(",")]
ARMS = {}
REPS = {}
MODS = {r: ["/" + os.path.join(m, "node_modules") for m in find_mods(r)] for r in {t["repo"] for t in TASKS}}
for x in a.arms.split(","):
    x, _, n = x.partition("*")
    k, _, v = x.partition("=")
    ARMS[k] = v or None
    REPS[k] = int(n or a.reps)
OUT = f"{ROOT}/out/{a.label}"
WORK = f"{ROOT}/work/{a.label}" + os.environ.get("LAB_SNAP", "")
SNAP = f"{ROOT}/" + os.environ.get("LAB_SNAP", "snap2")
for d in (OUT + "/patches", OUT + "/transcripts", WORK, SNAP):
    os.makedirs(d, exist_ok=True)
RUNS = OUT + "/runs.jsonl"
lock = threading.Lock()
locks = {}
PROCS = set()
import signal


def bye(*_):
    for p in list(PROCS):
        try:
            p.terminate()
        except Exception:
            pass
    log("stopped; sessions under way were lost")
    os._exit(3)


signal.signal(signal.SIGTERM, bye)
signal.signal(signal.SIGINT, bye)
NODE = subprocess.run(["node", "-p", "process.execPath"], capture_output=True, text=True).stdout.strip()
RUNS_CODE = [
    ".mcp.json",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/skills",
    ".claude/agents",
    ".claude/commands",
    ".claude/hooks",
    ".claude/plugins",
    ".claude-plugin",
    ".codex",
    ".agents",
    ".cursor",
    ".windsurf",
    ".junie",
    ".gemini",
    ".opencode",
    "opencode.json",
]


def log(*x):
    print(time.strftime("%H:%M:%S"), *x, flush=True)


def freeGB():
    s = os.statvfs(HOME)
    return s.f_bavail * s.f_frsize / 2**30


def snapshot(t):
    """The repository up to the parent commit, alone, without its agent instructions; its dependencies linked."""
    with lock:
        L = locks.setdefault(t["id"], threading.Lock())
    with L:
        d = f"{SNAP}/{t['id']}"
        if os.path.exists(d + "/.ready") or os.path.exists(d + "/.git/lab-ready"):
            return d
        shutil.rmtree(d, ignore_errors=True)
        ref = "lab/" + t["id"]
        with lock:
            git(t["repo"], "update-ref", "refs/heads/" + ref, t["parent"])
        subprocess.run(
            ["git", "clone", "-q", "--single-branch", "--no-tags", "--branch", ref, "file://" + t["repo"], d],
            check=True,
            capture_output=True,
        )
        git(d, "checkout", "-q", "-b", "main")
        git(d, "branch", "-q", "-D", ref)
        git(d, "remote", "remove", "origin")
        git(d, "config", "user.name", "Dev")
        git(d, "config", "user.email", "dev@example.com")
        git(d, "config", "gc.auto", "0")
        for f in git(d, "ls-files", "-z").split("\0"):
            if any(f == i or f.startswith(i + "/") or ("/" + i + "/") in ("/" + f + "/") for i in RUNS_CODE):
                git(d, "rm", "-q", "-f", "--", f)
        if git(d, "status", "--porcelain").strip():
            git(d, "commit", "-q", "-m", "Remove local tooling configuration")
        links = link_deps(t["repo"], d)
        open(d + "/.git/info/exclude", "a").write("\n".join(links) + "\n")
        open(d + "/.git/lab-ready", "w").write(git(d, "rev-parse", "HEAD"))
        return d


def env_for(repo=None):
    e = dict(os.environ)
    c = ROOT + "/sandbox-cache"
    v = f"{os.path.dirname(repo)}/venv-{os.path.basename(repo)}" if repo else ""
    if v and os.path.isdir(v):
        e["PATH"] = v + "/bin:" + e["PATH"]
        e["VIRTUAL_ENV"] = v
    e.update(
        GOFLAGS="-mod=mod",
        GOPROXY="off",
        GOTOOLCHAIN="local",
        GOCACHE=c + "/gocache",
        GIT_NO_LAZY_FETCH="1",
        NEXT_TELEMETRY_DISABLED="1",
        CI="1",
        CARGO_NET_OFFLINE="true",
        npm_config_offline="true",
        pnpm_config_offline="true",
        PIP_NO_INDEX="1",
        PIP_RETRIES="0",
        UV_OFFLINE="1",
        COREPACK_ENABLE_NETWORK="0",
        GOTELEMETRY="off",
    )  # no network in the sandbox: say so at once instead of trying for minutes
    for k in list(e):
        if k.startswith("CLAUDE") or k in ("ANTHROPIC_BASE_URL",):
            e.pop(k)
    return e


def sandbox(ck, run, repo, product):
    allow = [
        ck,
        run,
        *[repo + x for x in MODS.get(repo, [])],
        f"{os.path.dirname(repo)}/venv-{os.path.basename(repo)}",
        HOME + "/go/pkg/mod",
        ROOT + "/sandbox-cache",
        os.path.dirname(os.path.dirname(NODE)),
        HOME + "/.cargo/registry",
        HOME + "/.rustup",
        HOME + "/.cargo/bin",
        HOME + "/.gitconfig",
        HOME + "/.config/git",
    ] + ([product] if product else [])
    return {
        "enabled": True,
        "failIfUnavailable": True,
        "allowUnsandboxedCommands": False,
        "autoAllowBashIfSandboxed": True,
        "excludedCommands": [],
        "network": {
            "allowedDomains": [],
            "strictAllowlist": True,
            "allowLocalBinding": True,
            "allowAllUnixSockets": True,
        },
        "filesystem": {
            "allowWrite": [ck, run, ROOT + "/sandbox-cache"],
            "denyRead": [HOME],
            "allowRead": allow,
        },
    }


def session(t, arm, rep):
    key = f"{t['id']}__{arm}__r{rep}"
    product = ARMS[arm]
    snap = snapshot(t)
    run = f"{WORK}/{key}"
    ck = run + "/repo"
    product, _, mode = (product or "").partition(":")
    shutil.rmtree(run, ignore_errors=True)
    os.makedirs(run)
    subprocess.run(["cp", "-Rc", snap, ck], check=True)
    servers = {}
    allowed = ["Bash"]
    setup = 0
    failed = []

    def hooks(**ev):
        os.makedirs(ck + "/.claude", exist_ok=True)
        json.dump(
            {"hooks": {k: [{"hooks": [{"type": "command", "command": c, "timeout": 30}]}] for k, c in ev.items()}},
            open(ck + "/.claude/settings.json", "w"),
            indent=1,
        )
        open(ck + "/.gitignore", "a").write("\n.graph-indexer/\n")
        git(ck, "add", "-A")
        git(ck, "commit", "-q", "-m", "Add local tooling")

    if mode == "generic":
        hooks(
            Stop=f'"{NODE}" "{os.path.dirname(os.path.abspath(__file__))}/generic_stop.mjs" | tee -a "{run}/stop.out"'
        )
    elif mode in ("stop", "review"):
        if mode == "review":
            os.makedirs(ck + "/.claude/agents", exist_ok=True)
            shutil.copy(
                os.path.dirname(os.path.abspath(__file__)) + "/change-review.md",
                ck + "/.claude/agents/change-review.md",
            )
        t0 = time.time()
        gi = f'GRAPH_INDEXER_QUIET=1 {"GRAPH_INDEXER_REVIEW=agent " if mode=="review" else ""}"{NODE}" "{product}/bin/graph-indexer.mjs"'
        hooks(SessionStart=gi + " hook session-start", Stop=gi + f' hook stop | tee -a "{run}/stop.out"')
        subprocess.run([NODE, product + "/bin/graph-indexer.mjs", "index", "--repo", ck], cwd=ck, capture_output=True)
        setup = time.time() - t0
    elif product:
        t0 = time.time()
        gi = [NODE, product + "/bin/graph-indexer.mjs"]
        extra = [x for x in os.environ.get("LAB_GI_INIT", "--hooks").split(" ") if x]
        for c in (
            ["init", "--repo", ck, "--agents", "claude", "--local", "--no-demo"] + extra,
            ["index", "--repo", ck],
        ):
            r = subprocess.run(gi + c, cwd=ck, capture_output=True, text=True)
            if r.returncode:
                failed.append(c[0])
                log(
                    "INSTALL", key, c[0], r.returncode, (r.stderr + r.stdout)[-300:].replace("\n", " | ")
                )  # the session goes on with what the installer left, as a user would
        servers = json.load(open(ck + "/.mcp.json"))["mcpServers"] if os.path.exists(ck + "/.mcp.json") else {}
        allowed += ["mcp__" + k for k in servers]
        git(ck, "add", "-A")
        git(ck, "commit", "-q", "-m", "Add local tooling")
        setup = time.time() - t0
    base = git(ck, "rev-parse", "HEAD").strip()
    json.dump({"mcpServers": servers}, open(run + "/mcp.json", "w"))
    json.dump({"sandbox": sandbox(ck, run, t["repo"], product)}, open(run + "/settings.json", "w"))
    cmd = [
        "claude",
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        ",".join(allowed),
        "--disallowedTools",
        "WebSearch,WebFetch",
        "--mcp-config",
        run + "/mcp.json",
        "--strict-mcp-config",
        "--setting-sources",
        "project,local",
        "--model",
        MODEL,
        "--max-budget-usd",
        str(a.max_usd),
        "--settings",
        run + "/settings.json",
        "--no-session-persistence",
    ]
    t0 = time.time()
    killed = False
    import tempfile

    tmp = tempfile.mkdtemp(
        prefix="gil-", dir="/private/tmp"
    )  # what the session writes in its temporary folder goes when it ends (caches of gigabytes)
    p = subprocess.Popen(
        cmd,
        cwd=ck,
        env={**env_for(t["repo"]), "CLAUDE_CODE_TMPDIR": tmp},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    PROCS.add(p)
    try:
        out, err = p.communicate(
            t["request"]
            + (
                ("\n\nUse these names, which other code will rely on:\n" + "\n".join("- " + n for n in t["names"]))
                if t.get("names")
                else ""
            )
            + a.tail,
            timeout=a.wall,
        )
    except subprocess.TimeoutExpired:
        killed = True
        p.terminate()
    if killed:
        try:
            out, err = p.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()
            out, err = p.communicate()
    PROCS.discard(p)
    wall = time.time() - t0
    subprocess.run(["chmod", "-R", "u+w", tmp], capture_output=True)
    shutil.rmtree(tmp, ignore_errors=True)
    open(f"{OUT}/transcripts/{key}.jsonl", "w").write(out)
    if err.strip():
        open(f"{OUT}/transcripts/{key}.stderr", "w").write(err)
    if os.path.exists(run + "/stop.out"):
        shutil.copy(run + "/stop.out", f"{OUT}/transcripts/{key}.stop")
    res = None
    tools = {}
    init = None
    for l in out.split("\n"):
        try:
            m = json.loads(l)
        except Exception:
            continue
        if m.get("type") == "result":
            # a session woken by a program it left running ends more than once: cost and time go on adding up, turns and tokens start again
            if res:
                m["num_turns"] = (m.get("num_turns") or 0) + (res.get("num_turns") or 0)
                for k, v in (res.get("usage") or {}).items():
                    if isinstance(v, (int, float)):
                        m["usage"][k] = (m["usage"].get(k) or 0) + v
            res = m
        elif m.get("type") == "system" and m.get("subtype") == "init":
            init = m
        elif m.get("type") == "assistant":
            for c in m["message"]["content"]:
                if c["type"] == "tool_use":
                    tools[c["name"]] = tools.get(c["name"], 0) + 1
    git(ck, "add", "-A")
    patch = git(ck, "diff", "--cached", "--binary", "-M", base)
    open(f"{OUT}/patches/{key}.diff", "w").write(patch)
    files = [l.split("\t") for l in git(ck, "diff", "--cached", "-M", "--name-status", base).strip().split("\n") if l]
    u = (res or {}).get("usage", {})
    usd = (res or {}).get("total_cost_usd") or 0
    if not usd:
        usd, n = cost_of(out)
        res = {**(res or {}), "num_turns": (res or {}).get("num_turns") or n}
    charge(f"session {a.label} {key}", usd)
    row = dict(
        id=t["id"],
        arm=arm,
        rep=rep,
        at=time.strftime("%Y-%m-%dT%H:%M:%S"),
        cost=usd,
        turns=(res or {}).get("num_turns"),
        wall=round(wall, 1),
        api=((res or {}).get("duration_api_ms") or 0) / 1000,
        setup=round(setup, 1),
        out=u.get("output_tokens"),
        inTok=(
            u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
        ),
        cw=u.get("cache_creation_input_tokens", 0),
        cr=u.get("cache_read_input_tokens", 0),
        **{"in": u.get("input_tokens", 0)},
        subtype=(res or {}).get("subtype"),
        killed=killed,
        tools=tools,
        servers=[f"{s['name']}:{s['status']}" for s in (init or {}).get("mcp_servers", [])],
        files=files,
        patchBytes=len(patch),
        base=base,
        installFailed=failed,
    )
    with lock:
        open(RUNS, "a").write(json.dumps(row) + "\n")
    if not a.keep:
        shutil.rmtree(run, ignore_errors=True)
    log(f"{key} turns={row['turns']} ${usd:.4f} {wall:.0f}s files={len(files)} {row['subtype']} total ${spent():.2f}")


done = set()
if os.path.exists(RUNS):
    for l in open(RUNS):
        r = json.loads(l)
        done.add((r["id"], r["arm"], r["rep"]))
import random

Q = []
for t in TASKS:
    some = [(t, arm, rep) for arm in ARMS for rep in range(1, REPS[arm] + 1) if (t["id"], arm, rep) not in done]
    random.Random("order " + t["id"]).shuffle(some)
    Q += some
LEFT = {t["id"]: sum(q[0]["id"] == t["id"] for q in Q) for t in TASKS}
log(f"{len(Q)} sessions to run, {len(done)} done, {freeGB():.1f} GB free, spent ${spent():.2f}")


def worker():
    while True:
        with lock:
            if not Q:
                return
            j = Q.pop(0)
        if spent() > float(os.environ.get("LAB_STOP", CAP - 1)):
            log("budget")
            return
        while freeGB() < 3:
            log(f"waiting, {freeGB():.1f} GB free")
            time.sleep(60)
        try:
            session(*j)
        except Exception as e:
            log("ERROR", j[0]["id"], j[1], j[2], repr(e)[:400])
        with lock:
            LEFT[j[0]["id"]] -= 1
            last = LEFT[j[0]["id"]] == 0
        if last:
            shutil.rmtree(f"{SNAP}/{j[0]['id']}", ignore_errors=True)


ths = [threading.Thread(target=worker) for _ in range(a.par)]
for x in ths:
    x.start()
    time.sleep(1.5)
for x in ths:
    x.join()
log("done", f"spent ${spent():.2f}")

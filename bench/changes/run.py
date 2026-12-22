#!/usr/bin/env python3
"""run.py --tasks A.json[,B.json] --arms SPEC --label L [--par 3] [--ids a,b] [--effort medium] [--max-usd 2] [--wall 1500] [--stop-usd 60] [--keep]

End-to-end sessions: `claude -p` in a checkout that holds the repository up to the task's parent commit and nothing
after it. The repository's own instructions (CLAUDE.md, AGENTS.md, .claude/rules) stay, in every arm; what could run a program
outside the sandbox (settings with hooks, MCP servers, skills, agents, commands) is removed, in every arm. The checkouts are made under
$GI_CHANGES_RUNS, outside the home directory: Claude Code reads the CLAUDE.md of every directory above, and ~/.claude/CLAUDE.md is one. Arms:

  cc                  Claude Code as it ships (NAME*N: N sessions of an arm per task)
  NAME=DIR            the build of graph-indexer in DIR, as its own `init` and `index` leave it
  NAME=:generic       a hook at the end that says the same as graph-indexer's without anything of the repository (generic_stop.mjs)
  NAME=cc>DIR         the task's `cc` session gone on with from where it ended, with what the hook of DIR says there: the same work before, so
  NAME=cc>:generic    whatever differs between these arms and `cc` comes from those words. Where the hook says nothing, `cc` as it is
  NAME=cc>DIR+general the same with the whole general list before what the hook of DIR names (it leaves most of it out in a repository whose
                      history it knows); where it names nothing, the generic words. Two arms with the same words are one session

A continued session is the finished one resumed as a copy (`--resume --fork-session`) on its own files, with the words in the
same message in which Claude Code hands a model what a hook at the end says; the prompt cache stays. The sessions of a task run together, in an
order drawn per task. What an arm installs is committed before the session, so the saved patch is the agent's alone. Nothing starts while the
account has used more than $LAB_LIMIT (0.8) of a window of its plan. Resumable. Results: out/<label>/runs.jsonl, patches and transcripts beside.
"""

import argparse, glob, hashlib, json, os, random, re, shutil, signal, subprocess, sys, tempfile, threading, time, uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT, RUNDIR, HELPER, load_tasks, MODEL, CAP, spent, charge, git, link_deps, find_mods, cost_of, usd

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser("~")
ap = argparse.ArgumentParser()
ap.add_argument("--tasks", required=True)
ap.add_argument("--arms", default="cc")
ap.add_argument("--label", required=True)
ap.add_argument("--par", type=int, default=3)
ap.add_argument("--ids", default="")
ap.add_argument("--effort", default="")
ap.add_argument("--max-usd", type=float, default=2)
ap.add_argument("--wall", type=int, default=1500)
ap.add_argument("--stop-usd", type=float, default=CAP - 1, help="no session starts once the ledger is past this")
ap.add_argument("--keep", action="store_true")
ap.add_argument(
    "--tail",
    default="\n\nMake this change in this repository. Nobody can answer questions while you work: decide what is left open and finish it.",
)
a = ap.parse_args()
TASKS = load_tasks(a.tasks)
if a.ids:
    TASKS = [t for t in TASKS if t["id"] in a.ids.split(",")]
ARMS, REPS, FORKS = {}, {}, {}
for x in a.arms.split(","):
    x, _, n = x.partition("*")
    k, _, v = x.partition("=")
    if v.startswith("cc>"):
        FORKS[k] = os.path.expanduser(v[3:])
    else:
        ARMS[k], REPS[k] = os.path.expanduser(v), int(n or 1)
for d in {x.removesuffix("+general") for x in [*ARMS.values(), *FORKS.values()]} - {"", ":generic"}:
    assert os.path.exists(d + "/bin/graph-indexer.mjs"), "no build in " + d
MODS = {r: ["/" + os.path.join(m, "node_modules") for m in find_mods(r)] for r in {t["repo"] for t in TASKS}}
OUT = f"{ROOT}/out/{a.label}"
CACHE = RUNDIR + "/cache"  # what the tools of the sessions keep: the only place they write to besides their checkout
GOMODS = RUNDIR + "/pkg/go" if os.path.isdir(RUNDIR + "/pkg/go") else HOME + "/go/pkg/mod"  # envs.sh
for d in (OUT + "/patches", OUT + "/transcripts", CACHE):
    os.makedirs(d, exist_ok=True)
RUNS = OUT + "/runs.jsonl"
lock = threading.Lock()
locks = {}
PROCS = set()
PLAN = {}  # what the account has used of its plan's windows, as the last session told it
LIMIT = float(os.environ.get("LAB_LIMIT", "0.8"))


def log(*x):
    print(time.strftime("%H:%M:%S"), *x, flush=True)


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
CLAUDE = os.path.realpath(os.environ.get("GI_CHANGES_CLAUDE") or shutil.which("claude"))  # one version for every session, whatever updates meanwhile
VERSION = subprocess.run([CLAUDE, "--version"], capture_output=True, text=True).stdout.split(" ")[0]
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


def freeGB():
    s = os.statvfs(HOME)
    return s.f_bavail * s.f_frsize / 2**30


def place(*what):
    """A directory of its own for one checkout, by a name that says nothing."""
    return f"{RUNDIR}/{hashlib.sha1('/'.join(map(str, (a.label, *what))).encode()).hexdigest()[:8]}"


def copy(src, dst):
    shutil.rmtree(dst, ignore_errors=True)
    subprocess.run(["cp", "-Rcp", src, dst], check=True)  # with their dates: Claude Code does not edit a file changed since it was read


def snapshot(t):
    """The repository up to the parent commit, alone, without what could run a program; its dependencies linked."""
    with lock:
        L = locks.setdefault(t["id"], threading.Lock())
    with L:
        d = place("start", t["id"])
        if os.path.exists(d + "/.git/lab-ready"):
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


def env_for(repo):
    e = dict(os.environ)
    v = f"{os.path.dirname(repo)}/venv-{os.path.basename(repo)}"
    if os.path.isdir(v):
        e["PATH"] = v + "/bin:" + e["PATH"]
        e["VIRTUAL_ENV"] = v
    e.update(
        GOFLAGS="-mod=mod",
        GOPROXY="off",
        GOTOOLCHAIN="local",
        GOCACHE=CACHE + "/go",
        GOMODCACHE=GOMODS,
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
        DISABLE_AUTOUPDATER="1",
        FORCE_PROMPT_CACHING_5M="1",  # as with an API key; an hour is what a plan gets, dearer to write
    )  # no network in the sandbox: say so at once instead of trying for minutes
    for k in list(e):
        if k.startswith(("CLAUDE", "GI_", "LAB_")) or k in ("ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"):
            e.pop(k)
    return e


def sandbox(ck, repo, product):
    allow = [
        ck,
        *[repo + x for x in MODS.get(repo, [])],
        f"{os.path.dirname(repo)}/venv-{os.path.basename(repo)}",
        GOMODS,
        CACHE,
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
            "allowWrite": [ck, CACHE],
            "denyRead": [HOME, RUNDIR],
            "allowRead": allow,
        },
    }


class NotRun(Exception):
    """The session could not be had (the account's limits, the service): it is not a result, and is run again."""


def launch(t, run, ck, prompt, sid, product=None, servers={}, resume=None, more={}):
    """One `claude -p` from its start to its end, watched: the clock, the money and what the plan has left."""
    json.dump({"mcpServers": servers}, open(run + "/mcp.json", "w"))
    json.dump({"sandbox": sandbox(ck, t["repo"], product), **({"apiKeyHelper": HELPER} if HELPER else {})}, open(run + "/settings.json", "w"))
    cmd = [CLAUDE, "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits"]
    cmd += ["--allowedTools", ",".join(["Bash", *("mcp__" + k for k in servers)]), "--disallowedTools", "WebSearch,WebFetch"]
    cmd += ["--mcp-config", run + "/mcp.json", "--strict-mcp-config", "--setting-sources", "project,local"]
    cmd += ["--settings", run + "/settings.json", "--model", MODEL, *(["--effort", a.effort] if a.effort else [])]
    cmd += ["--resume", resume, "--fork-session"] if resume else ["--session-id", sid]
    tmp = tempfile.mkdtemp(prefix="gil-", dir="/private/tmp")  # what a session leaves in its temporary directory goes with it (caches of gigabytes)
    t0 = time.time()
    p = subprocess.Popen(
        cmd,
        cwd=ck,
        env={**env_for(t["repo"]), "CLAUDE_CODE_TMPDIR": tmp, **more},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=open(run + "/stderr", "w"),
        text=True,
    )
    PROCS.add(p)
    lines, seen, cut = [], {}, [None]

    def end(why):
        if p.poll() is None:
            cut[0] = cut[0] or why
            p.terminate()

    def read():
        for l in p.stdout:
            lines.append(l)
            try:
                m = json.loads(l)
            except Exception:
                continue
            if m.get("type") == "assistant":
                seen[m["message"]["id"]] = m["message"].get("usage", {})
                if sum(usd(u) for u in seen.values()) > a.max_usd:
                    end("money")
            elif m.get("type") == "rate_limit_event":
                PLAN.update((m.get("rate_limit_info") or {}).get("unifiedWindows") or {})

    p.stdin.write(prompt)
    p.stdin.close()
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        p.wait(timeout=a.wall)
    except subprocess.TimeoutExpired:
        end("clock")
        try:
            p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
    reader.join(timeout=20)
    PROCS.discard(p)
    wall = time.time() - t0
    left = subprocess.run(["lsof", "-a", "-u", str(os.getuid()), "-d", "cwd", "-Fpn"], capture_output=True, text=True).stdout  # a server it left running
    for pid, d in re.findall(r"^p(\d+)\n(?:f.*\n)?n(.*)$", left, re.M):
        if d == run or d.startswith(run + "/") or d.startswith(tmp + "/"):
            try:
                os.kill(int(pid), signal.SIGKILL)
            except OSError:
                pass
    subprocess.run(["chmod", "-R", "u+w", tmp], capture_output=True)
    shutil.rmtree(tmp, ignore_errors=True)
    out = "".join(lines)
    res, init, tools, last, away = None, {}, {}, "", 0
    for l in lines:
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
                    # looks at a place that is not its own: another checkout, the clones (their history has the answer), the lab
                    s = json.dumps(c["input"]).replace(product or "\0", "").replace(run, "").replace(CACHE, "")
                    away += ROOT in s or any("node_modules" not in x and "/venv-" not in x for x in re.findall(re.escape(RUNDIR) + r"[^\s\"']*", s))
                elif c["type"] == "text":
                    last = c["text"]
    r = res or {}
    est, n = cost_of(out)
    if r.get("is_error") and (r.get("num_turns") or 0) <= 1 or re.search(r"(usage|session|weekly) limit|rate.?limit|overloaded", str(r.get("result") or "")[:300], re.I) and r.get("is_error"):
        charge(f"lost {a.label} {t['id']}", est)
        raise NotRun(str(r.get("result") or r.get("subtype"))[:200])
    if not res and not cut[0]:
        charge(f"lost {a.label} {t['id']}", est)
        raise NotRun(open(run + "/stderr").read()[-200:] or "ended without a word")
    u = r.get("usage") or {}
    whole = r.get("total_cost_usd")
    return dict(
        text=out,
        last=last,
        cut=cut[0],
        subtype=r.get("subtype"),
        version=init.get("claude_code_version"),
        servers=[f"{s['name']}:{s['status']}" for s in init.get("mcp_servers", [])],
        session=init.get("session_id"),
        away=away,
        tools=tools,
        # what these turns alone used; a resumed session tells the cost of the whole, the one it goes on from included
        cost=whole if whole is not None else est,
        told=whole is not None,
        turns=r.get("num_turns") or n,
        wall=round(wall, 1),
        api=(r.get("duration_api_ms") or 0) / 1000,
        out=u.get("output_tokens") or 0,
        cw=u.get("cache_creation_input_tokens") or 0,
        cr=u.get("cache_read_input_tokens") or 0,
        fresh=u.get("input_tokens") or 0,
    )


def request(t):
    names = "\n\nUse these names, which other code will rely on:\n" + "\n".join("- " + n for n in t["names"]) if t.get("names") else ""
    return t["request"] + names + a.tail


def sent(sid):
    """The effort and the model a session asked the service for, from what Claude Code keeps of it, and that file."""
    for f in glob.glob(f"{HOME}/.claude/projects/*/{sid}.jsonl"):
        for l in open(f, errors="replace"):
            if '"type":"api-request"' in l:
                q = json.loads(l).get("params") or {}
                return (q.get("output_config") or {}).get("effort"), q.get("model"), f
        return None, None, f
    return None, None, None


def forget(ck):
    """What Claude Code keeps of the sessions of a checkout of ours goes with it."""
    d = f"{HOME}/.claude/projects/{re.sub(r'[^A-Za-z0-9]', '-', ck)}"
    if d.startswith(f"{HOME}/.claude/projects/{re.sub(r'[^A-Za-z0-9]', '-', RUNDIR)}-"):
        shutil.rmtree(d, ignore_errors=True)


def record(t, arm, rep, ck, base, s, **more):
    """The patch and the transcript of a session, and its row (for one gone on with, with the turns before it), which `write` keeps."""
    key = f"{t['id']}__{arm}__r{rep}"
    git(ck, "add", "-A")
    patch = git(ck, "diff", "--cached", "--binary", "-M", base)
    open(f"{OUT}/patches/{key}.diff", "w").write(patch)
    files = [l.split("\t") for l in git(ck, "diff", "--cached", "-M", "--name-status", base).strip().split("\n") if l]
    open(f"{OUT}/transcripts/{key}.jsonl", "w").write(s["text"])
    row = dict(id=t["id"], arm=arm, rep=rep, at=time.strftime("%Y-%m-%dT%H:%M:%S"), model=MODEL, version=s["version"])
    row |= {k: s[k] for k in ("cost", "turns", "wall", "api", "out", "cw", "cr", "subtype", "tools", "servers", "away")}
    row |= {"key": bool(HELPER), "in": s["fresh"], "killed": bool(s["cut"]), "cut": s["cut"], "files": files, "patchBytes": len(patch), "base": base, **more}
    log(f"{key} turns={row['turns']} ${row['cost']:.4f} {row['wall']:.0f}s files={len(files)} {row['cut'] or row['subtype']} total ${spent():.2f} plan " + " ".join(f"{k} {v.get('utilization')}" for k, v in PLAN.items()))
    return row


def write(rows):
    with lock:
        open(RUNS, "a").write("".join(json.dumps(r) + "\n" for r in rows))


def alone(t, arm, rep, end=False):
    """A session by itself: Claude Code as it ships, or with what the arm installs. `end`: a copy of its files as it left them is kept."""
    start, run = snapshot(t), place(t["id"], arm, rep)
    ck = f"{run}/{os.path.basename(t['repo']).split('__')[-1]}"
    shutil.rmtree(run, ignore_errors=True)
    os.makedirs(run)
    copy(start, ck)
    product, servers, failed, t0 = ARMS[arm], {}, [], time.time()
    if product == ":generic":
        os.makedirs(ck + "/.claude", exist_ok=True)
        hook = {"type": "command", "command": f'"{NODE}" "{HERE}/generic_stop.mjs"', "timeout": 30}
        json.dump({"hooks": {"Stop": [{"hooks": [hook]}]}}, open(ck + "/.claude/settings.json", "w"), indent=1)
    elif product:
        gi = [NODE, product + "/bin/graph-indexer.mjs"]
        for c in (["init", "--repo", ck, "--agents", "claude", "--local", "--no-demo", "--hooks"], ["index", "--repo", ck]):
            r = subprocess.run(gi + c, cwd=ck, capture_output=True, text=True)
            if r.returncode:  # the session goes on with what the installer left, as a user would
                failed.append(c[0])
                log("INSTALL", t["id"], arm, c[0], r.returncode, (r.stderr + r.stdout)[-300:].replace("\n", " | "))
        servers = json.load(open(ck + "/.mcp.json"))["mcpServers"] if os.path.exists(ck + "/.mcp.json") else {}
    if product:
        git(ck, "add", "-A")
        git(ck, "commit", "-q", "-m", "Add local tooling")
    setup, base, sid = time.time() - t0, git(ck, "rev-parse", "HEAD").strip(), str(uuid.uuid4())
    s = launch(t, run, ck, request(t), sid, product if product != ":generic" else None, servers)
    charge(f"session {a.label} {t['id']} {arm} r{rep}", s["cost"])
    if end:
        copy(ck, run + "/end")
    effort, _, kept = sent(sid)
    said = []
    for l in open(kept, errors="replace") if kept else []:
        if '"hook_additional_context"' in l and '"hookEvent":"Stop"' in l.replace('": "', '":"'):
            said += json.loads(l)["attachment"].get("content") or []
    if said:
        open(f"{OUT}/transcripts/{t['id']}__{arm}__r{rep}.stop", "w").write("\n\n".join(said))
    return run, ck, base, sid, kept, s, record(t, arm, rep, ck, base, s, setup=round(setup, 1), installFailed=failed, effort=effort, said=len(said))


NAMES = "point to:"  # in the words of the hook when it names something of the repository
SHORT = "any document you have opened that it leaves out of date"
LONG = "tests for the new behaviour; the documents, translations, changelogs and configuration that speak of what changed"


def grown(ck, end):
    """What a checkout has that the files in `end` had not, as a patch; its index holds what it has now."""
    e = {**os.environ, "GIT_INDEX_FILE": ck + "/.git/index-end"}
    g = lambda *x: subprocess.run(["git", "--git-dir", ck + "/.git", "--work-tree", end, *x], cwd=end, env=e, capture_output=True, text=True, check=True).stdout.strip()
    g("read-tree", "HEAD")
    g("add", "-A")
    return git(ck, "diff-index", "--cached", "-p", "--binary", "-M", g("write-tree"))


def words(t, run, ck, end, which, sid, kept, last):
    """What a hook says at the end of the finished session `sid`, whose files are in `end`; None when it keeps quiet."""
    if re.search(r"\?[\s*_)\"'”]*$", last):
        return None
    if which == ":generic":
        copy(end, ck)
        base = open(snapshot(t) + "/.git/lab-ready").read().strip()
        git(ck, "add", "-A")
        changed = git(ck, "diff", "--cached", "--name-only", base).split("\n")
        if not any(p and not re.search(r'\.(md|mdx|markdown|rst|adoc|txt)"?$', p, re.I) for p in changed):
            return None
        return subprocess.run([NODE, HERE + "/generic_stop.mjs", "--words"], capture_output=True, text=True, check=True).stdout
    # the repository as the session found it, where graph-indexer notes the start; then as it left it, and its hook at the end. Its
    # index stays out of the session's sight: Claude Code alone is what worked here
    copy(snapshot(t), ck)
    gi = [NODE, which + "/bin/graph-indexer.mjs"]
    os.makedirs(run + "/tmp", exist_ok=True)
    env = {**env_for(t["repo"]), "GRAPH_INDEXER_RESIDENT": "0", "GRAPH_INDEXER_QUIET": "1", "TMPDIR": run + "/tmp"}
    say = lambda what, **k: subprocess.run(
        [*gi, "hook", what], cwd=ck, env=env, input=json.dumps(dict(session_id=sid, cwd=ck, transcript_path=kept, **k)), capture_output=True, text=True
    ).stdout
    subprocess.run([*gi, "index", "--repo", ck], cwd=ck, env=env, capture_output=True, check=True)
    say("session-start", hook_event_name="SessionStart", source="startup")
    os.rename(ck + "/.graph-indexer", run + "/index")
    copy(end, ck)
    os.rename(run + "/index", ck + "/.graph-indexer")
    o = say("stop", hook_event_name="Stop", stop_hook_active=False, last_assistant_message=last)
    return json.loads(o)["hookSpecificOutput"]["additionalContext"] if o.strip() else None


def together(t, rep, forks):
    """The task's `cc` session, and from where it ended every arm that goes on with it."""
    run, ck, base, sid, kept, s, row = alone(t, "cc", rep, end=True)
    try:
        end, rows = run + "/end", [row]
        random.Random("forks " + t["id"]).shuffle(forks)
        # a session that is gone on with reads again the whole of an AGENTS.md or CLAUDE.md it had edited, which one that never ended does not: what it read at its start is in the conversation already
        rules = any(re.search(r"(^|/)(CLAUDE|AGENTS)(\.local)?\.md$|(^|/)\.claude/rules/", f[-1]) for f in row["files"])
        env = {"CLAUDE_CODE_DISABLE_CLAUDE_MDS": "1"} if rules else {}
        said, ran = {}, {}
        for arm in forks:
            which = FORKS[arm].removesuffix("+general")
            for w in (which, ":generic"):
                if w not in said:
                    said[w] = None if s["cut"] or not s["told"] else words(t, run, ck, end, w, sid, kept, s["last"])
            say = said[which]
            if which != FORKS[arm] and say is not None:
                assert SHORT in say or LONG in say, say
                say = say.replace(SHORT, LONG) if NAMES in say else said[":generic"]
            more = dict(names=NAMES in said[which] if said[which] and which != ":generic" else None, rules=rules)
            if say in ran:  # said already from this same point
                was = ran[say]
                for x in ("patches/{}.diff", "patches/{}.more.diff", "transcripts/{}.jsonl", "transcripts/{}.stop"):
                    x = OUT + "/" + x
                    if os.path.exists(x.format(f"{t['id']}__{was['arm']}__r{rep}")):
                        shutil.copy(x.format(f"{t['id']}__{was['arm']}__r{rep}"), x.format(f"{t['id']}__{arm}__r{rep}"))
                rows.append({**was, "arm": arm, "sameAs": was["arm"], **more})
                continue
            copy(end, ck)
            if say is None:
                rows.append(record(t, arm, rep, ck, base, {**s, "text": ""}, said=0, own=dict(cost=0, turns=0, wall=0, api=0, out=0, cw=0, cr=0), **more))
                ran[say] = rows[-1]
                continue
            open(f"{OUT}/transcripts/{t['id']}__{arm}__r{rep}.stop", "w").write(say)
            for again in range(3):
                try:
                    f = launch(t, run, ck, f"<system-reminder>\nStop hook additional context: {say}\n</system-reminder>", None, resume=sid, more=env)
                    break
                except NotRun as e:
                    log("AGAIN", t["id"], arm, e)
                    if again == 2:
                        raise
                    rest()
                    copy(end, ck)
            own = dict(cost=round(f["cost"] - (s["cost"] if f["told"] else 0), 6), **{k: f[k] for k in ("turns", "wall", "api", "out", "cw", "cr")})
            charge(f"session {a.label} {t['id']} {arm} r{rep}", own["cost"])
            tools = {k: s["tools"].get(k, 0) + f["tools"].get(k, 0) for k in s["tools"] | f["tools"]}
            f |= {"cost": s["cost"] + own["cost"], "tools": tools, "away": s["away"] + f["away"]}
            f |= {k: s[k] + f[k] for k in ("turns", "wall", "api", "out", "cw", "cr", "fresh")}
            rows.append(record(t, arm, rep, ck, base, f, said=1, own=own, effort=sent(f["session"])[0], **more))
            ran[say] = rows[-1]
            open(f"{OUT}/patches/{t['id']}__{arm}__r{rep}.more.diff", "w").write(grown(ck, end))
        write(rows)  # a task has all of these or none
    finally:
        if not a.keep:
            shutil.rmtree(run, ignore_errors=True)
            forget(ck)


def rest():
    """Waits while there is little disk, or little left of the plan for whoever else uses the account."""
    while freeGB() < 4:
        log(f"waiting, {freeGB():.1f} GB free")
        time.sleep(60)
    while True:
        full = [(k, v) for k, v in PLAN.items() if isinstance(v, dict) and (v.get("utilization") or 0) >= LIMIT and (v.get("resetsAt") or 0) > time.time()]
        if not full:
            return
        k, v = full[0]
        if k != "five_hour":
            log(f"the plan's {k} window is at {v['utilization']}: stopping")
            bye()
        log(f"the plan's {k} window is at {v['utilization']}: waiting until {time.strftime('%H:%M', time.localtime(v['resetsAt']))}")
        time.sleep(max(60, v["resetsAt"] - time.time() + 60))
        PLAN.pop(k, None)


done = set()
if os.path.exists(RUNS):
    for l in open(RUNS):
        r = json.loads(l)
        done.add((r["id"], r["arm"], r["rep"]))
Q = []
for t in TASKS:
    some = []
    for arm in ARMS:
        for rep in range(1, REPS[arm] + 1):
            if arm == "cc" and FORKS and rep == 1:  # the ones that go on from it need it alive: all of them again, or none
                if any((t["id"], x, 1) not in done for x in ("cc", *FORKS)):
                    assert (t["id"], "cc", 1) not in done, f"{t['id']} is half done: take its rows out first"
                    some.append((t, arm, rep, list(FORKS)))
            elif (t["id"], arm, rep) not in done:
                some.append((t, arm, rep, None))
    random.Random("order " + t["id"]).shuffle(some)
    Q += some
LEFT = {t["id"]: sum(q[0]["id"] == t["id"] for q in Q) for t in TASKS}
log(f"{len(Q)} jobs, {len(done)} sessions done, Claude Code {VERSION}, {MODEL}, {freeGB():.1f} GB free, spent ${spent():.2f}")


def worker():
    while True:
        with lock:
            if not Q:
                return
            j = Q.pop(0)
        t, arm, rep, forks = j
        rest()
        if spent() > a.stop_usd:
            log("budget")
            return
        for again in range(3):
            try:
                if forks:
                    together(t, rep, forks)
                else:
                    run, ck, *_, row = alone(t, arm, rep)
                    write([row])
                    if not a.keep:
                        shutil.rmtree(run, ignore_errors=True)
                        forget(ck)
                break
            except NotRun as e:
                log("AGAIN", t["id"], arm, rep, e)
                time.sleep(60)
                rest()
            except Exception as e:
                log("ERROR", t["id"], arm, rep, repr(e)[:400])
                break
        with lock:
            LEFT[t["id"]] -= 1
            last = LEFT[t["id"]] == 0
        if last and not a.keep:
            shutil.rmtree(place("start", t["id"]), ignore_errors=True)


ths = [threading.Thread(target=worker) for _ in range(a.par)]
for x in ths:
    x.start()
    time.sleep(1.5)
for x in ths:
    x.join()
log("done", f"spent ${spent():.2f}")

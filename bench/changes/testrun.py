"""Runs a set of test files of a checkout in the sandbox and returns {test id: pass|fail|skip} plus the files that did not load."""

import json, os, re, subprocess

from lab import ROOT

TOOLS = os.path.dirname(os.path.abspath(__file__))


def sbx(ck, cmd, timeout=900):
    try:
        r = subprocess.run(
            [TOOLS + "/sbx.sh", ck, cmd], capture_output=True, text=True, errors="replace", timeout=timeout
        )
        return r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired as e:
        return 124, (e.stdout.decode(errors="replace") if isinstance(e.stdout, bytes) else (e.stdout or "")), "timeout"


def q(s):
    return "'" + s.replace("'", "'\\''") + "'"


def go(ck, files):
    dirs = sorted({os.path.dirname(f) for f in files if f.endswith("_test.go")})
    dirs = [d for d in dirs if os.path.isdir(os.path.join(ck, d))]
    if not dirs:
        return {}, []
    st = {}
    bad = []
    code, out, err = sbx(ck, "go test -json -count=1 -timeout 300s " + " ".join(q("./" + d) for d in dirs))
    for l in out.split("\n"):
        try:
            e = json.loads(l)
        except Exception:
            continue
        if e.get("Action") in ("pass", "fail", "skip") and e.get("Test"):
            st[e["Package"].split("/", 3)[-1] + "::" + e["Test"]] = e["Action"]
        if e.get("FailedBuild") or (
            e.get("Action") == "fail"
            and not e.get("Test")
            and not any(k.startswith(e["Package"].split("/", 3)[-1] + "::") for k in st)
        ):
            bad.append(e["Package"])
    return st, sorted(set(bad))


def tap(text, f):
    st = {}
    stack = []
    for l in text.split("\n"):
        m = re.match(r"^(\s*)# Subtest: (.*)$", l)
        if m:
            d = len(m.group(1)) // 4
            stack = stack[:d] + [m.group(2)]
            continue
        m = re.match(r"^(\s*)(not ok|ok) \d+ - (.*?)(\s+# (SKIP|TODO).*)?$", l)
        if m:
            d = len(m.group(1)) // 4
            name = " > ".join(stack[:d] + [m.group(3)])
            st[f + "::" + name] = "skip" if m.group(4) else ("pass" if m.group(2) == "ok" else "fail")
    return st


def node(ck, files, runner):
    st = {}
    bad = []
    for f in files:
        if not re.search(r"\.(test|spec)\.[cm]?[jt]sx?$", f) or not os.path.exists(os.path.join(ck, f)):
            continue
        code, out, err = sbx(ck, runner.format(f=q(f)), 300)
        s = tap(out, f)
        # a file that does not load reports one failure named after itself
        real = {k: v for k, v in s.items() if not k.split("::", 1)[1].endswith(f) and k.split("::", 1)[1] != f}
        if not real:
            bad.append(f)
        st.update(real)
    return st, bad


def pytest(ck, files, venv):
    fs = [f for f in files if re.search(r"(^|/)test_[^/]*\.py$|_test\.py$", f) and os.path.exists(os.path.join(ck, f))]
    if not fs:
        return {}, []
    x = os.path.join(ck, ".lab-junit.xml")
    sbx(
        ck,
        f"{venv}/bin/python -m pytest -q -x --maxfail=1000 -p no:cacheprovider --junitxml=.lab-junit.xml "
        + " ".join(map(q, fs)),
        900,
    )
    st = {}
    bad = []
    import xml.etree.ElementTree as E

    try:
        root = E.parse(x).getroot()
    except Exception:
        return {}, fs
    for c in root.iter("testcase"):
        k = (c.get("classname") or "") + "::" + (c.get("name") or "")
        kids = {y.tag for y in c}
        if "error" in kids and not c.get("classname"):
            bad.append(c.get("name"))
            continue
        st[k] = "fail" if kids & {"failure", "error"} else "skip" if "skipped" in kids else "pass"
    os.remove(x)
    return st, bad


def vitest(ck, files):
    fs = [f for f in files if re.search(r"\.(test|spec)\.[cm]?[jt]sx?$", f) and os.path.exists(os.path.join(ck, f))]
    if not fs:
        return {}, []
    sbx(ck, "npx vitest run --reporter=json --outputFile=.lab-vitest.json " + " ".join(map(q, fs)), 900)
    x = os.path.join(ck, ".lab-vitest.json")
    try:
        j = json.load(open(x))
    except Exception:
        return {}, fs
    st = {}
    bad = []
    for r in j["testResults"]:
        f = os.path.relpath(r["name"], os.path.realpath(ck))
        if not r["assertionResults"]:
            bad.append(f)
        for t in r["assertionResults"]:
            st[f + "::" + t["fullName"]] = {"passed": "pass", "failed": "fail"}.get(t["status"], "skip")
    os.remove(x)
    return st, bad


VENV = ROOT + "/repos/venv-"


def py(ck, files, name):
    # the project is not installed in its environment: found where it stands, or under src/
    old = os.environ.get("PYTHONPATH")
    os.environ["PYTHONPATH"] = "src:."
    try:
        return pytest(ck, files, VENV + name)
    finally:
        os.environ.pop("PYTHONPATH") if old is None else os.environ.update(PYTHONPATH=old)


def cargo(ck, files):
    st = {}
    bad = []
    for f in files:
        m = re.match(r"^(?:(.*)/)?tests/([^/]+)\.rs$", f)
        if not m or not os.path.exists(os.path.join(ck, f)):
            continue
        c = os.path.join(ck, m.group(1) or "", "Cargo.toml")
        pkg = re.search(r'^name\s*=\s*"([^"]+)"', open(c).read(), re.M) if os.path.exists(c) else None
        code, out, err = sbx(
            ck,
            f"CARGO_NET_OFFLINE=true cargo test --offline {'-p '+q(pkg.group(1)) if pkg else ''} --test {q(m.group(2))}",
            900,
        )
        k = {x.group(1): x.group(2) for x in re.finditer(r"^test (\S+) \.\.\. (ok|FAILED|ignored)$", out, re.M)}
        if not k:
            bad.append(f)
        st.update({f + "::" + n: {"ok": "pass", "FAILED": "fail"}.get(v, "skip") for n, v in k.items()})
    return st, bad


def both(*rs):
    def run(ck, files):
        st = {}
        bad = []
        for r in rs:
            a, b = r(ck, files)
            st.update(a)
            bad += b
        return st, bad

    return run


NODE = "node --test --test-reporter=tap {f}"
# how the tests of each repository of the test are run; the others have none that can be
RUNNERS = {
    "dsh-market__dsh-market": vitest,
    "gary23w__f-ck_data_brokers": lambda ck, fs: py(ck, fs, "gary23w__f-ck_data_brokers"),
    "microsoft__TokenEconomizer": lambda ck, fs: py(ck, fs, "microsoft__TokenEconomizer"),
    "pithings__unkernel": lambda ck, fs: node(ck, fs, NODE),
    "rddmwmddr__android-ad-cleaner": both(
        lambda ck, fs: node(ck, fs, NODE), lambda ck, fs: py(ck, fs, "rddmwmddr__android-ad-cleaner")
    ),
    "Nwflower__Reims-Go": go,
    "wrong-nebula__sculta": cargo,
}


def run_tests(repo, ck, files):
    r = RUNNERS.get(os.path.basename(repo))
    return r(ck, files) if r else ({}, [])

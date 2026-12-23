#!/usr/bin/env python3
"""pick_repos.py cand.tsv OUT.json [--want TypeScript=5,Go=2] [--since 2026-11-01] [--eligible 6] : a test's repositories by a rule fixed before looking at any of them.
Walks the candidates of each language by stars and keeps the first that meet it: 80 MB at most, a standard licence, pushed this month, 300 to 6,000 commits, no subject a model may refuse, not
used before in the development or the tests of graph-indexer, and commits enough that `draw.py` would draw. The ones kept stay cloned under repos/. The reason of every rejection is told.
"""

import sys, subprocess, json, re, os, shutil, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lab import ROOT
from analyze import opt

HERE = os.path.dirname(os.path.abspath(__file__))
# development and its unseen repositories; the test of 2026-12-22; the check of what goes with a change
USED = set(
    """amosblomqvist/learnharness KKKKhazix/AIHOT JuneYaooo/rea-video NandhaKishorM/laya DIYgod/pinky aoci-spec/aoci-code crmne/spotifast ZSvirt/zsvirt lnkiai/m3e-canvas vercel-labs/ui
    n8n-io/nod qybaihe/bla google/elephant-goldfish-model microsoft/FreeHand
    dsh-market/dsh-market ccch1mneyyy/dsh-TUI pithings/unkernel bilalgursen/liquid-glass gary23w/f-ck_data_brokers rddmwmddr/android-ad-cleaner microsoft/TokenEconomizer Nwflower/Reims-Go
    t8y2/motty storytold/craft-anything wrong-nebula/sculta simbasjungles/free-my-tv pengchujin/aerial-tv robbietilton/Compositor
    BaaRai/ARTEX Ray-lea/Argus ersinkoc/phonebox shihabal3amri/DiPlay RoutineMiku/apkstart huami1314/GestaltX storytold/cadcraft DeadInternetStudios/100x-engineer-skill qingjian-team/qingjian
    Louis-CFM/coucou""".lower().split()
)
USEDNAMES = {"shrt", "m3e-canvas", "freehand", "ui", "open-suite", "kiri", "bla", "nod", "hatamoto", "elephant-goldfish-model"}
NAMES = USEDNAMES | {x.split("/")[1] for x in USED}
REFUSED = r"adult|hentai|nsfw|porn|成人|pentest|penetration|exploit|bypass|crack|jailbreak|decrypt|解密|watermark|reverse engineering|offensive|attack|malware"
WANT = {k: int(v) for k, v in (x.split("=") for x in opt("--want", "TypeScript=4,Python=3,Go=2,Rust=2,Java=1,Kotlin=1,Swift=1").split(","))}
SINCE, ELIGIBLE = opt("--since", "2026-10-15"), int(opt("--eligible", "0"))
C = [l.rstrip("\n").split("\t") for l in open(sys.argv[1])]
os.makedirs(ROOT + "/repos", exist_ok=True)
api = lambda *x: subprocess.run(["gh", "api", *x], capture_output=True, text=True).stdout
out, log = [], []


def reject(name, size, pushed, lic, branch):
    """Why a candidate is left out, or None and what is known of it."""
    own = name.split("/")[1].lower()
    if name.lower() in USED or own in NAMES:
        return "used before" + ("" if name.lower() in USED else ", or a copy by its name"), {}
    copy = next((x for x in NAMES if len(x) > 4 and re.match(re.escape(x) + r"[-_.]", own)), None)
    if copy:
        return "a copy of one used before by its name: " + copy, {}
    if int(size) > 80000:
        return f"size {int(size)//1000} MB", {}
    if lic in ("-", "NOASSERTION"):
        return "licence " + lic, {}
    if pushed < "2026-12-01":
        return "pushed " + pushed, {}
    m = re.search(REFUSED, api("repos/" + name, "--jq", '(.description//"")+" "+(.topics|join(" "))'), re.I)
    if m:
        return "subject the model may refuse: " + m.group(0), {}
    m = re.search(r'[?&]page=(\d+)>; rel="last"', api("-i", f"repos/{name}/commits?per_page=1&sha={branch}"))
    commits = int(m.group(1)) if m else 1
    if not 300 <= commits <= 6000:
        return f"{commits} commits", {}
    if not ELIGIBLE:
        return None, dict(commits=commits)
    d = f"{ROOT}/repos/{name.replace('/', '__')}"
    if not os.path.exists(d):
        r = subprocess.run(["git", "clone", "-q", "--single-branch", "--no-tags", f"https://github.com/{name}.git", d], capture_output=True, text=True)
        if r.returncode:
            shutil.rmtree(d, ignore_errors=True)
            return "cannot be cloned: " + r.stderr.strip()[-80:], {}
    r = subprocess.run([sys.executable, HERE + "/draw.py", d, "--out", os.devnull, "--since", SINCE, "--min-src", "1", "--max-src", "5", "--min-lines", "8", "--max-lines", "200"], capture_output=True, text=True)
    n = int(re.search(r"eligible (\d+)", r.stdout).group(1))
    if n < ELIGIBLE:
        shutil.rmtree(d, ignore_errors=True)
        return f"{n} commits to draw from", {}
    return None, dict(commits=commits, eligible=n)


for lang, k in WANT.items():
    n = 0
    for name, l, stars, size, created, pushed, lic, branch in [c for c in C if c[1] == lang]:
        if n >= k:
            break
        why, known = reject(name, size, pushed, lic, branch)
        log.append((lang, name, stars, why or "KEPT"))
        print(*log[-1], *(f"{a} {b}" for a, b in known.items()), sep=" | ", flush=True)
        if not why:
            out.append(dict(repo=name, lang=lang, stars=int(stars), size=int(size), branch=branch, created=created, **known))
            n += 1
        time.sleep(0.3)
json.dump(dict(kept=out, log=log), open(sys.argv[2], "w"), indent=1)

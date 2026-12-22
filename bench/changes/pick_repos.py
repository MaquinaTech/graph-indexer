#!/usr/bin/env python3
"""select.py cand.tsv OUT : the final test's repositories by a rule fixed before looking at any of them (see PREREG)."""

import sys, subprocess, json, re, os, time

USED = set(
    "amosblomqvist/learnharness KKKKhazix/AIHOT JuneYaooo/rea-video NandhaKishorM/laya DIYgod/pinky aoci-spec/aoci-code crmne/spotifast ZSvirt/zsvirt lnkiai/m3e-canvas vercel-labs/ui n8n-io/nod qybaihe/bla google/elephant-goldfish-model microsoft/FreeHand".lower().split()
)
USEDNAMES = {
    "shrt",
    "m3e-canvas",
    "freehand",
    "ui",
    "open-suite",
    "kiri",
    "bla",
    "nod",
    "hatamoto",
    "elephant-goldfish-model",
}
WANT = {"TypeScript": 4, "Python": 3, "Go": 2, "Rust": 2, "Java": 1, "Kotlin": 1, "Swift": 1}
C = [l.rstrip("\n").split("\t") for l in open(sys.argv[1])]
out = []
log = []
for lang, k in WANT.items():
    n = 0
    for name, l, stars, size, created, pushed, lic, branch in [c for c in C if c[1] == lang]:
        if n >= k:
            break
        why = None
        if name.lower() in USED or name.split("/")[1].lower() in USEDNAMES:
            why = "used in development"
        elif int(size) > 80000:
            why = f"size {int(size)//1000} MB"
        elif lic in ("-", "NOASSERTION"):
            why = "licence " + lic
        elif pushed < "2026-12-01":
            why = "pushed " + pushed
        elif re.search(
            r"adult|hentai|nsfw|porn|成人|pentest|penetration|exploit|bypass|crack|jailbreak|decrypt|解密|watermark|reverse engineering|offensive|attack|malware",
            (
                d := subprocess.run(
                    ["gh", "api", "repos/" + name, "--jq", '(.description//"")+" "+(.topics|join(" "))'],
                    capture_output=True,
                    text=True,
                ).stdout
            ),
            re.I,
        ):
            why = "subject the model may refuse: " + re.search(
                r"adult|hentai|nsfw|porn|成人|pentest|penetration|exploit|bypass|crack|jailbreak|decrypt|解密|watermark|reverse engineering|offensive|attack|malware",
                d,
                re.I,
            ).group(0)
        else:
            r = subprocess.run(
                ["gh", "api", "-i", f"repos/{name}/commits?per_page=1&sha={branch}"], capture_output=True, text=True
            ).stdout
            m = re.search(r'[?&]page=(\d+)>; rel="last"', r)
            commits = int(m.group(1)) if m else 1
            if not 300 <= commits <= 6000:
                why = f"{commits} commits"
            time.sleep(0.3)
        log.append((lang, name, stars, why or "KEPT"))
        if not why:
            out.append(
                dict(
                    repo=name,
                    lang=lang,
                    stars=int(stars),
                    size=int(size),
                    commits=commits,
                    branch=branch,
                    created=created,
                )
            )
            n += 1
json.dump(dict(kept=out, log=log), open(sys.argv[2], "w"), indent=1)
for x in log:
    print(*x, sep=" | ")

#!/bin/zsh
# envs.sh [DIR...] : the dependencies of a test's repositories, from their lock files, without running anybody's scripts. The same for every arm.
# Everything comes from the official registries, whatever mirror a lock file names, and is checked against the hashes in it; nothing is fetched from git.
# DIR: directories under repos/ to put them in; the default is every repository and what it has one level below, except test fixtures. What is downloaded stays under
# $GI_CHANGES_RUNS/pkg, apart from the caches of this machine, and goes away with it.
setopt null_glob; HERE=${0:A:h}; LAB=${${GI_CHANGES_WORK:-~/.gi-agentic/changes}:A}; cd $LAB/repos || exit 1; mkdir -p $LAB/envs
W=${GI_CHANGES_RUNS:-/Users/Shared/work}/pkg; mkdir -p $W; export npm_config_cache=$W/npm GOMODCACHE=$W/go PIP_CACHE_DIR=$W/pip
say() { print -r -- "$(date +%H:%M:%S) $*" }
N=(npm ci --ignore-scripts --no-audit --no-fund --loglevel=error --registry=https://registry.npmjs.org/ --replace-registry-host=always)
P=(npx -y pnpm@10 install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --store-dir $W/pnpm --config.manage-package-manager-versions=false --config.confirm-modules-purge=false --registry=https://registry.npmjs.org/ --reporter=append-only)
if (( $# )); then D=($@); else D=(); for d in *(/) */*(/); do [[ $d == */(tests|test|fixtures|examples|scripts|third_party|vendor|node_modules) ]] || D+=($d); done; fi
for d in $D; do
  log=$LAB/envs/${d//\//_}
  if [[ -f $d/pnpm-lock.yaml ]]; then (cd $d && $P > $log.log 2>&1); say "$d pnpm $? $(du -sh $d/node_modules 2>/dev/null | cut -f1)"
  elif [[ -f $d/package-lock.json ]]; then
    (cd $d && $N > $log.log 2>&1); r=$?
    if (( r )) && grep -q EALLOWGIT $log.log; then (cd $d && $N --omit=dev > $log.log 2>&1); r="$?, without its development ones: one comes from git"; fi
    say "$d npm $r $(du -sh $d/node_modules 2>/dev/null | cut -f1)"
  fi
  if [[ -f $d/go.mod ]]; then (cd $d && GOTOOLCHAIN=local go mod download > $log-go.log 2>&1); say "$d go $?"; fi
  if [[ -f $d/Cargo.lock ]]; then
    n=$(grep -c '^\[\[package\]\]' $d/Cargo.lock)
    if (( n > 300 )); then say "$d cargo: $n crates, a build does not fit on this disk: left without them"; else (cd $d && cargo fetch --locked > $log-cargo.log 2>&1); say "$d cargo $?"; fi
  fi
  r=(${d}/requirements-dev.txt ${d}/requirements-ci.txt ${d}/requirements.txt ${d}/pyproject.toml); for f in $r; do [[ -f $f ]] && { PYTHONDONTWRITEBYTECODE=1 python3.12 $HERE/pyenv.py $f > $log-py.log 2>&1; say "$f python $? $(tail -1 $log-py.log)"; break; }; done
done
say ENVS-DONE; df -h ~ | tail -1

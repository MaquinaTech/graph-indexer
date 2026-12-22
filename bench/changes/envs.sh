#!/bin/zsh
# envs.sh : the dependencies of the held-out repositories, from their lock files, without running anybody's scripts. The same for every arm.
setopt null_glob; cd ${GI_CHANGES_WORK:-~/.gi-agentic/changes}/repos || exit 1; H=$PWD
say() { print -r -- "$(date +%H:%M:%S) $*" }
P=(npx -y pnpm@10 install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --config.manage-package-manager-versions=false --config.confirm-modules-purge=false --reporter=silent)
for r in *(/); do
  # directories with a lock file of their own, at the top or one below (not the ones of test fixtures)
  for d in $r $r/*(/); do
    [[ $d == */(tests|test|fixtures|examples|scripts|third_party|vendor) ]] && continue
    if [[ -f $d/pnpm-lock.yaml ]]; then (cd $d && $P > $H/../env-${d//\//_}.log 2>&1); say "$d pnpm $? $(du -sh $d/node_modules 2>/dev/null | cut -f1)"
    elif [[ -f $d/package-lock.json ]]; then (cd $d && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error > $H/../env-${d//\//_}.log 2>&1); say "$d npm $? $(du -sh $d/node_modules 2>/dev/null | cut -f1)"; fi
  done
  if [[ -f $r/go.mod ]]; then (cd $r && GOTOOLCHAIN=local go mod download > $H/../env-$r-go.log 2>&1); say "$r go $?"; fi
  if [[ -f $r/Cargo.lock ]]; then
    n=$(grep -c '^\[\[package\]\]' $r/Cargo.lock)
    if (( n > 300 )); then say "$r cargo: $n crates, a build does not fit on this disk: left without them"; else (cd $r && cargo fetch --locked > $H/../env-$r-cargo.log 2>&1); say "$r cargo $?"; fi
  fi
  if [[ -f $r/pyproject.toml || -f $r/requirements.txt ]]; then
    v=$H/venv-$r; uv venv -q --python 3.13 $v 2>/dev/null || uv venv -q $v
    { [[ -f $r/pyproject.toml ]] && (cd $r && uv pip compile -q --no-build --all-extras --all-groups pyproject.toml || uv pip compile -q --no-build --all-extras pyproject.toml || uv pip compile -q --no-build pyproject.toml) } > $v/wanted.txt 2> $H/../env-$r-py.log
    [[ -f $r/requirements.txt ]] && grep -vE '^\s*(-|#|$)' $r/requirements.txt > $v/more.txt || : > $v/more.txt
    VIRTUAL_ENV=$v uv pip install -q --only-binary :all: -r $v/wanted.txt -r $v/more.txt pytest >> $H/../env-$r-py.log 2>&1; say "$r python $? $(du -sh $v | cut -f1), $(ls $v/lib/python*/site-packages | wc -l | tr -d ' ') entries"
  fi
  git -C $r status --porcelain | head -3
done
say ENVS-DONE; df -h ~ | tail -1

#!/bin/bash
# sbx.sh CHECKOUT CMD : runs CMD in CHECKOUT inside the benchmark sandbox (no network, writes only there and in temp dirs)
CK=$(cd "$1" && pwd -P); shift
CACHE=${GI_CHANGES_WORK:-$HOME/.gi-agentic/changes}/sandbox-cache
SB=$(cd "$(dirname "$0")" && pwd -P)/sandbox.sb
mkdir -p "$CACHE/gocache" "$CACHE/tmp"
cd "$CK" && exec /usr/bin/sandbox-exec -D CHECKOUT="$CK" -D HOME="$HOME" -D CACHE="$(cd "$CACHE" && pwd -P)" -f "$SB" /usr/bin/env GOCACHE="$CACHE/gocache" GOFLAGS=-mod=mod GOPROXY=off GOTOOLCHAIN=local HOME="$HOME" GI_IN_SANDBOX=1 bash -c "$*"

#!/bin/bash
# overlap-go.sh <mode> <build> [<build>]: a restart is run from the first build to itself as well, to compare with.
set -euo pipefail
if [ "$1" = carry ]; then node probe/overlap.mjs carry "$2" "$2"; fi
if [ "$1" = lists ]; then for b in "${@:2}"; do node probe/overlap.mjs lists "$b"; done; exit; fi
node probe/overlap.mjs "$@"

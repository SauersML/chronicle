#!/bin/bash
# overlap-go.sh <mode> <build> [<build>]: a restart is run from the first build to itself as well, to compare with.
set -euo pipefail
if [ "$1" = carry ]; then node probe/overlap.mjs carry "$2" "$2"; fi
node probe/overlap.mjs "$@"

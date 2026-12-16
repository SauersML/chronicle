#!/bin/bash
# Temporary: the first length read after a crash. Runs on GitHub only.
set -euo pipefail
here=$PWD/tmp-numbers; files() { python3 "$here/files.py" "$@"; }
joined=$(git rev-parse HEAD~1); w=/tmp/w; b=/tmp/b; mkdir -p "$w" "$b"
git clone -q "$PWD" /tmp/chronicle; cd /tmp/chronicle
git fetch -q https://github.com/anima-research/chronicle.git main refs/tags/v0.6.0:refs/tags/v0.6.0
git fetch -q https://github.com/SauersML/chronicle.git tmp/night-99 host/0.6-sync
for x in "main 4e572fc5b07b37c4f1b3a219bd61c33c581caa7b" "new99 42e6eebe98df78be02eafaa9e778342b3e3f3bfa" "joined $joined" "sync06 af739ef" "v060 v0.6.0"; do
  set -- $x; git checkout -q "$2"; git log -1 --format="BUILDING $1 = %h %s"
  npm ci --silent && npx napi build --platform --release --features napi-bindings
  files build "$b/$1"; git reset -q --hard
done
cd /; files gone /tmp/chronicle; npm install -g bun@1.4.4 --silent; df -h /tmp | tail -1

js() { node --max-old-space-size=6000 "$here/spacing.mjs" "$@"; }
empty() { sync; if [ "$(uname)" = Darwin ]; then sudo purge; else echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null; fi; sleep 2; }
js make $b/main $w/base "base" 147000:278000:0
for v in main new99 joined sync06 v060; do
  files copy $w/base $w/$v; js crash $b/$v $w/$v "$v" 300 || true
done
for v in main new99 joined; do files copy $w/base $w/$v-many; js crash $b/$v $w/$v-many "$v" 10000 || true; done
one() { # round, build, case, store
  files copy $w/$4 $w/run; empty
  MallocLargeCache=0 BUN_JSC_forceRAMSize=68719476736 bun $here/spacing.mjs length $b/$2 $w/run "$1 $4 $3" $3 || echo "ENDED EARLY | $*"
}
for r in "1 main new99 joined sync06 v060" "2 v060 sync06 joined new99 main" "3 joined main v060 new99 sync06"; do
  set -- $r; n=$1; shift
  for v in "$@"; do one $n $v first $v; one $n $v after $v; done
  for v in main new99 joined; do one $n $v first $v-many; done
done

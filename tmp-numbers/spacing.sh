#!/bin/bash
# Temporary: build the versions, make the stores, measure. Runs on GitHub only.
set -euo pipefail
here=$PWD/tmp-numbers; files() { python3 "$here/files.py" "$@"; }
change=$(git rev-parse "$1"); part=$2; w=/tmp/w; b=/tmp/b; mkdir -p "$w" "$b"
[ "$(uname)" = Darwin ] && mac=1 || mac=

if [ "$part" = build ]; then
  git clone -q "$PWD" /tmp/chronicle; cd /tmp/chronicle
  up=https://github.com/anima-research/chronicle.git
  git fetch -q $up main refs/pull/99/head:refs/pr/99 refs/pull/100/head:refs/pr/100 refs/tags/v0.6.0:refs/tags/v0.6.0
  one() {
    git log -1 --format="BUILDING $1 = %h %s"
    npm ci --silent && npx napi build --platform --release --features napi-bindings
    files build "$b/$1"; git reset -q --hard
  }
  git checkout -q "$P99"; one p99
  git cherry-pick -n "$change"; one p99change
  git checkout -q 4e572fc5b07b37c4f1b3a219bd61c33c581caa7b; one main
  git checkout -q "$change"; one change
  git checkout -q 3bc3a24; one p100
  git checkout -q v0.6.0; one v060
  cd /; files gone /tmp/chronicle; npm install -g bun@1.4.4 --silent
  df -h /tmp | tail -1; exit
fi

js() { node --expose-gc --max-old-space-size=6000 "$here/spacing.mjs" "$@" || echo "ENDED EARLY | $*"; }
empty() { sync; if [ $mac ]; then sudo purge; else echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null; fi; sleep 2; }

if [ "$part" = busy ]; then
  js make $b/main $w/base "base" 100000:100000:0
  for r in "1 main change p99 p99change" "2 p99change p99 change main" "3 change p99change main p99"; do
    set -- $r; n=$1; shift
    for x in "$@"; do files copy $w/base $w/busy; js busy $b/$x $w/busy "$n $x" 105000; done
  done
  # Does 0.6.0 read what the change wrote, and does the change read what 0.6.0 then adds?
  files copy $w/base $w/old; js busy $b/change $w/old "- change, for 0.6.0" 30000
  js same $b/change $w/old "change"; js same $b/v060 $w/old "0.6.0"; js same $b/main $w/old "main"
  js same $b/v060 $w/old "0.6.0 after its own write" write; js same $b/change $w/old "change after 0.6.0's write"
  files gone $w/base $w/busy $w/old
  # A list already past the new limit: 278,000 items, 131,000 changes. The first write after an upgrade.
  js make $b/main $w/past "past" 147000:278000:0
  for n in 1 2 3; do
    files copy $w/past $w/first; js first $b/main $w/first "$n main, no snapshot due" append
    files copy $w/past $w/first; js first $b/main $w/first "$n main, asked for one" forced
    files copy $w/past $w/first; js first $b/change $w/first "$n change" append
  done
  files gone $w/past $w/first
fi

if [ "$part" = cold ]; then
  # Linux: a log that fits in the 16 GB of memory. macOS: about twice its 7 GB.
  filler=50000; [ $mac ] && filler=105000
  js make $b/main $w/old "written by main" 147000:278000:$filler
  js make $b/change $w/new "written by the change" 147000:278000:$filler
  bun $here/spacing.mjs cold $b/p100 $w/old "0 old p100" 277999; bun $here/spacing.mjs cold $b/p100 $w/new "0 new p100" 277999
  df -h /tmp | tail -1
  for x in "1 old main" "1 new main" "1 old p100" "1 new p100" "2 new p100" "2 old p100" "2 new main" "2 old main" "3 old p100" "3 new main" "3 old main" "3 new p100"; do
    set -- $x; empty; BUN_JSC_forceRAMSize=68719476736 bun $here/spacing.mjs cold $b/$3 $w/$2 "$x" 277999 || echo "ENDED EARLY | $x"
  done
fi

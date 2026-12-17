# The Mac's part of saves.yml: 'why' (about 40 minutes) or 'rule' (about 130). Every case gets a fresh clone of the store.
set -eu
sw_vers -productVersion; sysctl -n hw.memsize
bun add @animalabs/chronicle@0.6.0
P=node_modules/@animalabs/chronicle/chronicle.darwin-arm64.node
cp $P plain.node; NEW=$(find with99 -name '*darwin-arm64*.node' | head -1); shasum -a 256 plain.node "$NEW"
export BUN_JSC_forceRAMSize=68719476736
T=$RUNNER_TEMP; N=0
PRE=860 bun saves.mjs build $T/due; PRE=920 bun saves.mjs build $T/done

one() { # build, store, 'asis' or 'cache0', mode, seconds, round
  if [ $1 = plain ]; then cp plain.node $P; else cp "$NEW" $P; fi
  N=$((N + 1)); cp -c -R $T/$2 $T/run-$N
  if [ $3 = cache0 ]; then export MallocLargeCache=0; else unset MallocLargeCache; fi
  W=no; if [ $2 = due ]; then W=yes; fi
  SECS=$5 WANT=$W BUILD="$1 $2 $3 round$6" bun saves.mjs $4 $T/run-$N || echo "FAILED $1 $2 $3 round $6"
}

if [ $1 = why ]; then
  for r in 1 2; do
    for b in with99 plain; do RELIEF=1 one $b due cache0 why 260 $r; done
    for b in plain with99; do one $b due cache0 why 260 $r; done
  done
else
  for r in 1 2 3 4 5; do
    order="with99 plain"; if [ $((r % 2)) = 0 ]; then order="plain with99"; fi
    for c in "due cache0" "done cache0" "done asis"; do for b in $order; do one $b $c copy 240 $r; done; done
  done
fi

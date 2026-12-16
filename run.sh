set -u
T=$RUNNER_TEMP; P=$GITHUB_WORKSPACE/probe; n() { node "$P/$1.mjs" "${@:2}" 2>>"$GITHUB_WORKSPACE/noise.log" || echo "RESULT PHASE-FAILED $*"; }
n formats inst r1 head
for w in inst r1 head; do
  n write $w $T/$w
  cp -r $T/$w $T/$w-same;  n try $w $T/$w-same "A. $w store, untouched"
  cp -r $T/$w $T/$w-raw;   n try main $T/$w-raw "B. $w store, untouched"
  cp -r $T/$w $T/$w-up;    n try head $T/$w-up "C. $w store, untouched" present; n try head $T/$w-up "C2. the same again"
  cp -r $T/$w $T/$w-one;   n clear $w $T/$w-one null "main|agents/wren"; n try main $T/$w-one "D. $w store, one slot of four null"; n moves main $T/$w-one "D. $w store, one slot of four null"
  cp -r $T/$w $T/$w-null;  n digest $w $T/$w-null before; K=$P/clear-kvunified-receipts.mjs
  for c in "" "--apply $T/$w-old.json"; do node $K $GITHUB_WORKSPACE/b/$w $T/$w-null $c 2>&1 | sed "s/^/RESULT recipe ($w store${c:+, --apply}): /"; n digest $w $T/$w-null "after${c:+ --apply}"; done
  node $K $GITHUB_WORKSPACE/b/$w $T/$w-null --apply $T/$w-old2.json 2>&1 | sed "s/^/RESULT recipe ($w store, --apply again): /"; node $K $GITHUB_WORKSPACE/b/$w $T/nowhere 2>&1 | grep -m1 Error | sed "s/^/RESULT recipe (no such store): /"
  cp -r $T/$w $T/$w-held; node $P/hold.mjs $w $T/$w-held 2>/dev/null & for i in $(seq 50); do [ -e $T/$w-held.held ] && break; sleep 0.2; done
  node $K $GITHUB_WORKSPACE/b/$w $T/$w-held --apply $T/$w-held.json 2>&1 | grep -E "Error|cleared|to clear" | head -3 | sed "s/^/RESULT recipe ($w store, held open by another process): /"; wait
  n try main $T/$w-null "E. $w store, all four null"; n moves main $T/$w-null "E. $w store, all four null"
  n try main $T/$w-null "F. $w store, all four null, presenting" present; n try main $T/$w-null "F2. the same again"
  for r in inst r1 head; do cp -r $T/$w-null $T/$w-back-$r; n try $r $T/$w-back-$r "G. $w store, null, main wrote, back on $r" present; n try $r $T/$w-back-$r "G2. the same again"; n try head $T/$w-back-$r "G3. and then on head"; done
  cp -r $T/$w $T/$w-v2;    n clear $w $T/$w-v2 v2; n try main $T/$w-v2 "H. $w store, all four rewritten as format 2" present; n try main $T/$w-v2 "H2. the same again"
done
n moves head $T/head "I. head store"
n af af-head $T/af write "J. framework on #511 writes"
cp -r $T/af $T/af-1; cp $T/af.ids $T/af-1.ids; n af af-head $T/af-1 open "J1. framework on #511"
cp -r $T/af $T/af-2; cp $T/af.ids $T/af-2.ids; n af af-main $T/af-2 open "J2. framework on main, not cleared"
cp -r $T/af $T/af-3; cp $T/af.ids $T/af-3.ids; node $P/clear-kvunified-receipts.mjs $GITHUB_WORKSPACE/b/main $T/af-3 --apply $T/af-3.json | sed "s/^/RESULT J3 recipe: /"; n af af-main $T/af-3 open "J3. framework on main, cleared"
mkdir -p $T/cost; n cost write $T/cost
for m in stay null v2; do cp -r $T/cost $T/cost-$m; done
for m in null v2; do for s in $T/cost-$m/stop*[0-9]; do n clear head $s $m >/dev/null; done; done
n cost run head "stay on #511" $T/cost-stay; n cost run main "null, then main" $T/cost-null; n cost run main "format 2, then main" $T/cost-v2
export EPS=0; mkdir -p $T/c0; n cost write $T/c0; for m in stay null v2; do cp -r $T/c0 $T/c0-$m; done
for m in null v2; do for s in $T/c0-$m/stop*[0-9]; do n clear head $s $m >/dev/null; done; done
n cost run head "adoptEpsilon 0: stay on #511" $T/c0-stay | grep COST; n cost run main "adoptEpsilon 0: null, then main" $T/c0-null | grep COST; n cost run main "adoptEpsilon 0: format 2, then main" $T/c0-v2 | grep COST
echo NOISE; grep -vE "^\[plan-vs-actual\]|^\[autobiographical\] (compress|merge)" $GITHUB_WORKSPACE/noise.log | cut -c1-260 | sort | uniq -c | sort -rn | head -25

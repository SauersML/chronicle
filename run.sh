set -u
T=$RUNNER_TEMP; P=$GITHUB_WORKSPACE/probe
af() { node "$P/af.mjs" "$@" 2>$T/af.err || { echo "RESULT PHASE-FAILED $*"; grep -vE "^\[" $T/af.err | tail -15; }; }
af af-head $T/af write "J. framework on #511 writes"
for k in 1 2 3; do cp -r $T/af $T/af-$k; cp $T/af.ids $T/af-$k.ids; done
af af-head $T/af-1 open "J1. framework on #511"
af af-main $T/af-2 open "J2. framework on main, not cleared"
node $P/clear-kvunified-receipts.mjs $GITHUB_WORKSPACE/b/main $T/af-3 --apply $T/af-3.json | sed "s/^/RESULT J3 script: /"
af af-main $T/af-3 open "J3. framework on main, cleared"

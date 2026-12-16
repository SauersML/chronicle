set -u
T=$RUNNER_TEMP; P=$GITHUB_WORKSPACE/probe
n() { node "$P/$1.mjs" "${@:2}" 2>$T/err; local c=$?; [ $c = 0 ] || { echo "RESULT PHASE-FAILED ($c) $*"; tail -15 $T/err; }; return $c; }
# fin <stopped store> <copy> <build> <label> [clear]
fin() { cp -r $T/$1 $T/$2; cp $T/$1.stop.json $T/$2.stop.json
  [ -z "${5:-}" ] || node $P/clear-kvunified-receipts.mjs $GITHUB_WORKSPACE/b/inst $T/$2 --apply $T/$2.old.json | grep -E "to clear|left on" | sed "s/^/RESULT $4 | clearing script: /"
  n queue finish $3 $T/$2 "$4"; }
n queue selftest || exit 1
n write inst $T/s | grep -v "RESULT slots"
cp -r $T/s $T/A; n queue stop inst $T/A || exit 1
cp -r $T/s $T/B; n queue stop head $T/B || exit 1
fin A A1 inst "A1 the installed build takes up its own"
fin A A2 head "A2 #511 takes up the installed build's"
fin A A3 main "A3 the script, then main, takes up the installed build's" clear
fin B B1 head "B1 #511 takes up its own"
fin B B2 inst "B2 the installed build takes up #511's"
fin B B3 main "B3 the script, then main, takes up #511's" clear
n queue compare $T/A1 $T/A2 "A1 and A2"; n queue compare $T/A1 $T/A3 "A1 and A3"; n queue compare $T/B1 $T/B2 "B1 and B2"; n queue compare $T/B1 $T/B3 "B1 and B3"
# A copy of #511 that forgets the queue when it opens: the check must see it.
B=$GITHUB_WORKSPACE/b; cp -r $B/head $B/broken; F=$B/broken/dist/src/strategies/autobiographical.js
python3 - "$F" <<'PY'
import sys
f = sys.argv[1]; t = open(f).read(); a = 'this.mergeQueue = this.readableMergeQueue(entries, keptIds);'
assert t.count(a) == 1, t.count(a)
open(f, 'w').write(t.replace(a, 'this.mergeQueue = [];'))
PY
fin A A4 broken "A4 a copy of #511 that forgets the queue"

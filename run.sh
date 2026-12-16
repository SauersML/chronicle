#!/bin/bash
# run.sh OLD/index.js NEW/index.js OUT: writes the four stores, reads them with a reader of its own, then with both builds.
set -euo pipefail
OLD=$1 NEW=$2 OUT=$3
mkdir -p "$OUT/stores" "$OUT/copies"
for w in old new; do
  P=$OLD; [ $w = new ] && P=$NEW
  node make.mjs "$P" "$OUT/stores/$w-close" close
  node make.mjs "$P" "$OUT/stores/$w-kill" kill || test $? -eq 137   # its own SIGKILL
done
# through chronicle, each time on a fresh copy: 0.6.0 and the build must see the same in all four
for s in old-close old-kill new-close new-kill; do
  for r in old new; do
    P=$OLD; [ $r = new ] && P=$NEW
    cp -R "$OUT/stores/$s" "$OUT/copies/$s-$r"
    node read.mjs "$P" "$OUT/copies/$s-$r" > "$OUT/$s-read-by-$r.json"
  done
done
sha256sum "$OUT"/*.json | awk '{print $1}' | sort | uniq -c
[ "$(sha256sum "$OUT"/*.json | awk '{print $1}' | sort -u | wc -l)" = 1 ] && echo "SAME: both builds see the same in all four stores" || echo "NOT THE SAME"
head -c 900 "$OUT/new-kill-read-by-old.json"; echo
# chronicle 0.6.0's own tools that read the log
for s in old-kill new-kill; do
  python3 -I v060/tools/trim-records-log.py "$OUT/stores/$s/records.log" | grep -v last_ts
  python3 -I v060/tools/scan-delta-poison.py "$OUT/stores/$s" | tail -3 || true
done
python3 check.py "$OUT/stores"
[ "$(sha256sum "$OUT"/*.json | awk '{print $1}' | sort -u | wc -l)" = 1 ]

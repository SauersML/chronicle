#!/bin/bash
# Made-up data only. Needs sudo, to drop the disk cache.
set -e
P=target/release/examples/cold_list
D=$(mktemp -d)
$P copies
for shape in "17500 14000 20000 0" "17500 14000 20000 10000" "278000 900 2000 0" "20000 5000 5000 0" "278000 900 2000 10000"; do
  for kind in append_log list; do
    S="$D/$kind-${shape// /-}"
    $P write $kind $shape "$S"
    for what in open tail whole; do $P $what "$S"; done
    $P opening "$S"
    if [ $kind = list ]; then
      set -- $shape
      for threads in 1 4 16; do $P raw $threads $1 $2 "$S"; done
    fi
    df -h "$D" | tail -1
    python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$S"
  done
done

set -e
A=$PWD/$1/target/release/examples/aged
cold() { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; }
write() {
  echo "== $1: $2 turns, a sync every $4"
  SYNC_EVERY=$4 LD_PRELOAD=$PWD/io.so timeout 1200 "$A" write "$PWD/s-$1-$2-$4" "$2" "$3"
  (cd "s-$1-$2-$4" && find . -type f -not -name '*.lock' -printf '%f %s\n' | sort -k2 -n -r | head -8 | tr '\n' ';'); echo
}

if [ "$1" = v081 ]; then write v081 5000 whole 100; write v081 5000 whole 1; exit; fi
write common 5000 once 100
write common 5000 once 1
write common 20000 once 100
write common 20000 once 1
write common 80000 once 100
write common 80000 once 1
for n in 1 2 3; do cold; LD_PRELOAD=$PWD/io.so "$A" open "$PWD/s-common-80000-1"; done
echo "== warm"; "$A" open "$PWD/s-common-80000-1"

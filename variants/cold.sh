# One store by each writer, read cold by each reader. $1: the folder for the stores.
set -u
for v in main ahead stretch; do cp variants/$v.rs.txt src/state/manager.rs; touch src/lib.rs
  CARGO_TARGET_DIR=t-$v cargo build --release --example cold_list 2>&1 | grep -E '^error|warning: unused' ; done
read_cold() { mkfifo pipe-$1 2>/dev/null; ./t-$1/release/examples/cold_list read "$2" < pipe-$1 > out-$1 & exec 3> pipe-$1
  while ! grep -q opened out-$1; do sleep 0.5; done
  sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; echo go >&3; exec 3>&-; wait; grep read out-$1 | sed "s/^/    read by $1: /"; }
for shape in "20000 0" "20000 4000" "20000 20000" "60000 4000"; do for w in main stretch; do
  echo "== written by $w"; ./t-$w/release/examples/cold_list build "$1/s-$w" $shape
  for r in main ahead; do read_cold $r "$1/s-$w"; read_cold $r "$1/s-$w"; done
  python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$1/s-$w"; done; done

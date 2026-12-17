# One store by each rule, read from an empty disk cache by today's read and by the one that loads the stretch first.
# $1: the folder for the stores. $2: edits or appends. $3: bytes of other records beside each change.
set -u
for v in main long ahead stretch nodelta; do cp variants/$v.rs.txt src/state/manager.rs; touch src/lib.rs
  CARGO_TARGET_DIR=t-$v cargo build --release --example cold_list 2>&1 | grep -E '^error|warning: unused' ; done
echo "disk, in order:"; dd if=/dev/zero of="$1/x" bs=1M count=2000 conv=fsync 2>/dev/null; echo 3 | sudo tee /proc/sys/vm/drop_caches >/dev/null
dd if="$1/x" of=/dev/null bs=1M 2>&1 | tail -1
read_cold() { python3 - "$1" "$2" <<'PY'
import subprocess, sys
p = subprocess.Popen([f'./t-{sys.argv[1]}/release/examples/cold_list', 'read', sys.argv[2]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
assert p.stdout.readline().strip() == 'opened'
subprocess.run('sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null', shell=True, check=True)
p.stdin.write('go\n'); p.stdin.flush()
for line in p.stdout: print(f'    read by {sys.argv[1]}:', line.strip())
PY
}
gone() { python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$1"; }
one() { echo "== $2 $3, $4 bytes beside each, rule $1"; ./t-$1/release/examples/cold_list build "$W/s" "$2" "$3" "$4"
  for r in main ahead main ahead; do read_cold $r "$W/s"; done; gone "$W/s"; }
W=$1
echo "#### just before the next copy under today's rules (the same store for all of them)"
one main "$2" 16300 "$3"
echo "#### after 60,000 changes"
for w in main long stretch; do one $w "$2" 60000 "$3"; done
if [ "$2" = appends ]; then one nodelta "$2" 60000 "$3"; fi

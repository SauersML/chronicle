# One store by each rule, read from an empty disk cache by today's read, by the one that loads the stretch first (ahead) and by
# the one that loads by gaps (back). $1: the folder for the stores. $2: edits or appends. $3: bytes of other records beside each change.
set -u
for v in main long ahead stretch nodelta back; do bash variants/use.sh $v
  CARGO_TARGET_DIR=t-$v cargo build --release --example cold_list 2>&1 | grep -E '^error|^  *-->|^warning: unused' ; done
python3 - "$1/x" <<'PY'
import os, subprocess, sys, time
with open(sys.argv[1], 'wb') as f:
    for _ in range(2000): f.write(os.urandom(1 << 20))
    f.flush(); os.fsync(f.fileno())
subprocess.run(['bash', 'variants/empty-cache.sh'], check=True)
t = time.time()
with open(sys.argv[1], 'rb', buffering=0) as f:
    while f.read(1 << 20): pass
print(f'disk, in order: {2000 * 1.048576 / (time.time() - t):.0f} MB/s')
subprocess.run(['bash', 'variants/empty-cache.sh'], check=True)
import random
t = time.time()
with open(sys.argv[1], 'rb', buffering=0) as f:
    for i in range(2000):
        f.seek((2000 - i) * 1_000_000 + random.randrange(4096)); f.read(200)
print(f'disk, one read by itself, going back: {(time.time() - t) / 2000 * 1000:.2f} ms')
os.remove(sys.argv[1])
PY
read_cold() { python3 - "$1" "$2" <<'PY'
import subprocess, sys
p = subprocess.Popen([f'./t-{sys.argv[1]}/release/examples/cold_list', 'read', sys.argv[2]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
assert p.stdout.readline().strip() == 'opened'
subprocess.run(['bash', 'variants/empty-cache.sh'], check=True)
p.stdin.write('go\n'); p.stdin.flush()
for line in p.stdout: print(f'    read by {sys.argv[1]}:', line.strip())
PY
}
gone() { python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$1"; }
one() { echo "== $2 $3, $4 bytes beside each, rule $1"; ./t-$1/release/examples/cold_list build "$W/s" "$2" "$3" "$4"
  for r in main ahead back main ahead back; do read_cold $r "$W/s"; done; gone "$W/s"; }
W=$1
echo "#### just before the next copy under today's rules (the same store for all of them)"
one main "$2" 16300 "$3"
echo "#### after 60,000 changes"
for w in main long stretch; do one $w "$2" 60000 "$3"; done
if [ "$2" = appends ]; then one nodelta "$2" 60000 "$3"; fi

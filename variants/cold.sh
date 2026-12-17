# First reads from an empty disk cache, by today's reading (main) and by a log that loads ahead by gaps (back).
# $1: the folder for the stores.
set -u
for v in main stretch back; do bash variants/use.sh $v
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
  for r in main back main back main back; do read_cold $r "$W/s"; done; gone "$W/s"; }
W=$1
echo "#### a table of 120 kB as the patches would leave it: 256 changes"
export COLD_ENTRIES=8
for beside in 7000 200000; do one main edits 256 $beside; done
unset COLD_ENTRIES
echo "#### a list of 260 MB with 20,000 changes behind its last copy"
for beside in 0 4000 20000; do one stretch edits 20000 $beside; done

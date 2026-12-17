set -e
cargo build --release --example open_age 2>&1 | tail -3
P=$PWD/target/release/examples/open_age
[ -x "$P" ] || P=$CARGO_TARGET_DIR/release/examples/open_age
W=$PWD/made-up-stores
mkdir -p "$W"
one() {
  "$P" make "$W/$1" $2 $3 $4 $5 $KIND
  # COLD=1: the first open finds nothing in the system's cache, the program's own file included.
  if [ -n "$COLD" ]; then sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; fi
  "$P" open "$W/$1"
}
one a 500000 100 1 5000
one b 2000000 100 1 5000
one c 5000 2000 14 5000
one d 5000 20000 14 5000
one e 5000 100 1 100000
one f 5000 100 1 400000

set -e
# TURNS and N come from the caller
cat > cold.py <<'PY'
import os, sys
for top in sys.argv[1:]:
    for d, _, files in os.walk(top):
        for f in files:
            fd = os.open(os.path.join(d, f), os.O_RDONLY)
            os.fsync(fd); os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED); os.close(fd)
PY
mkdir old081
curl -sSL https://codeload.github.com/SauersML/chronicle/tar.gz/4e572fc5b07b37c4f1b3a219bd61c33c581caa7b | tar xz --strip-components=1 -C old081
cp examples/aged.rs old081/examples/ 2>/dev/null || { mkdir -p old081/examples; cp examples/aged.rs old081/examples/; }
CARGO_TARGET_DIR=$PWD/target-old cargo build --release --example aged --manifest-path old081/Cargo.toml 2>&1 | tail -3
CARGO_TARGET_DIR=$PWD/target-p cargo build --release --examples 2>&1 | tail -3
OLD=$PWD/target-old/release/examples/aged; NEW=$PWD/target-p/release/examples/aged; CONV=$PWD/target-p/release/examples/convert
sha256sum $OLD $NEW
size() { du -sb --apparent-size $1 | cut -f1; }
echo "== proof: a small store of 0.8.1, every moment of every state on every branch"
$OLD write s 400 whole; $OLD values s 0 > s.txt; cat s.txt
$CONV patches 2 256 s sp; $NEW values sp 0 > sp.txt; cat sp.txt
$NEW more sp 20 once; $CONV share sp; $NEW values sp 0 > more.txt
$CONV whole sp sb; $OLD values sb 0 > sb.txt; cat sb.txt
same() { [ "$(head -1 $1)" = "$(head -1 $2)" ] && echo "SAME $1 $2" || echo "DIFFERENT $1 $2"; }
same s.txt sp.txt; same more.txt sb.txt
echo "== ended states, read by 0.8.1 once they are back"
$PWD/target-p/release/examples/ended_jobs e 4
IDS=$(for j in 0 1 2 3; do for s in table patched list; do echo job/$j/$s; done; done)
$NEW values e 0 $IDS > e.txt; cat e.txt
$CONV patches 2 256 e ep; $NEW values ep 0 $IDS > ep.txt; same e.txt ep.txt
$CONV whole ep eb; $OLD values eb 0 $IDS > eb.txt; same e.txt eb.txt
echo "== 0.8.1 writes"; $OLD write o $TURNS whole; echo "o $(size o)"
sha256sum o/records.log o/state.bin o/branches.bin o/MANIFEST > before.txt
for F in "2 256"; do
  T=p-$(echo $F | tr ' ' -)
  echo "== $F"; $CONV patches $F o $T; echo "$T $(size $T)"
  $CONV share $T | head -1; $NEW open $T > /dev/null
  python3 cold.py $T; echo cold; $NEW open $T; echo warm; $NEW open $T
done
echo "== source unchanged"; sha256sum -c before.txt
python3 cold.py o; echo "0.8.1 cold"; $OLD open o; echo warm; $OLD open o
P=p-2-256
echo "== values"; $OLD values o $N; $NEW values $P $N
echo "== back"; $CONV whole $P b; cmp o/records.log b/records.log && echo "same bytes"; $OLD values b $N
echo "== 0.8.1 on patches"; $OLD open $P 2>&1 | head -5 || true
echo "== 0.6.0 on patches"
mkdir old060
curl -sSL https://codeload.github.com/SauersML/chronicle/tar.gz/d2e95c558953729692405f1ca6329593180261a8 | tar xz --strip-components=1 -C old060
mkdir -p old060/examples
cat > old060/examples/refuse.rs <<'RS'
use chronicle::{Store, StoreConfig};
fn main() {
    let path = std::env::args().nth(1).unwrap().into();
    match Store::open_or_create(StoreConfig { path, blob_cache_size: 10, create_if_missing: true }) {
        Ok(_) => println!("OPENED"),
        Err(error) => println!("refused: {error}"),
    }
}
RS
CARGO_TARGET_DIR=$PWD/target-060 cargo run --release --example refuse --manifest-path old060/Cargo.toml $PWD/$P 2>&1 | tail -3 || true
CARGO_TARGET_DIR=$PWD/target-060 cargo run --release --example refuse --manifest-path old060/Cargo.toml $PWD/b 2>&1 | tail -1 || true
echo "== go on in patches, then back"
$CONV share $P
cp -r $P m; $NEW more m 200 once
$CONV whole m mb; $NEW values m $N; $OLD values mb $N
echo "== live from the start"; $NEW write l $TURNS once; echo "l $(size l)"; ls -l l | cut -c20-; $CONV share l; $NEW values l $N > l.txt; cat l.txt
$CONV whole l lb; $OLD values lb $N > lb.txt; cat lb.txt; same l.txt lb.txt
echo "== how long a cold read of one table takes, by the patches it stands on"
for n in 256 1000 2857; do
  $OLD line line-$n $n; $CONV patches 1000000 100000 line-$n lp-$n > /dev/null
  echo "$n patches"; $NEW read lp-$n
  for i in 1 2 3; do python3 cold.py lp-$n; $NEW read lp-$n; done
  echo warm; $NEW read lp-$n; $OLD read line-$n
done

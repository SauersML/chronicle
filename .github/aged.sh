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
echo "== 0.8.1 writes"; $OLD write o $TURNS snapshot; echo "o $(size o)"
sha256sum o/records.log o/state.bin o/branches.bin o/MANIFEST > before.txt
for F in "1 1000000" "2 1000000" "4 1000000" "2 256" "4 256" "4 1000"; do
  T=p-$(echo $F | tr ' ' -)
  echo "== $F"; $CONV patches $F o $T; echo "$T $(size $T)"
  python3 cold.py $T; echo cold; $NEW open $T; echo warm; $NEW open $T
done
echo "== source unchanged"; sha256sum -c before.txt
python3 cold.py o; echo "0.8.1 cold"; $OLD open o; echo warm; $OLD open o
P=p-2-256
echo "== record check"; $CONV check o $P
echo "== values"; $OLD values o $N; $NEW values $P $N
echo "== back"; $CONV whole $P b; cmp o/records.log b/records.log && echo "same bytes"; $OLD values b $N
echo "== 0.8.1 on patches"; $OLD open $P 2>&1 | head -5 || true
echo "== go on in patches, then back"
cp -r $P m; $NEW more m 200 > more1.txt; cat more1.txt
$CONV whole m mb; $NEW values m $N; $OLD values mb $N
echo "== live from the start"; $NEW write l $TURNS patch; echo "l $(size l)"; $NEW values l $N

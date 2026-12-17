# attack.sh FOLDER TESTS [--release]: runs these tests there and prints what counts
cd "$1"
# Each version builds in a folder of its own: with a shared one, cargo ran one version's program for another.
export CARGO_TARGET_DIR="$PWD/target"
echo "BUILD $1 $(git rev-parse --short HEAD) $2 ${3:-debug}"
code=0
cargo test ${3:-} --lib -- compiled_from "$2" $([ "$2" = attack:: ] && echo "--skip headers_under --skip read_times --skip header_tool --skip lock_held") --nocapture --test-threads ${THREADS:-4} > out.txt 2>&1 || code=$?
grep -E '^error|^ +-->' -A6 out.txt | head -80
grep -vE '^warning|Compiling' out.txt | grep -E 'ATTACK|COMPILED|^test |panicked|assertion|left:|right:|test result|seed|WRONG|FURTHER|goes on|logged in' | sort | uniq -c | cut -c1-2600 | head -600
grep -A4 panicked out.txt | cut -c1-600 | head -60
grep -qF "COMPILED FROM $PWD" out.txt || { echo "THIS IS ANOTHER VERSION'S PROGRAM"; code=1; }
echo "EXIT $code"
exit $code

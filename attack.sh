# attack.sh FOLDER TESTS [--release]: runs these tests there and prints what counts
cd "$1"
echo "BUILD $1 $(git rev-parse --short HEAD) $2 ${3:-debug}"
code=0
cargo test ${3:-} --lib "$2" -- $([ "$2" = attack:: ] && echo "--skip headers_under --skip read_times") --nocapture --test-threads 4 > out.txt 2>&1 || code=$?
grep -E '^error|^ +-->' -A6 out.txt | head -80
grep -vE '^warning|Compiling' out.txt | grep -E 'ATTACK|^test |panicked|assertion|left:|right:|test result|seed' | sort | uniq -c | cut -c1-2600 | head -120
echo "EXIT $code"
exit $code

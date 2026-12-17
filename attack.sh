# attack.sh FOLDER [--release]: runs the attacks there and prints what counts
cd "$1"
echo "BUILD $1 $(git rev-parse --short HEAD) ${2:-debug}"
code=0
cargo test ${2:-} --lib attack:: -- --nocapture --test-threads 4 > out.txt 2>&1 || code=$?
grep -E '^error|^ +-->' -A6 out.txt | head -60
grep -vE '^warning|Compiling' out.txt | grep -E 'ATTACK|^test |panicked|assertion|left:|right:|test result|seed' | sort | uniq -c | cut -c1-900 | head -60
echo "EXIT $code"
exit $code

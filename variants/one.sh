# $1: the variant. Its own tests, the costs, the whole suite, and the old releases.
set -u
cp variants/$1.rs.txt src/state/manager.rs
cargo test --release --test full_snapshot_pays 2>&1 | grep -E '^test |^error|panicked|copies|copied|bytes of them'
cargo run --release --example full_copy_cost 2>&1 | grep -vE 'Compiling|Finished|Running|Download'
echo "== whole suite"; cargo test --release --no-fail-fast 2>&1 | grep -E '^test result|FAILED|^error|panicked' | sort | uniq -c
echo "== old releases"; cd variants/readers && cargo run --release 2>&1 | grep -E 'by|here|again|^error|panicked' | grep -v Compiling

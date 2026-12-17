# Builds src/ as it is, but for lines on stderr that count what is stored again, and measures.
set -e
sed -i 's/let read = |patch| with_text(log, own, patch).ok();/let read = |patch| with_text(log, own, patch).map_err(|error| eprintln!("[again] {error}")).ok();/' src/state/logged_text.rs
sed -i 's/apply(old, &\[read(patch.clone())?\]).is_ok_and(|value| value == new).then_some(patch)/{ let same = apply(old, \&[read(patch.clone())?]).is_ok_and(|value| value == new); if !same { eprintln!("[again] other bytes"); } same.then_some(patch) }/' src/state/patch.rs
test "$(cat src/state/logged_text.rs src/state/patch.rs | grep -c '\[again\]')" = 2
if grep -q 'fn alone' src/state/logged_text.rs; then
  sed -i 's/out.add(if keep { step } else { text.clone() });/if let (PatchStep::From { len, .. }, false) = (\&step, keep) { eprintln!("[rest] {len}"); } &/' src/state/logged_text.rs
  test "$(grep -c '\[rest\]' src/state/logged_text.rs)" = 1
fi
npx napi build --platform --release --features napi-bindings 2>&1 | tail -1
node from.mjs "$@" 2>said.txt || { grep -v '^\[rest\]' said.txt | tail -30; exit 1; }
echo "what was stored again, by life:"
awk -f rests.awk said.txt
grep -v '^\[life\]\|^\[rest\]' said.txt | sort | uniq -c | head -5 || true

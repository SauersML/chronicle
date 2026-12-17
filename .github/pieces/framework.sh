set -eo pipefail
bodies() { node --test --test-timeout=120000 dist/test/inference-log-bodies.test.js; }

if [ "$1" = "suite on chronicle 0.6.0" ]; then
  node scripts/install-dependency-floors.mjs plan | tee plan.txt
  LEG="$(sed -n 's/^legs=//p' plan.txt | jq -c '.[0]')" node scripts/install-dependency-floors.mjs install
else
  npm install
fi
npm ls --depth=0 || true
npm run build

if [ "$1" != bodies ]; then
  bodies
  node scripts/test-as-ci.mjs
  exit
fi

bodies
echo "== with whole bodies the new test has to fail"
cp dist/src/framework.js good.js
sed -i 's/{ chunked: true }/{ chunked: false }/' dist/src/framework.js
if cmp -s good.js dist/src/framework.js; then echo "nothing was changed"; exit 1; fi
if bodies > red.txt; then echo "it passed"; exit 1; fi
grep -E '^(✔|✖|ok|not ok)|added' red.txt | head -8
cp good.js dist/src/framework.js

mkdir made-up
echo "== Node"
WORK_DIR="$PWD/made-up" node measure.mjs
echo "== Bun"
TURNS=40 WORK_DIR="$PWD/made-up" bun measure.mjs

#!/bin/bash
# overlap-builds.sh run|carry <build> [<build>]: only the builds this job needs, under b/.
set -euo pipefail
cd "$GITHUB_WORKSPACE"
git clone -q https://github.com/anima-research/context-manager.git src
cd src
git fetch -q origin refs/pull/511/head refs/pull/538/head refs/pull/540/head
mkdir -p ../b
for b in "${@:2}"; do
  case $b in
    inst) at=v0.25.1 ;;
    main) at=72f5d9ff66aae1577adda15aeb821b7ae22458b5 ;;
    p538) at=5a07c389d75e42f40a0470088f9f3cd65ba9d3da ;;
    p540) at=11e067205502f16b4088b345efc1fbd10dc2a0e6 ;;
  esac
  git worktree add -q --detach "../b/$b" "$at"
  cd "../b/$b"
  if [ "$b" = inst ]; then git apply --3way "$GITHUB_WORKSPACE/probe/installed.patch"; fi
  npm ci --no-audit --no-fund > /dev/null 2>&1
  test -f dist/src/index.js
  echo "RESULT build $b $(git rev-parse --short HEAD)"
  cd ../../src
done

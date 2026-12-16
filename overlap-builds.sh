#!/bin/bash
# overlap-builds.sh run|carry <build> [<build>]: only the builds this job needs, under b/.
set -euo pipefail
cd "$GITHUB_WORKSPACE"
git clone -q https://github.com/anima-research/context-manager.git src
cd src
git fetch -q origin refs/pull/511/head refs/pull/530/head refs/pull/538/head refs/pull/540/head
git fetch -q origin 687649c34bbb7fe39eabc361b9bcbc8e2ebe7fd4 f21b50e2e529699a4c69bc0105b540af43588ff4 e89ef44f7af402a4e99ca44d26ba03ae98da9b8c
mkdir -p ../b
for b in $(printf '%s\n' "${@:2}" | sort -u); do
  case $b in
    inst) at=v0.25.1 ;;
    main) at=72f5d9ff66aae1577adda15aeb821b7ae22458b5 ;;
    ER|p538|p538a|p538a530) at=5a07c389d75e42f40a0470088f9f3cd65ba9d3da ;;
    f21) at=f21b50e2e529699a4c69bc0105b540af43588ff4 ;;
    e89) at=e89ef44f7af402a4e99ca44d26ba03ae98da9b8c ;;
    687) at=687649c34bbb7fe39eabc361b9bcbc8e2ebe7fd4 ;;
    p540) at=11e067205502f16b4088b345efc1fbd10dc2a0e6 ;;
  esac
  git worktree add -q --detach "../b/$b" "$at"
  cd "../b/$b"
  if [ "$b" = inst ]; then git apply --3way "$GITHUB_WORKSPACE/probe/installed.patch"; fi
  case $b in p538a*) python3 "$GITHUB_WORKSPACE/probe/change-a.py" ;; ER) python3 "$GITHUB_WORKSPACE/probe/apply538.py" ER ;; esac
  if [ "$b" = p538a530 ]; then git diff --full-index 72f5d9ff66aae1577adda15aeb821b7ae22458b5 e67371e7a9332dace4cb7c53f1e9054153b93b65 -- src | git apply; fi
  git --no-pager diff HEAD --stat
  npm ci --no-audit --no-fund > /dev/null 2>&1
  test -f dist/src/index.js
  echo "RESULT build $b $(git rev-parse --short HEAD)"
  cd ../../src
done

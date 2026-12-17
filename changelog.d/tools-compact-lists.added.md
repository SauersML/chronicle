- `tools/compact-set-states.py --list <pattern>` frees the space that old
  versions of an `append_log` state hold where it is written whole again and
  again: of each branch's list it keeps the newest whole value and every update
  after it. `tools/state-digests.mjs` takes `--list` too.
  `--keep-since <time>` keeps what each read since that time needs, so a branch
  can still be made at a sequence written after it.

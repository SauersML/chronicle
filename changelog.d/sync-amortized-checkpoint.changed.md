- Once `state.bin` and `state-indexes.bin` pass 1 MiB together, `sync()`
  rewrites them and `branches.bin` only when the log has grown by the size of
  those two or by 10,000 state updates, or a list got a delta snapshot. Until
  then an open replays the log. `close()` always saves, as does the new
  `Store::checkpoint()` in Rust.
  After a crash, don't open the store with a release before 0.5.0.

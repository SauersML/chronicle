- A `sync()` that saves neither the state files nor `branches.bin` whole now
  writes behind the end of `branches.bin` how many records the log holds, which
  is the newest, and which is the newest state change that no state file has. If
  the disk loses the end of the log after that, an open refuses where a state
  change is missing, and otherwise says how many records are, in
  `recovery().missing`. Until now it took the shorter log for a whole one. This
  costs 32 bytes, and at most one more fsync a second. The last syncs of a
  burst can still be lost unnoticed until the next `sync()` over a second later,
  even one with nothing new to save, or until the system writes the file back by
  itself. Earlier releases don't read the 32 bytes.

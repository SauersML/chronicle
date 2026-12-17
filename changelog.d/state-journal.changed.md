- A store with a `list` or `patch` state, or one that ended states, saves the state heads that changed, in the
  new file `state.journal`, and writes `state.bin` whole only once the journal
  has grown as large. Before, each new branch and each due `sync()` wrote every
  head of every branch again. An open reads both files. `branches.bin` says how
  far they have to go for each branch and registration it was saved after, and
  an open refuses files that end before. Where they are only from different
  moments, as in a copy made while a program had the store open, the error has
  the new code `MixedFiles` and says to copy the closed store again.

- A store that holds a `list` state saves the state heads that changed, in the
  new file `state.journal`, and writes `state.bin` whole only once the journal
  has grown as large. Before, each new branch and each due `sync()` wrote every
  head of every branch again. An open reads both files. It refuses a journal
  that continues another `state.bin`, a damaged `state.bin`, and a journal whose
  lost end brought a branch that `branches.bin` lists.

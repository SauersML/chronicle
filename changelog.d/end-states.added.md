- `endStates(namespace)` (Rust: `end_states`, `end_states_on`) ends the states
  `<namespace>/<name>` that a program is done with, such as those of a finished
  job. Their heads
  move from `state.bin`, which every `sync()` and registration writes whole,
  into the log. Values, history and branches stay as they were, and a write
  takes a state up again. `listStates()` leaves ended states out, and
  `listStates(true)` gives them too. A store that never calls it is unchanged; after the
  first call, earlier releases refuse to open the store.

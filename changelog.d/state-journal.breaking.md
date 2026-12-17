- **Operators:** copy and restore `state.journal` together with `state.bin`.
  Only stores with a `list` or `patch` state, or that ended states, have one.
  Releases without it refuse to open those anyway.
  - **Unchanged:** the files of every other store.

- **Operators:** copy and restore `state.journal` together with `state.bin`.
  Only stores that hold a `list` state have one, which releases without it
  refuse to open anyway.
  - **Unchanged:** the files of every other store.

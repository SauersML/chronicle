- **Programs that read `records.log` themselves:** in a store with a `list` or
  `patch` state, or that ended states, a new record's flags byte is 1, and its
  checksum covers every byte before it instead of the payload alone. So damage
  to a record's ID, sequence, branch, time, type or links is noticed now, where
  it read as another value before. Releases without this refuse to open those
  stores anyway.
  - **Unchanged:** the records of every other store, and those already written.

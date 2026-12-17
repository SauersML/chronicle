- A power cut can bring back the unsynced end of `records.log` as zeros. What
  was left of a record before them passed as a whole record with an empty
  payload, and reading it failed, for example with "Unexpected end of JSON
  input". An open now cuts it off like any other torn record. Where `state.bin`
  names it, because a sync had saved it, the open refuses instead of opening
  with a state that can't be read. An empty raw record stays. Behind a torn
  record, such a front no longer makes the open refuse the store as corrupt.

- An open refuses a store whose `records.log` lacks records at its end that a
  sync had saved. `branches.bin`, saved after the log at each sync, names
  them. The open used to go on without them and only logged a warning, which
  Node doesn't show, unless `state.bin` named one too. The error says how many
  records are missing on which branch and up to when everything is whole, and
  comes before anything is cut from the log. A torn end that no sync had saved
  is still dropped.
- `JsStore.openToLastWholeRecord()` (`Store::open_to_last_whole_record` in
  Rust) opens such a store without the missing records. It first copies the
  log's damaged end and the files that name them to a new folder in the store,
  and `recovery().lost` says what is missing and where the copies are.

- `getUndamagedItems(id)` (`get_undamaged_items` in Rust) returns the items of
  a list that read, and the indexes of those whose bytes in the log are
  damaged. Every other read that includes a damaged item still fails, and now
  names it (`StoreError::DamagedItem`, code `ChecksumMismatch`).
- `getStateItemsJson(id, ordinals)` reads items that lie near each other in the
  log together, and scattered ones with several threads.

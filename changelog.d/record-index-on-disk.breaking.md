- **Operators:** an open no longer checks the records that `records.idx`
  covers. Damage to one of them no longer refuses the open. A read of the
  record fails instead. The error names its offset where the payload or a
  length is damaged, except when a later read of a list finds one of its
  items changed. The checksum covers only the payload, so a damaged type,
  timestamp or link is still returned as it is.
  - **Migration:** none is needed. `stats().logCheckedFrom` says where the
    open began to check the log. To have it all checked, delete `records.idx`
    before an open.
  - **Unchanged:** existing stores keep opening, and `records.log` keeps its
    format. Earlier releases ignore `records.idx` and open these stores.
- **Rust callers:** `RecordLog::max_sequences` is gone, and so are
  `RecordIndex::load` and `save`, which were deprecated and did nothing, and
  `RecordIndex::new`, `rebuild_from_log`, `add` and `rebuild_causation_for`,
  which only the store used. The index's lookups, and the store's
  `get_records_by_type`, `get_effects` and `get_links_to`, return a `Result`,
  because they read a file.
  `StoreError::ChecksumMismatch` has a new field `offset`, and `StoreStats` a
  new field `log_checked_from`.
  - **Migration:** `RecordIndex::max_sequence` gives a branch's highest
    sequence. Drop the calls of `load` and `save`.
  - **Unchanged:** the on-disk format of `records.log`.

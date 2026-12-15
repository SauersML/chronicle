- Opening a store no longer reads the whole record log, twice. The record
  index is saved in a new file, `records.idx`, in segments that are only
  appended, and an open reads that file and then only the log after what it
  covers: about 64 MiB or 8,192 records, and what was written between two
  syncs. The index no longer stays in memory either. The first open of a
  store without the file reads the log once, without holding its payloads in
  memory, and writes it. Earlier releases ignore the file.
- **What an open checks:** the records past what `records.idx` covers, as
  before: a torn tail is cut off, and damage before valid records refuses
  the store. Damage to an older record, which used to refuse the store, is
  now an error from the read that meets it, or from the new `verify()`.
- **Rust callers:** `Store::get_records_by_type`, `get_effects` and
  `get_links_to` return a `Result`, as they can read from disk.
  `RecordLog::max_sequences` and `RecordIndex`'s constructors are gone.

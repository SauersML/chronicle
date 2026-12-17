- Opening a store no longer reads all of `records.log`, twice. The record
  index is saved as the log grows, in the new files `records.rows` and, as a
  summary, `records.idx`. An open reads the summary and the log after it, and
  lookups read the rows they need, so neither the time nor the memory of an
  open grows with the number of records. A store without the file has its log read
  once. A store with under 1 MiB of log and fewer than 8,192 records doesn't
  get the files.

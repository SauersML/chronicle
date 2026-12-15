- `verify()` (`Store::verify` in Rust) reads the whole record log, checks
  every record's framing and checksum and that the record index finds it,
  and returns the number of records. It throws `Corruption` at the first
  damage.

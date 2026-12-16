- An `append_log` of more than 16,384 items gets a full snapshot after a
  quarter of its size in changes (at least 16,384), not after its whole size,
  so the first read after a cold start visits far fewer records. A list that is
  already past that point gets its full snapshot at the first write.

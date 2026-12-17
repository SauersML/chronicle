- An `append_log` of more than 16,384 items gets a full snapshot once it has
  had as many changes as a quarter of its items (at least 16,384), not as many
  as all of them, so the first read after a cold start visits far fewer
  records. A list already past that point gets its full snapshot at the first
  write on each branch.

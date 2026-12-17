- Closing a store releases its lock at once, also while the process is starting
  another program. Before, that program held the lock through its copy of the
  open file until it ran, so a store that was closed and opened again just then
  could fail with `Locked`.

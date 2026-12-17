- The first read of a state after a start is faster on Linux and macOS. When
  reads go back through the log in near steps, as rebuilding a state from its
  changes does, the log asks the system to load what comes next. With an empty
  disk cache on a Linux machine, a state of 120 kB with 256 changes 7 kB apart
  took 2.4 ms instead of 26, and a list of 262 MB with 20,000 changes 20 kB
  apart 1.2 s instead of 3.0.

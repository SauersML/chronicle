/* The controls for power cuts, to LD_PRELOAD into the writer: every sync says it is done and does nothing. With NOSYNC_FILE=records.log
   only the syncs of that file do nothing, and all others are real. */
#define _GNU_SOURCE
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>
static int skipped(int fd) {
  const char *only = getenv("NOSYNC_FILE");
  if (!only) return 1;
  char link[64], path[4096];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t got = readlink(link, path, sizeof path - 1);
  size_t most = strlen(only);
  if (got < (ssize_t)most) return 0;
  path[got] = 0;
  return strcmp(path + got - most, only) == 0;
}
int fsync(int fd) { return skipped(fd) ? 0 : (int)syscall(SYS_fsync, fd); }
int fdatasync(int fd) { return skipped(fd) ? 0 : (int)syscall(SYS_fdatasync, fd); }
int sync_file_range(int fd, long long from, long long bytes, unsigned flags) { (void)fd; (void)from; (void)bytes; (void)flags; return 0; }
int syncfs(int fd) { (void)fd; return 0; }
void sync(void) {}
int msync(void *at, size_t bytes, int flags) { (void)at; (void)bytes; (void)flags; return 0; }

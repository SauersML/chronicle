// Notes every file that is synced in $SYNCLOG, and lets the sync of a file fail while $FAILSYNC holds a part of its name.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static int fails(int fd) {
  char link[64], name[4096], part[256];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, name, sizeof name - 1);
  if (n < 0) return 0;
  name[n] = 0;
  int bad = 0, from = open(getenv("FAILSYNC"), O_RDONLY);
  if (from >= 0) { ssize_t m = read(from, part, sizeof part - 1); close(from); if (m > 0) { part[m] = 0; bad = strstr(name, part) != NULL; } }
  int to = open(getenv("SYNCLOG"), O_WRONLY | O_CREAT | O_APPEND, 0600);
  if (to >= 0) { dprintf(to, "%s %s\n", bad ? "failed" : "synced", name); close(to); }
  return bad;
}
int fsync(int fd) { static int (*real)(int); if (!real) real = dlsym(RTLD_NEXT, "fsync"); if (fails(fd)) { errno = EIO; return -1; } return real(fd); }
int fdatasync(int fd) { static int (*real)(int); if (!real) real = dlsym(RTLD_NEXT, "fdatasync"); if (fails(fd)) { errno = EIO; return -1; } return real(fd); }

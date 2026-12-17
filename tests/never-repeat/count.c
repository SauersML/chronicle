// Notes the name of every file that is synced, then syncs it.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void note(int fd) {
  char link[64], name[4096];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, name, sizeof name - 1);
  if (n < 0) return;
  name[n] = '\n';
  int to = open(getenv("SYNCLOG"), O_WRONLY | O_CREAT | O_APPEND, 0600);
  if (to >= 0) { if (write(to, name, n + 1) < 0) abort(); close(to); }
}
int fsync(int fd) { static int (*real)(int); if (!real) real = dlsym(RTLD_NEXT, "fsync"); note(fd); return real(fd); }
int fdatasync(int fd) { static int (*real)(int); if (!real) real = dlsym(RTLD_NEXT, "fdatasync"); note(fd); return real(fd); }

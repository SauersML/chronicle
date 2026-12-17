#define _GNU_SOURCE
#include <dlfcn.h>
static long made, real_ones = 1;
static int pass_on(const char *name, int file) {
  int (*real)(int) = (int (*)(int))dlsym(RTLD_NEXT, name);
  __sync_fetch_and_add(&made, 1);
  return real_ones ? real(file) : 0;
}
int fsync(int file) { return pass_on("fsync", file); }
int fdatasync(int file) { return pass_on("fdatasync", file); }
long fsyncs_made(long real) { real_ones = real; return made; }

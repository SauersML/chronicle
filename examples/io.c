#include <stdio.h>
#include <string.h>
/* What this process read and wrote in all, and in how many calls. */
__attribute__((destructor)) static void say(void) {
  static const char *names[] = {"rchar", "wchar", "syscr", "read_bytes"};
  char line[128];
  FILE *io = fopen("/proc/self/io", "r");
  while (io && fgets(line, sizeof line, io))
    for (int i = 0; i < 4; i++)
      if (!strncmp(line, names[i], strlen(names[i]))) { line[strcspn(line, "\n")] = 0; printf("IO %s  ", line); }
  puts("");
}

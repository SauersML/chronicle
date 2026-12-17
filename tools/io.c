#include <stdio.h>
#include <string.h>
__attribute__((destructor)) static void say(void) {
  char line[128];
  FILE *io = fopen("/proc/self/io", "r");
  while (io && fgets(line, sizeof line, io))
    if (!strncmp(line, "wchar", 5) || !strncmp(line, "rchar", 5) || !strncmp(line, "read_bytes", 10)) { line[strcspn(line, "\n")] = 0; printf("IO %s  ", line); }
  puts("");
}

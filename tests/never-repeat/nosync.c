/* The control for power cuts: every sync says it is done and does nothing. LD_PRELOAD it into the writer. */
#include <stddef.h>
#include <sys/types.h>
int fsync(int fd) { (void)fd; return 0; }
int fdatasync(int fd) { (void)fd; return 0; }
int sync_file_range(int fd, long long from, long long bytes, unsigned flags) { (void)fd; (void)from; (void)bytes; (void)flags; return 0; }
int syncfs(int fd) { (void)fd; return 0; }
void sync(void) {}
int msync(void *at, size_t bytes, int flags) { (void)at; (void)bytes; (void)flags; return 0; }

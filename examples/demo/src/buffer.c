// unix.Malloc: a leak on an error path and a use after free.
// Try: Checkers tab -> unix.DynamicMemoryModeling timeline (Allocated -> Released).
#include <stdlib.h>
#include <string.h>
#include "demo.h"

char *make_buffer(size_t n) {
  char *p = malloc(n);
  if (p)
    memset(p, 0, n);
  return p;
}

int fill_buffer(size_t n, int fail_early) {
  char *buf = make_buffer(n);
  if (!buf)
    return -1;
  if (fail_early)
    return -2; // leak: buf is not freed on this path
  buf[0] = 'x';
  free(buf);
  return buf[0]; // use after free
}

// Fixture for checker-behavior views: unix.Malloc reports a leak on one path,
// and clang_analyzer_printState() dumps the state the checker keeps.
#include <stdlib.h>

void clang_analyzer_printState(void);

int process(int n) {
  char *buf = malloc(n);
  if (!buf)
    return -1;
  if (n > 10) {
    clang_analyzer_printState();
    return 1; // leak: buf is not freed on this path
  }
  buf[0] = 0;
  free(buf);
  return 0;
}

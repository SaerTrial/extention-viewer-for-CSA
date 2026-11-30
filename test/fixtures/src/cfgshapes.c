// CFG shapes the dump parser must handle: a switch with more than 8 successors
// (clang wraps the list), a pruned `if (0)` edge (x is read only behind it, so
// liveness must skip that edge), a noreturn block, and a statement expression
// that clang prints over several lines.
#include <stdlib.h>

int classify(int x) {
  int r = 0;
  switch (x) {
  case 1: r = 1; break;
  case 2: r = 2; break;
  case 3: r = 3; break;
  case 4: r = 4; break;
  case 5: r = 5; break;
  case 6: r = 6; break;
  case 7: r = 7; break;
  case 8: r = 8; break;
  case 9: r = 9; break;
  default: r = x; break;
  }
  if (0)
    r = x;
  return r;
}

int checked(int n) {
  if (n < 0)
    abort();
  int twice = ({
    int t = n * 2;
    t;
  });
  return twice;
}

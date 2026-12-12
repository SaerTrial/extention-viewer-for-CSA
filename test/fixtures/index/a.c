// A TU of the index fixtures: what its calls refer to is in index.test.ts.
#include "shared.h"

// b.c has a static helper() of its own.
static int helper(int x) { return x + 1; }

int run_a(int v) {
  const char *s = getenv("A");                        // no body in the project
  return helper(v) + twice(v) + util(v) + dup(v) + (s != 0);
}

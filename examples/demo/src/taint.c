// Taint: an index read from the environment is used without a bounds check.
// The demo options enable the taint checker and debug.TaintTest for this file,
// so every tainted expression shows up in the Reports tab.
#include <stdlib.h>
#include "demo.h"

static int table[16];

int read_index(void) {
  const char *s = getenv("DEMO_INDEX");
  int i = s ? atoi(s) : 0;
  return table[i]; // tainted index
}

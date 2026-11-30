// core.DivideZero, found only with CTU: scale_factor() lives in table.c.
// Without CTU the analyzer cannot see that it returns 0 for mode > 2.
// Try: Options tab -> "Build CTU index", then re-run. The bug path in the
// Reports tab steps into table.c.
#include "demo.h"

int scaled(int mode) {
  return 100 / scale_factor(mode);
}

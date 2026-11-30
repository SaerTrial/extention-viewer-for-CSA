// The callee for the cross translation unit (CTU) example in report.c.
#include "demo.h"

int scale_factor(int mode) {
  if (mode > 2)
    return 0;
  return mode + 1;
}

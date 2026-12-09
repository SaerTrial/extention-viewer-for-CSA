// The callees for the cross translation unit (CTU) examples: scale_factor()
// for report.c, row_of() for taint_flow.c.
#include "demo.h"

int scale_factor(int mode) {
  if (mode > 2)
    return 0;
  return mode + 1;
}

int row_of(int key) {
  return key * 2;
}

// Budget and loops. At default settings the loop already hits the block visit
// limit (-analyzer-max-loop, 4 by default): the header (debug.Stats) says so and
// the Reports tab shows the sink point. Add the -cc1 flags "-analyzer-max-loop"
// and "16" in the Options tab and the node budget (max-nodes) runs out instead.
// Setting "max-nodes" to 50 does that too.
#include "demo.h"

int checksum(const int *data, int n) {
  int sum = 0;
  for (int i = 0; i < n; ++i) {
    if (data[i] < 0)
      sum -= data[i];
    else
      sum += data[i] * 2;
  }
  return sum;
}

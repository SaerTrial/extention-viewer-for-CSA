// Budget and loops. At default settings the loop already hits the block visit
// limit (-analyzer-max-loop, 4 by default): the header (debug.Stats) says so and
// the Reports tab shows the sink point. Set -analyzer-max-loop to 16 in the
// Options tab (Budget and exploration) and the node budget (max-nodes) runs out
// instead. Setting "max-nodes" to 50 does that too.
#include "demo.h"

// clang_analyzer_eval() exists only for the analyzer; a normal build skips it.
#ifdef __clang_analyzer__
void clang_analyzer_eval(int);
#define CHECK(x) clang_analyzer_eval(x)
#else
#define CHECK(x) ((void)0)
#endif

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

// unroll-loops: a loop with a constant bound and no branch in its body is walked
// to the end. By default the analyzer stops after 4 visits of the loop and never
// reaches CHECK. With unroll-loops=true the Reports tab shows TRUE, and the
// header no longer reports the block visit limit.
int sum_to_eight(void) {
  int sum = 0;
  for (int i = 0; i < 8; ++i)
    sum += i;
  CHECK(sum == 28);
  return sum;
}

// widen-loops: on the 3rd visit the analyzer forgets what the loop changed and
// goes on past it. By default CHECK is never reached. With widen-loops=true the
// Reports tab shows both TRUE and FALSE, because the sum is no longer known.
// 1000 iterations are too many to unroll, so unroll-loops alone changes nothing.
int sum_to_thousand(void) {
  int sum = 0;
  for (int i = 0; i < 1000; ++i)
    sum += i;
  CHECK(sum == 499500);
  return sum;
}

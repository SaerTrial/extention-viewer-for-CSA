// One caller per reason a call is not inlined. Every callee returns 0, so a
// division by zero is reported exactly when the analyzer got into the callee.
#include "gaps.h"

int t_plain(int a) { return 1 / plain_fn(a); }
int t_big(int a) { return 1 / big_fn(a); }
int t_variadic(int a) { return 1 / variadic_fn(a, 1, 2); }
int t_paren_init(int a) { return 1 / paren_init_fn(a); }
int t_requires(int a) { return 1 / requires_fn(a); }
int t_old(int a) { return 1 / old_fn(a); }
int t_nowhere(int a) { return 1 / nowhere_fn(a); }

// Six calls deep: beyond -analyzer-inline-max-stack-depth (5) only a small
// function is inlined, and deep_leaf has too many blocks for that.
int deep_leaf(int x) {
  if (x > 3)
    return 0;
  if (x < -3)
    return 0;
  return 0;
}
int deep5(int x) { if (x == 100) return 7; return deep_leaf(x); }
int deep4(int x) { if (x == 101) return 7; return deep5(x); }
int deep3(int x) { if (x == 102) return 7; return deep4(x); }
int deep2(int x) { if (x == 103) return 7; return deep3(x); }
int deep1(int x) { if (x == 104) return 7; return deep2(x); }
int t_deep(int a) { return 1 / deep1(a); }

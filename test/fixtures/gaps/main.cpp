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

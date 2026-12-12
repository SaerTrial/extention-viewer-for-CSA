// Included by a.c and b.c: each has its own copy of twice().
#include <stdlib.h>
static inline int twice(int v) { return v * 2; }
int util(int v);
int dup(int v);

// util() is called from a.c; helper() and hidden() are static.
#include "shared.h"

static int helper(int x) { return x * 2; }
static int hidden(int x) { return x - 1; }

int util(int v) { return helper(v) + twice(v) + hidden(v); }

// tool.c defines dup() too: another program built from the same compile_commands.json.
int dup(int v) { return v; }

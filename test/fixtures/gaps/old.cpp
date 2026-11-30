// Compiled as C++14 while main.cpp is C++20: CTU loads this AST and then
// refuses to import from it, without a diagnostic.
#include "gaps.h"

int old_fn(int a) { return a - a; }

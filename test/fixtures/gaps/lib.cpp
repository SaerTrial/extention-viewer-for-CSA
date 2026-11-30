// The other translation unit of main.cpp, compiled as C++20 like main.cpp.
#include "gaps.h"

// 1 CFG block: small enough for CTU's first phase.
int plain_fn(int a) { return a - a; }

// More than ipa-always-inline-size blocks: CTU's first phase evaluates the call
// without inlining, the second inlines it.
int big_fn(int a) {
  int r = 0;
  for (int i = 0; i < 3; i++) {
    if (a > i)
      r += 1;
    else
      r -= 1;
  }
  return r * 0;
}

// Never inlined: variadic.
int variadic_fn(int a, ...) { return a - a; }

// C++20 aggregate initialization with parentheses: a CXXParenListInitExpr,
// which clang 18's ASTImporter can't import.
struct Agg {
  int a;
  int b;
};
int paren_init_fn(int a) {
  Agg g(a, 0);
  return g.b;
}

// A concept: ConceptSpecializationExpr, not importable by clang 18 either.
template <class T> concept HasA = requires(T t) { t.a; };
int requires_fn(int a) { return HasA<Agg> ? 0 : a; }

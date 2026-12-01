// The other translation unit of gaps.cpp. Its bodies are visible there only
// with CTU (Options → Build CTU index, then turn CTU on for gaps.cpp).

// Small: CTU inlines it, and gaps.cpp's division by zero shows up.
int lib_scale(int x) { return x - x; }

struct Pair {
  int a, b;
};

// Parenthesized aggregate initialization (C++20) is a CXXParenListInitExpr,
// which clang's ASTImporter can't import: CTU fails on this body.
int lib_make(int a) {
  Pair p(a, 0);
  return p.b;
}

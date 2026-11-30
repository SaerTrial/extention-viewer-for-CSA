// C++ through the views: one entry function per feature. The comment on each
// says what the analyzer does with it by default (checked with clang 18 and 19).
#include "cxx.h"

// Dynamic type unknown: sides() is not inlined, its result is a fresh symbol.
int virtual_unknown(const geo::Shape &s) { return 100 / s.sides(); }

// Dynamic type known: the constructors and per_side() are inlined; division by zero in the header.
int virtual_known() {
  geo::Square q(0);
  return q.per_side(8);
}

// A lambda is a call like any other: inlined, division by zero in its body.
int lambda_capture(int n) {
  int d = 0;
  auto div = [&d](int x) { return x / d; };
  return div(n);
}

// Templates are analyzed per instantiation, inlined into their callers.
template <class T> T half_of(T x, T by) { return x / by; }
int template_int() { return half_of<int>(8, 0); }

// The destructor of a local is an implicit call: inlined at the end of its scope.
struct Guard {
  int *p;
  explicit Guard(int *q) : p(q) {}
  ~Guard() { *p = 0; }
};
int dtor_writes() {
  int v = 5;
  { Guard g(&v); }
  return 10 / v;
}

// new and delete: the constructor is inlined, the object lives on the heap.
int heap_object() {
  geo::Square *q = new geo::Square(0);
  int r = q->per_side(4);
  delete q;
  return r;
}

// throw ends the path: the handler is in the CFG but never explored, so the
// null dereference in it is missed.
int after_throw() {
  int *p = nullptr;
  try {
    throw 1;
  } catch (...) {
    return *p;
  }
  return 0;
}

// A call through a pointer the analyzer can't resolve is not inlined;
// through one it can, it is.
int twice(int x) { return 2 * x; }
int via_unknown_pointer(int (*fn)(int), int x) { return 10 / fn(x); }
int via_known_pointer() {
  int (*fn)(int) = twice;
  return 10 / fn(0);
}

// The callees are in cxx_util.cpp: inlined only with CTU.
int cross_tu(int mode) { return 100 / geo::scale(mode); }
int cross_tu_overload(int mode) { return 100 / geo::scale(mode, 2); }
int cross_tu_method() {
  Counter c;
  c.step();
  return 10 / (c.value() - 1);
}
int cross_tu_virtual() {
  geo::Polygon p(0);
  return 12 / p.sides();
}

// Where the analysis of a function stops short. One case per function; the
// comments say what clang 18 and 19 do with it.
#include <quiet.h>

int may_throw(int x);
[[noreturn]] void die();

// `throw` is a sink: no path enters the handler, its null dereference is never seen.
int throw_caught(int x) {
  try {
    if (x)
      throw 1;
    return 0;
  } catch (int) {
    int *p = nullptr;
    return *p;
  }
}

// The CFG has no edge from a call that may throw into the handler.
int callee_throws(int x) {
  try {
    return may_throw(x);
  } catch (...) {
    int *p = nullptr;
    return *p;
  }
}

// noexcept(e) has no transfer function: the path ends at it, and the
// dereference below is never seen.
int noexcept_stops() {
  int *n = nullptr;
  if (noexcept(may_throw(1)))
    return 1;
  return *n;
}

// The fifth visit of the loop head ends the path (-analyzer-max-loop 4): the
// code after the loop is never reached. unroll-loops=true reaches it.
int loop_bound() {
  int s = 0;
  for (int i = 0; i < 10; i++)
    s += 1;
  int *n = nullptr;
  if (s == 10)
    return *n;
  return s;
}

// Found, then dropped: the path went through a system-header function with a
// branch that did not write `n` (NoStoreFuncVisitor).
int dropped_after_call() {
  int *n = nullptr;
  quiet::branchy(1);
  return *n;
}

// The same without a branch in the callee: reported.
int kept_after_call() {
  int *n = nullptr;
  quiet::linear(1);
  return *n;
}

// Found inside std::, then dropped (suppress-c++-stdlib).
int dropped_in_std() { return std::quiet_deref(nullptr); }

// Found inside a callback the library calls, then dropped like
// dropped_after_call. c++-stdlib-inlining=false does not keep it: the callback
// is then not called.
int dropped_in_callback() {
  return std::quiet_apply([](int d) { return 100 / d; }, 0);
}

// Sinks that are not gaps: a call that does not return, and the null half of
// a pointer nothing is known about.
int stops_normally(int *p, int x) {
  if (x)
    die();
  return *p;
}

// if (0): clang prunes the edge, the block is dead in its CFG.
int constant_branch(int x) {
  if (0)
    x++;
  return x;
}

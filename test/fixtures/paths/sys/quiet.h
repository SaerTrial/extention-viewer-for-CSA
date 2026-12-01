// Stands in for a library: paths.cpp is compiled with -isystem sys, so clang
// takes this file for a system header.
#ifndef QUIET_H
#define QUIET_H

namespace quiet {
// A branch: clang drops a report whose path went through here (see paths.cpp).
inline int branchy(int x) {
  if (x)
    return 1;
  return 2;
}
inline int linear(int x) { return x + 1; }
} // namespace quiet

namespace std {
// An error inside std:: is not reported (suppress-c++-stdlib).
inline int quiet_deref(int *p) { return *p; }
// Calls f after a function with a branch has returned: a report inside f is
// dropped as well, and without the inlining of std:: f is not called at all.
inline int quiet_branchy(int x) {
  if (x)
    return 1;
  return 2;
}
template <class F> int quiet_apply(F f, int x) {
  quiet_branchy(1);
  return f(x);
}
} // namespace std

#endif

// Stands in for a third-party library: the compile commands include this
// directory with -isystem, so clang treats it as a system header.
#ifndef FASTLIB_H
#define FASTLIB_H

namespace fastlib {
inline int clamp_percent(int x) {
  if (x < 0)
    return 0;
  if (x > 100)
    return 100;
  return x;
}
} // namespace fastlib

#endif

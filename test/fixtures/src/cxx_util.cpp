// The other translation unit of cxx.cpp: bodies only CTU can see from there.
#include "cxx.h"

namespace geo {
int scale(int mode) {
  if (mode > 2)
    return 0;
  return mode + 1;
}

int scale(int mode, int base) { return scale(mode) * base; }

Polygon::Polygon(int sides) : n(sides) {}
int Polygon::sides() const { return n; }
} // namespace geo

void Counter::step() { n = n + 1; }

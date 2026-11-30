// Declarations for cxx.cpp; the definitions without a body here are in
// cxx_util.cpp, another translation unit.
#ifndef CSA_FIXTURE_CXX_H
#define CSA_FIXTURE_CXX_H

namespace geo {
int scale(int mode);
int scale(int mode, int base);

struct Shape {
  virtual ~Shape() {}
  virtual int sides() const { return 0; }
};

struct Square : Shape {
  int side;
  explicit Square(int s) : side(s) {}
  int sides() const override { return 4; }
  // defined in the header: analyzed as a top-level function only with -analyzer-opt-analyze-headers
  int per_side(int total) const { return total / side; }
};

struct Polygon : Shape {
  int n;
  explicit Polygon(int sides);
  int sides() const override;
};
} // namespace geo

class Counter {
  int n = 0;

public:
  void step();
  int value() const { return n; }
};

#endif

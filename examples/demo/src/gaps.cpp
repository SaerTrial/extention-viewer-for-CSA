// C++ where the analyzer stops short. Put the cursor in a function and run
// "CSA Inspector: Inspect Function at Cursor"; the comment says where to look.
// Compiled as C++20, with third_party/ as a system include directory.
#include <fastlib.h>
#include <memory>
#include <typeinfo>
#include <vector>

int lib_scale(int x); // gaps_lib.cpp
int lib_make(int a);  // gaps_lib.cpp

// `throw` ends the path. Exploded graph: "path cut short". CFG: the catch
// block is dashed (no path entered it), so its null dereference is not found.
int throw_caught(int x) {
  try {
    if (x > 0)
      throw x;
    return 0;
  } catch (int) {
    int *p = nullptr;
    return *p;
  }
}

// typeid is not modeled: the path ends at it, and *p below is never reached.
struct Shape {
  virtual ~Shape() = default;
};
struct Circle : Shape {};
int not_circle(Shape &s) {
  int *p = nullptr;
  if (typeid(s) == typeid(Circle))
    return 1;
  return *p;
}

// The loop runs 10 times; the path is dropped at the 5th visit of its head
// (-analyzer-max-loop 4), so the bug after the loop is not found. Click the
// sink node, then "Set unroll-loops=true", or set -analyzer-max-loop to 11.
int after_loop() {
  int s = 0;
  for (int i = 0; i < 10; i++)
    s += i;
  int *p = nullptr;
  if (s == 45)
    return *p;
  return s;
}

// v is empty, so *p is never reached. empty() is not inlined
// (c++-container-inlining=false), its result is unknown, and a false
// positive is reported. Calls → "Set c++-container-inlining=true" removes it.
int empty_vector() {
  std::vector<int> v;
  int *p = nullptr;
  if (v.empty())
    return 0;
  return *p;
}

// Found, then not reported: the path went through a library function with a
// branch (fastlib::clamp_percent). Header: "1 report not emitted".
int dropped_report(int x) {
  int *p = nullptr;
  int c = fastlib::clamp_percent(x);
  return *p + c;
}

// Found inside std::unique_ptr::operator*, then not reported. The node says
// why and offers the option. With libstdc++ it takes two re-runs:
// suppress-c++-stdlib=false, then suppress-null-return-paths=false (the null
// comes back from an inlined get()).
int null_unique_ptr() {
  std::unique_ptr<int> p;
  return *p;
}

// lib_scale returns 0, but its body is in gaps_lib.cpp. Calls: "CTU is off for
// this file". With CTU on, the call is inlined (a green box with an orange
// border) and the division by zero is reported.
int cross_tu(int x) { return 100 / lib_scale(x); }

// With CTU on, the import of lib_make fails (a warning above the tabs, with
// the place in gaps_lib.cpp), and the division by zero stays hidden.
int import_fails(int a) { return 10 / lib_make(a); }

// The rest of the standard library: smart pointers, moves, std::optional,
// lambdas, std::function and algorithms. Put the cursor in a function and run
// "CSA Inspector: Inspect Function at Cursor".
//
// This file runs core, cplusplus and unix (Checkers tab).
#include <algorithm>
#include <functional>
#include <memory>
#include <numeric>
#include <optional>
#include <utility>
#include <vector>

// Found by cplusplus.Move: p is null after the move.
int unique_ptr_after_move() {
  auto p = std::make_unique<int>(1);
  auto q = std::move(p);
  return *p + *q;
}

// Found by cplusplus.Move: a method called on the moved-from v.
unsigned long vector_after_move() {
  std::vector<int> v{1, 2};
  auto w = std::move(v);
  return v.size() + w.size();
}

// A null std::shared_ptr: nothing is reported. libstdc++: found inside
// operator*, then not reported (header: "1 report not emitted"); the node
// offers suppress-c++-stdlib=false, then suppress-null-return-paths=false.
// libc++: found at this line with the checker alpha.cplusplus.SmartPtr and
// cplusplus.SmartPtrModeling:ModelSmartPtrDereference=true.
int shared_ptr_null() {
  std::shared_ptr<int> p;
  return *p;
}

// An empty std::optional. Missed: no checker models std::optional.
int optional_empty() {
  std::optional<int> o;
  return *o;
}

// Found by unix.MismatchedDeallocator: new[] released with delete.
void new_array_delete() {
  int *p = new int[3];
  delete p;
}

// Found by cplusplus.NewDelete: the same object deleted twice.
void double_delete() {
  int *p = new int(1);
  delete p;
  delete p;
}

// release() hands the object over, and nothing deletes it. libstdc++: found by
// cplusplus.NewDeleteLeaks. libc++: missed.
int release_leak() {
  int *raw = std::make_unique<int>(3).release();
  return *raw;
}

// A lambda called directly is inlined like a function: the division by zero is
// found. Its operator() is a node of the Call graph.
int lambda_called() {
  auto div = [](int d) { return 100 / d; };
  return div(0);
}

// The lambda writes d through its capture: found.
int lambda_captures() {
  int d = 1;
  auto zero = [&d] { d = 0; };
  zero();
  return 100 / d;
}

// The same lambda behind a std::function: nothing is reported. libstdc++: the
// lambda is inlined through std::function and the division by zero is found,
// then not reported (header: "1 report not emitted"): the path runs through
// library functions with branches.
int function_object() {
  std::function<int(int)> div = [](int d) { return 100 / d; };
  return div(0);
}

// std::for_each over an array is inlined, and so is the lambda: found.
int lambda_in_for_each() {
  int d = 1;
  int a[] = {0};
  std::for_each(a, a + 1, [&d](int x) { d = x; });
  return 100 / d;
}

// std::accumulate over a vector. Missed: the vector's elements are not
// modeled, so b is not known to be 0.
int lambda_in_accumulate() {
  std::vector<int> v{0};
  return std::accumulate(v.begin(), v.end(), 0, [](int a, int b) { return a + 10 / b; });
}

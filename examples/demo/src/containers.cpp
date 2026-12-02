// Standard containers and iterators: what the analyzer finds, and what it
// misses. Put the cursor in a function and run "CSA Inspector: Inspect Function
// at Cursor".
//
// This file runs core, cplusplus and the alpha.cplusplus iterator checkers
// (Checkers tab). The iterator checkers only load with
// aggressive-binary-operation-simplification=true, set for this file (Options).
#include <algorithm>
#include <array>
#include <map>
#include <string>
#include <vector>

// v[5] on a vector of three. Missed, also with alpha.security.ArrayBoundV2 and
// with c++-container-inlining=true.
int vec_index_oob() {
  std::vector<int> v(3);
  return v[5];
}

// a[5] on a std::array of three. Missed, also with alpha.security.ArrayBoundV2.
int array_oob() {
  std::array<int, 3> a{};
  return a[5];
}

// A null pointer goes into a vector and comes out again. Missed: what a
// container holds is not modeled.
int null_in_vector() {
  std::vector<int *> v;
  v.push_back(nullptr);
  return *v[0];
}

// Found by alpha.cplusplus.IteratorRange: past-the-end iterator dereferenced.
int iter_past_end() {
  std::vector<int> v{1, 2, 3};
  auto it = v.end();
  return *it;
}

// push_back may move the elements, and `it` still points at the old ones.
// Missed, with alpha.cplusplus.InvalidatedIterator on.
int iter_invalidated() {
  std::vector<int> v{1, 2, 3};
  auto it = v.begin();
  v.push_back(4);
  return *it;
}

// Found by alpha.cplusplus.MismatchedIterator: an iterator of b used on a.
void iter_mismatch() {
  std::vector<int> a{1, 2}, b{3, 4};
  a.erase(b.begin());
}

// std::find returns end() here. Missed, until
// alpha.cplusplus.STLAlgorithmModeling:AggressiveStdFindModeling=true (Options):
// then IteratorRange reports it.
int find_end_deref() {
  std::vector<int> v{1, 2, 3};
  auto it = std::find(v.begin(), v.end(), 7);
  return *it;
}

// find on an empty map returns end(). Missed while find() is not inlined: with
// c++-container-inlining=true (Options) alpha.cplusplus.IteratorRange reports it.
int map_find_end() {
  std::map<int, int> m;
  auto it = m.find(1);
  return it->second;
}

// Found by cplusplus.InnerPointer: p points into a buffer the assignment freed.
char string_dangling() {
  std::string s = "abc";
  const char *p = s.c_str();
  s = "a much longer string that needs a new buffer";
  return p[0];
}

// std::string from a null pointer. libstdc++: found by cplusplus.StringChecker.
// libc++: missed.
unsigned long string_from_null() {
  const char *p = nullptr;
  std::string s(p);
  return s.size();
}

// An empty vector divides by zero. Missed while size() is not inlined: Calls
// offers c++-container-inlining=true, and the re-run reports it.
int average(const std::vector<int> &v) {
  int sum = 0;
  for (int x : v)
    sum += x;
  return sum / v.size();
}

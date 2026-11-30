// The standard library, compiled as C++17: methods of containers are not
// inlined unless c++-container-inlining is on.
#include <vector>

int vec_size(std::vector<int> &v) { return 10 / (int)v.size(); }

int vec_oob() {
  std::vector<int> v(3);
  return v[5];
}

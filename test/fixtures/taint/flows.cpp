// C++ taint flows for the tests of src/taint.ts.
#include <cstdlib>
#include <string>

static int table[16];

// std::string's constructor is not inlined: the object it makes has values of its own.
void t_string() {
  const char *e = std::getenv("T_CMD");
  if (!e)
    return;
  std::string cmd = e;
  std::system(cmd.c_str());
}

// A method of an object that holds the tainted pointer: the propagation is inside the inlined call.
struct Request {
  const char *raw;
  int size() const { return std::atoi(raw); }
};

int t_method() {
  Request r{std::getenv("T_SIZE")};
  if (!r.raw)
    return 0;
  return table[r.size()];
}

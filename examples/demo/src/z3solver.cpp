// Z3 as the solver, C++: the side Z3 finds infeasible comes after an inlined member call.

struct Counter {
  int n;
  int twice() const { return n + n; }
};

// n + n is never 7.
int z3s_method(const Counter &c) {
  int zero = 0;
  if (c.twice() == 7)
    return 10 / zero;
  return 0;
}

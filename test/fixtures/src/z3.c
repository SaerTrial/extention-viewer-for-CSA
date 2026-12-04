/* Reports of the range solver for the Z3 crosscheck: two Z3 refutes, one it keeps. */

int z3_refuted(unsigned x) {
  int *p = 0;
  if ((x & 1) && ((x & 1) ^ 1))
    return *p;
  return 0;
}

int z3_refined(int x) {
  int zero = 0;
  if (x > 10)
    if (x < 20)
      if (x + x == 50)
        return 100 / zero;
  return 0;
}

int z3_kept(int n) {
  if (n == 0)
    return 10 / n;
  return 1;
}

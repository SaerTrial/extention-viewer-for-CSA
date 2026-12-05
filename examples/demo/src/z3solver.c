/* Z3 as the solver (-analyzer-constraints=z3). To watch: Exploded graph, "Constraint solver", Compare. Needs a clang built with Z3. */

/* 2 * v is never 7, which the range solver cannot tell: Z3 stops inside the inlined call. */
static int odd_double(int v) {
  if (v + v == 7)
    return 1;
  return 0;
}

int z3s_call(int a) {
  int zero = 0;
  if (odd_double(a))
    return 10 / zero;
  return 0;
}

/* Same paths. x > 5 follows from x > 10: the range solver's state stays as it is, Z3's set of
 * formulas grows. So the two paths around "if (flag)" meet again for the range solver only. */
int z3s_merge(int x, int flag) {
  int r = 0;
  if (x > 10) {
    if (flag)
      if (x > 5)
        (void)0;
    r = 1;
  }
  return r + x;
}

/* x * 3 == 15 has one solution, 5. Z3 finds it, and "x == 5" is a constant: no assumption is
 * made. The range solver has a range for x * 3 and none for x, and takes both sides. */
int z3s_fold(int x) {
  if (x * 3 == 15) {
    if (x == 5)
      return 1;
    return 2;
  }
  return 0;
}

/* n + i is never n + 5 for i < 2: one infeasible side per iteration. */
int z3s_loop(unsigned n) {
  int hits = 0;
  for (unsigned i = 0; i < 2; i++)
    if (n + i == n + 5)
      hits++;
  return hits;
}

/* n * 2 is even: case 3 is out, case 4 is not. */
int z3s_switch(unsigned n) {
  int zero = 0;
  switch (n * 2) {
  case 3:
    return 10 / zero;
  case 4:
    return 1;
  default:
    return 0;
  }
}

int isalpha(int);

/* c + c == 200 leaves two values of c, and neither is in 128..255. unix.StdCLibraryFunctions splits
 * the state in three at the call: a letter, 128..255, the rest. Z3 has no values for the middle one. */
int z3s_split(int c) {
  if (c + c == 200)
    return isalpha(c);
  return 0;
}

/* The false branch this time. x + x is even, so "x + x != 7" is never false: Z3 does not go on
 * to the division, the range solver does. */
int z3s_false(int x) {
  int zero = 0;
  if (x + x != 7)
    return 0;
  return 10 / zero;
}

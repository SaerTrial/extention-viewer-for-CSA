/*
 * Z3 crosscheck: three reports of the range solver, and what Z3 says to each.
 *
 * With crosscheck-with-z3=true clang still explores with the range solver. Z3
 * only checks a finished report: a visitor walks from the report node back to
 * the root, keeps the ranges it meets, and asks Z3 whether they can all hold.
 *
 * To watch it: Exploded graph, "Report nodes", then "Z3 crosscheck" in the side
 * panel. "Check with Z3" needs a clang built with Z3 (Homebrew's llvm is; the
 * Linux releases from llvm.org are not).
 */

/* Refuted. (x & 1) and ((x & 1) ^ 1) cannot both be non-zero, but the range
 * solver has one range per expression and does not relate the two. Both ranges
 * are gone at the report node, where x is dead: the walk picks them up earlier. */
int z3_refuted(unsigned x) {
  int *p = 0;
  if ((x & 1) && ((x & 1) ^ 1))
    return *p; /* core.NullDereference, dropped by Z3 */
  return 0;
}

/* Refuted, and the nearest range wins. x is [11, INT_MAX] after the first test
 * and [11, 19] after the second: the walk keeps [11, 19] and skips the wider
 * one. x + x == 50 needs x == 25. */
int z3_refined(int x) {
  int zero = 0;
  if (x > 10)
    if (x < 20)
      if (x + x == 50)
        return 100 / zero; /* core.DivideZero, dropped by Z3 */
  return 0;
}

/* Kept. A real division by zero: Z3 finds n == 0 and the report stays.
 * With crosscheck-with-z3-rlimit-threshold=1 Z3 gives up at once, and clang
 * drops this report too: out of budget, not refuted. */
int z3_kept(int n) {
  if (n == 0)
    return 10 / n; /* core.DivideZero, kept */
  return 1;
}

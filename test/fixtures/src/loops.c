// Loop options: with the default -analyzer-max-loop 4 the analyzer gives up on
// the 8-step loop before the eval; unroll-loops=true walks it to the end.
void clang_analyzer_eval(int);

int sum_to_eight(void) {
  int sum = 0;
  for (int i = 0; i < 8; ++i)
    sum += i;
  clang_analyzer_eval(sum == 28);
  return sum;
}

int no_loop(int x) {
  clang_analyzer_eval(x > 0);
  return x;
}

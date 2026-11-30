// Sample TU for CSA Inspector. Put the cursor in a function and run
// "CSA Inspector: Inspect Function at Cursor".
void clang_analyzer_eval(int);
void clang_analyzer_dump(int);
void clang_analyzer_warnIfReached(void);

int helper(int x) { return x * 2; }

int *maybe_null(int c);

int compute(int a) {
  int b = 0;
  if (a > 3)
    b = helper(a);
  else
    b = 1;
  clang_analyzer_eval(b > 0);
  clang_analyzer_dump(b);
  for (int i = 0; i < 2; ++i)
    b += i;
  return b;
}

int deref(int c) {
  int *p = maybe_null(c);
  if (c > 10)
    return *p;
  return 0;
}

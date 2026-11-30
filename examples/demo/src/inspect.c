// debug.ExprInspection: ask the analyzer what it knows. Each call shows up in
// the Reports tab with the path that led to it. This file is only analyzed,
// never linked (the clang_analyzer_* functions do not exist).
#include "demo.h"

void clang_analyzer_eval(int);
void clang_analyzer_dump(int);
void clang_analyzer_explain(int);
void clang_analyzer_warnIfReached(void);
void clang_analyzer_numTimesReached(void);
void clang_analyzer_printState(void);

int classify(int x) {
  int y = x * 2;
  clang_analyzer_dump(y);          // (reg_$0<int x>) * 2
  if (x > 10) {
    clang_analyzer_eval(y > 20);   // TRUE or UNKNOWN? see what the solver knows
    clang_analyzer_printState();   // whole program state, as a tree in Reports
    return 1;
  }
  for (int i = 0; i < 3; ++i)
    clang_analyzer_numTimesReached();
  clang_analyzer_explain(y);
  if (x > 10 && x < 5)
    clang_analyzer_warnIfReached(); // never reached
  return 0;
}

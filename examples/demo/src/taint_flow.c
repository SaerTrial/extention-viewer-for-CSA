// Taint from a source to a sink, and a place where it gets lost on the way.
// Inspect a function, open Checkers and select the taint checker: "Taint
// propagation" lists the steps. The demo options enable the taint checker and
// the array bound checker for this file.
#include <stdio.h>
#include <stdlib.h>
#include "demo.h"

static int table[16];

// Source, then sink: what getenv() returns is tainted, and system() must not
// get a tainted command.
void run_command(void) {
  const char *cmd = getenv("DEMO_CMD");
  if (cmd)
    system(cmd);
}

// A propagation in between: snprintf() writes the tainted dir into buf. (With
// the macOS headers snprintf is a macro, and the step names what it expands
// to: __builtin___snprintf_chk.)
void list_directory(void) {
  char buf[128];
  const char *dir = getenv("DEMO_DIR");
  if (!dir)
    return;
  snprintf(buf, sizeof buf, "ls %s", dir);
  system(buf);
}

// atoi() passes the taint on to its result. The arithmetic and the inlined
// call that follow are no steps: the value they make has the tainted symbol in
// it, and the checker's list does not change. The sink is another checker's:
// the array bound checker reports the tainted index.
static int scale(int v) { return v * 2 + 1; }

int scaled_index(void) {
  const char *s = getenv("DEMO_INDEX");
  int i = s ? atoi(s) : 0;
  return table[scale(i)];
}

// The taint stops: row_of() is in table.c, so it is not inlined, and what it
// returns is a new value. Nothing is reported. The step says why, with a button:
// Build CTU index, turn CTU on for this file, and the index is reported.
int lookup_row(void) {
  const char *s = getenv("DEMO_ROW");
  int i = s ? atoi(s) : 0;
  return table[row_of(i)];
}

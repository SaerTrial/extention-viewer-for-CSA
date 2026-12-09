// Reports of checkers that are not taint checkers, at a statement that takes a
// tainted value, for the tests of src/taint.ts. Such a report is a sink when what
// it highlights holds a tainted value, and not when it highlights something else
// in the same statement. The library is declared here, as in flows.c.
typedef __SIZE_TYPE__ size_t;
char *getenv(const char *);
int atoi(const char *);
void *malloc(size_t);
void free(void *);

struct S {
  int f;
};
static int table[16];
void use(char *, int);

// The index is tainted and past the end on this path. The report does not say
// taint; it highlights the subscript.
int o_index(void) {
  int n = atoi(getenv("T_N"));
  if (n > 100)
    return table[n];
  return 0;
}

// The right side is tainted. The report is about `p`, and highlights it.
void o_null(struct S *p) {
  int n = atoi(getenv("T_N"));
  if (!p)
    p->f = n;
}

// The second argument is tainted. The report highlights the first.
void o_freed(void) {
  int n = atoi(getenv("T_N"));
  char *p = malloc(8);
  free(p);
  use(p, n);
}

// The left operand is tainted. The report highlights the right one.
int o_garbage(void) {
  int n = atoi(getenv("T_N"));
  int u;
  return n + u;
}

// The pointer is the tainted value, and the report highlights the call that takes
// it. Taint is not what the report is about; the steps cannot tell.
void o_twice(void) {
  char *e = getenv("T_E");
  free(e);
  free(e);
}

// The divisor was tainted, and on this path it is the constant 0: no tainted value is left to highlight.
int o_zero(void) {
  int n = atoi(getenv("T_N"));
  if (n == 0)
    return 10 / n;
  return 0;
}
